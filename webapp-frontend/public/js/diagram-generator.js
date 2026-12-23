// diagram-generator.js — async-aware generation with a modern progress indicator.
// Flow: POST /diagrams/generate enqueues on the API (returns fast). If the request is
// deferred by the business-hours window, we show an overnight banner and stop. Otherwise we
// poll /diagrams/status/:diagramId (which reconciles results back from the async API) and
// drive a progress bar + step stepper until completed / failed.

document.addEventListener('DOMContentLoaded', function () {
    const form = document.getElementById('generator-form');
    if (!form) return;

    const statusArea = document.getElementById('status-area');
    const card = document.getElementById('progress-card');
    const statusText = document.getElementById('status-text');
    const titleEl = document.getElementById('gen-title');
    const pctEl = document.getElementById('gen-pct');
    const fillEl = document.getElementById('gen-fill');
    const stepsEl = document.getElementById('gen-steps');
    const extraEl = document.getElementById('gen-extra');
    const spinnerEl = document.getElementById('gen-spinner');

    let displayed = 0;      // smoothed % shown to the user
    let creepTimer = null;

    // ---- UI helpers -------------------------------------------------------
    function resetCard() {
        card.className = 'gen-progress';
        fillEl.classList.add('gen-progress__fill--indeterminate');
        extraEl.style.display = 'none';
        extraEl.innerHTML = '';
        spinnerEl.style.display = '';
        displayed = 0;
        setPct(0);
        setStep('queued');
    }
    function setPct(pct) {
        displayed = Math.max(0, Math.min(100, pct));
        fillEl.classList.remove('gen-progress__fill--indeterminate');
        fillEl.style.width = displayed + '%';
        pctEl.textContent = Math.round(displayed) + '%';
    }
    function setStep(name) {
        const order = ['queued', 'generating', 'rendering', 'done'];
        const idx = order.indexOf(name);
        stepsEl.querySelectorAll('li').forEach((li) => {
            const i = order.indexOf(li.getAttribute('data-step'));
            li.classList.remove('is-active', 'is-done');
            if (i < idx) li.classList.add('is-done');
            else if (i === idx) li.classList.add(name === 'done' ? 'is-done' : 'is-active');
        });
    }
    function stepForPct(p) {
        if (p >= 100) return 'done';
        if (p >= 80) return 'rendering';
        if (p >= 15) return 'generating';
        return 'queued';
    }
    function stopCreep() { if (creepTimer) { clearInterval(creepTimer); creepTimer = null; } }

    // Gentle forward creep toward a ceiling so the bar feels alive between server updates
    // (the Python render is a single step, so real granular progress isn't available).
    function startCreep() {
        stopCreep();
        creepTimer = setInterval(() => {
            const ceiling = 92;
            if (displayed < ceiling) {
                const step = Math.max(0.3, (ceiling - displayed) * 0.04);
                setPct(displayed + step);
                setStep(stepForPct(displayed));
            }
        }, 700);
    }

    function showDeferred(message) {
        stopCreep();
        card.className = 'gen-progress gen-progress--deferred';
        titleEl.textContent = 'Queued for after hours';
        statusText.textContent = message || 'Generation is paused during business hours; your diagram will run overnight.';
        fillEl.classList.remove('gen-progress__fill--indeterminate');
        fillEl.style.width = '100%';
        pctEl.textContent = '⏸';
        setStep('queued');
        extraEl.style.display = 'block';
        extraEl.innerHTML = '<a href="/diagrams/my-diagrams" class="btn btn-outline-secondary btn-sm">'
            + '<i class="bi bi-clock-history me-1"></i>View in My Diagrams</a>';
        enableSubmit();
    }
    function showError(msg) {
        stopCreep();
        card.className = 'gen-progress gen-progress--error';
        spinnerEl.style.display = 'none';
        titleEl.textContent = 'Generation failed';
        statusText.textContent = msg;
        pctEl.textContent = '';
        fillEl.style.width = '0%';
        enableSubmit();
    }
    function showDone() {
        stopCreep();
        card.className = 'gen-progress gen-progress--done';
        titleEl.textContent = 'Your diagram is ready!';
        statusText.textContent = 'Redirecting…';
        setPct(100);
        setStep('done');
    }
    function enableSubmit() {
        const b = form.querySelector('button[type="submit"]');
        if (b) b.disabled = false;
    }

    // ---- submit -----------------------------------------------------------
    form.addEventListener('submit', async function (e) {
        e.preventDefault();

        const drawioNativeCheckbox = document.getElementById('drawioNative');
        const formData = {
            title: document.getElementById('title').value,
            prompt: document.getElementById('prompt').value,
            diagramType: 'python',
            format: document.getElementById('diagramFormat').value,
            style: document.getElementById('style').value,
            theme: (document.getElementById('theme') || {}).value || 'default',
            quality: document.getElementById('quality').value,
            drawioNative: drawioNativeCheckbox ? drawioNativeCheckbox.checked : false
        };

        statusArea.style.display = 'block';
        resetCard();
        titleEl.textContent = 'Generating your diagram…';
        statusText.textContent = 'Submitting request…';
        const submitButton = form.querySelector('button[type="submit"]');
        submitButton.disabled = true;

        try {
            const response = await fetch('/diagrams/generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(formData)
            });
            const result = await response.json();
            if (!result.success) throw new Error(result.message || 'Failed to generate diagram');

            if (result.deferred) {
                showDeferred(result.message);
                return;
            }

            setPct(8);
            setStep('generating');
            statusText.textContent = 'Claude is designing your architecture…';
            startCreep();
            await pollDiagramStatus(result.diagramId);

        } catch (error) {
            console.error('❌ Error:', error);
            showError(error.message);
        }
    });

    // ---- poll -------------------------------------------------------------
    async function pollDiagramStatus(diagramId) {
        const maxAttempts = 150;   // 150 × 2s = 5 minutes
        let attempts = 0;
        const startTime = Date.now();
        await new Promise((r) => setTimeout(r, 2000));

        const poll = async () => {
            if (attempts >= maxAttempts) {
                showError('This is taking longer than expected. It will keep running — check "My Diagrams" shortly.');
                return;
            }
            attempts++;
            const elapsed = Math.floor((Date.now() - startTime) / 1000);

            let result;
            try {
                const response = await fetch(`/diagrams/status/${diagramId}`);
                if (response.status === 404) { setTimeout(poll, 2000); return; }
                result = await response.json();
            } catch (err) {
                setTimeout(poll, 2000);
                return;
            }

            if (result.status === 'completed') {
                showDone();
                setTimeout(() => { window.location.href = `/diagrams/view/${diagramId}`; }, 900);
                return;
            }
            if (result.status === 'failed') {
                showError(result.error || result.message || 'Diagram generation failed');
                return;
            }
            if (result.status === 'deferred') {
                showDeferred(result.message);
                return;
            }

            // still generating — honor real progress if the API reported a higher number
            if (typeof result.progress === 'number' && result.progress > displayed) {
                setPct(result.progress);
                setStep(stepForPct(displayed));
            }
            statusText.textContent = elapsed < 25
                ? `Claude is designing your architecture… (${elapsed}s)`
                : `Rendering your diagram… (${elapsed}s)`;
            setTimeout(poll, 2000);
        };

        await poll();
    }
});
