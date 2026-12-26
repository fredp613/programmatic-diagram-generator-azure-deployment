// QueueManager - Complete Version with Draw.io XML Support
const redis = require('../config/redis');
const { exec, execFile } = require('child_process');
const path = require('path');
const util = require('util');
const { EventEmitter } = require('events');
const execPromise = util.promisify(exec);
const execFilePromise = util.promisify(execFile);
const scriptPath = path.join(__dirname, '../scripts/generate_diagram.py');


class QueueManager extends EventEmitter {
    constructor(db, usageTracker) {
        super();
        this.db = db;
        this.usageTracker = usageTracker;
        this.queue = [];
        this.processing = false;
        this.currentRequest = null;
        this.wsClients = new Map();
        this.generationWindow = null;   // optional business-hours gate
        this._scheduler = null;
        this._lastAllowed = null;
    }

    setWebSocketServer(wss) {
        this.wss = wss;
    }

    /** Attach a GenerationWindow to pause processing during business hours. */
    setGenerationWindow(generationWindow) {
        this.generationWindow = generationWindow;
    }

    /** May the queue process right now? No window attached => always allowed. */
    async canProcessNow() {
        if (!this.generationWindow) return true;
        try {
            return await this.generationWindow.isProcessingAllowed();
        } catch (err) {
            // isProcessingAllowed already fails closed during business hours; a throw here
            // is unexpected — pause to be safe.
            console.error('⚠️  canProcessNow check failed; pausing:', err.message);
            return false;
        }
    }

    /**
     * Poll the window state every `intervalMs`. When it flips OPEN, drain any deferred
     * requests; log transitions. Idempotent — a second call is a no-op.
     */
    startScheduler(intervalMs = 60000) {
        if (this._scheduler || !this.generationWindow) return;
        this._scheduler = setInterval(async () => {
            const allowed = await this.canProcessNow();
            if (allowed !== this._lastAllowed) {
                console.log(allowed
                    ? '▶️  Generation window OPEN — processing resumes.'
                    : '⏸️  Generation window CLOSED — new work deferred to overnight.');
                this._lastAllowed = allowed;
            }
            if (allowed && this.queue.length > 0 && !this.processing) {
                this.processQueue();
            }
        }, intervalMs);
        if (this._scheduler.unref) this._scheduler.unref();
        console.log(`✓ Generation-window scheduler started (every ${Math.round(intervalMs / 1000)}s)`);
    }

    stopScheduler() {
        if (this._scheduler) {
            clearInterval(this._scheduler);
            this._scheduler = null;
        }
    }

    broadcastUpdate(requestId, update) {
        const client = this.wsClients.get(requestId);
        if (client && client.readyState === 1) {
            client.send(JSON.stringify(update));
        }
    }

    async enqueue(options) {
        const request = {
            requestId: 'req_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9),
            userId: options.userId,
            userTier: options.userTier,
            prompt: options.prompt,
            format: options.format || 'graphviz',
            diagramType: options.diagramType || 'python',
            templateType: options.templateType,  // For draw.io templates
            style: options.style || options.templateType || 'azure',
            theme: options.theme || 'default',
            quality: options.quality || 'standard',
            outputFormat: options.outputFormat || 'png',
            drawioNative: options.drawioNative || false,  // NEW: Draw.io XML export flag
            timestamp: new Date()
        };
        
        const allowed = await this.canProcessNow();
        request.deferred = !allowed;

        this.queue.push(request);

        // Persist the full payload so a deferred request survives an API restart.
        await this.persistRequest(request, allowed ? 'queued' : 'deferred');

        console.log(`✓ Enqueued: ${request.requestId}`);
        console.log(`  Type: ${request.diagramType}`);
        console.log(`  Format: ${request.format}, Style: ${request.style}`);
        if (request.diagramType === 'python') {
            console.log(`  Quality: ${request.quality}, DrawioNative: ${request.drawioNative}`);
        }
        console.log(`  Queue length: ${this.queue.length}${request.deferred ? ' (deferred — business hours)' : ''}`);

        this.emit('enqueued', request);

        if (allowed && !this.processing) {
            this.processQueue();
        }

        return {
            success: true,
            requestId: request.requestId,
            position: this.queue.length,
            estimatedWaitTime: this.queue.length * 30,
            status: request.deferred ? 'deferred' : 'queued',
            deferred: request.deferred,
            message: request.deferred && this.generationWindow
                ? this.generationWindow.deferMessage()
                : 'Your request has been queued for processing.'
        };
    }

    /** Upsert a request's payload + status into the queue collection (restart-safe). */
    async persistRequest(request, status) {
        if (!this.db) return;
        try {
            await this.db.collection('queue').updateOne(
                { requestId: request.requestId },
                { $set: { ...request, status, updatedAt: new Date() } },
                { upsert: true }
            );
        } catch (error) {
            console.error('Enqueue persist error:', error.message);
        }
    }

    async processQueue() {
        if (this.processing || this.queue.length === 0) {
            return;
        }

        // Business-hours gate: leave everything queued until the window opens.
        if (!(await this.canProcessNow())) {
            console.log(`⏸️  Generation paused (business hours) — ${this.queue.length} request(s) deferred.`);
            return;
        }

        this.processing = true;

        while (this.queue.length > 0) {
            // Stop if the window closed mid-drain (e.g. an override expired at 07:00).
            if (!(await this.canProcessNow())) {
                console.log(`⏸️  Window closed mid-drain — pausing with ${this.queue.length} request(s) still queued.`);
                break;
            }

            const request = this.queue.shift();
            this.currentRequest = request;

            try {
                console.log(`Processing: ${request.requestId}`);
                this.emit('processing', request);
                await this.processRequest(request);
            } catch (error) {
                console.error(`Processing error:`, error);
                await this.handleRequestFailure(request, error);
            }

            this.currentRequest = null;
        }

        this.processing = false;
    }

    async processRequest(request) {
        const { 
            requestId, 
            prompt, 
            style, 
            format, 
            diagramType, 
            templateType,
            quality, 
            userId, 
            drawioNative,
            theme
        } = request;

        try {
            await this.updateRequestStatus(requestId, 'generating', {
                message: 'Generating diagram...',
                progress: 10
            });

            let result;

            // Route to correct generator based on diagramType
            if (diagramType === 'drawio') {
                console.log(`🎨 Using Draw.io template generator (templateType: ${templateType})`);
                result = await this.generateDrawioDiagram({
                    prompt,
                    templateType,
                    style,
                    requestId
                });
            } else {
                console.log(`🐍 Using Python diagram generator`);
                result = await this.generateDiagramViaPython({
                    prompt,
                    style,
                    format: format || 'graphviz',
                    quality,
                    requestId,
                    drawioNative,
                    theme
                });
            }

            await this.updateRequestStatus(requestId, 'completed', {
                message: 'Completed',
                progress: 100,
                result: result.imageData,
                drawioXml: result.drawioXml
            });

            await this.saveResultToDatabase(requestId, {
                status: 'completed',
                result: result.imageData,
                // The structured graph behind the picture: it drives the
                // interactive view and the report, so it travels with the PNG.
                graph: result.graph || null,
                drawioXml: result.drawioXml,
                svgData: result.svgData,
                code: result.code || result.python_code,
                metadata: result.metadata,
                userId,
                completedAt: new Date()
            });

            this.emit('completed', {
                requestId,
                result: result.imageData,
                drawioXml: result.drawioXml,
                usage: {}
            });

            console.log(`✓ Completed: ${requestId}`);
            console.log(`  Type: ${diagramType}`);
            console.log(`  Has imageData: ${!!result.imageData}`);
            console.log(`  Has drawioXml: ${!!result.drawioXml}, Length: ${result.drawioXml?.length || 0}`);

        } catch (error) {
            console.error(`Failed: ${requestId}`, error);
            throw error;
        }
    }

    /**
     * Generate diagram using Draw.io templates (your existing system)
     */
    async generateDrawioDiagram(params) {
        const { prompt, templateType, style, requestId } = params;
        
        console.log('🎨 Draw.io template generation:', { templateType, style });
        
        // TODO: Implement your existing Draw.io template generation here
        // This is placeholder - replace with your actual implementation
        
        throw new Error('Draw.io template generation not yet implemented in queueManager. Please implement generateDrawioDiagram() method.');
        
        // Example of what this should return:
        // return {
        //     imageData: base64ImageData,
        //     drawioXml: drawioXmlString,  // Optional
        //     metadata: { templateType, style }
        // };
    }

    /**
     * Generate diagram using Python script
     */
    async generateDiagramViaPython(params) {
        const { prompt, style, format, quality, requestId, drawioNative, theme } = params;
        
        const diagramFormat = format || 'graphviz';
        
        // ============================================================================
        // ENHANCED DEBUGGING - Check environment variables before exec
        // ============================================================================
        console.log('\n🐍 Python Execution Environment:');
        console.log('================================');
        console.log('Format:', diagramFormat);
        console.log('Style:', style);
        console.log('Quality:', quality);
        console.log('DrawioNative:', drawioNative);
        // No API key is involved any more: the Python renderer authenticates to
        // Azure AI Foundry with the container's managed identity.
        console.log('AZURE_OPENAI_ENDPOINT:', process.env.AZURE_OPENAI_ENDPOINT || 'NOT SET ✗');
        console.log('AZURE_OPENAI_DEPLOYMENT:', process.env.AZURE_OPENAI_DEPLOYMENT || 'gpt-5-nano (default)');
        console.log('================================\n');

        if (!process.env.AZURE_OPENAI_ENDPOINT) {
            throw new Error('AZURE_OPENAI_ENDPOINT not available in Node.js environment! Check Azure Portal configuration.');
        }
        // ============================================================================
        
        const scriptPath = path.join(__dirname, '../scripts/generate_diagram.py');
        
        // generate_diagram.py takes --type {python,drawio}, not --format. This branch
        // is the Python/Graphviz renderer (drawio is routed away earlier), so the value
        // is always "python". Passing --format made argparse reject the call outright.
        //
        // SECURITY: this used to build one shell string and run it through exec(),
        // i.e. /bin/sh -c. The prompt is attacker-controlled and only its double
        // quotes were escaped, so a prompt containing $(...) or backticks executed
        // as a shell command inside the container. execFile takes an argv array and
        // spawns the binary directly, with no shell to interpret anything, which
        // removes the whole class of problem rather than escaping harder.
        const args = [
            scriptPath,
            '--prompt', prompt,
            '--type', 'python',
            '--style', style,
            '--quality', quality,
            '--request-id', requestId
        ];
        if (theme && theme !== 'default') {
            args.push('--theme', theme);
        }

        try {
            console.log(`Executing Python script...`);
            console.log(`Args: ${JSON.stringify(args)}`);
            console.log(`Working dir: ${process.cwd()}`);
            console.log(`Script path: ${scriptPath}`);
            
            // Explicitly pass environment variables to child process
            const envVars = {
                ...process.env,
                PATH: `${process.env.PATH}:/usr/local/bin:/opt/homebrew/bin`,
                AZURE_OPENAI_ENDPOINT: process.env.AZURE_OPENAI_ENDPOINT,
                AZURE_OPENAI_DEPLOYMENT: process.env.AZURE_OPENAI_DEPLOYMENT || 'gpt-5-nano',
                AZURE_OPENAI_API_VERSION: process.env.AZURE_OPENAI_API_VERSION || '2024-12-01-preview',
                AZURE_OPENAI_REASONING_EFFORT: process.env.AZURE_OPENAI_REASONING_EFFORT || 'minimal',
                PYTHONUNBUFFERED: '1'
            };

            console.log('Environment variables being passed to Python:');
            console.log('- AZURE_OPENAI_ENDPOINT:', envVars.AZURE_OPENAI_ENDPOINT || 'NOT SET');
            console.log('- PATH:', envVars.PATH?.substring(0, 100) + '...');
            
            const { stdout, stderr } = await execFilePromise('python3.11', args, {
                maxBuffer: 10 * 1024 * 1024,
                timeout: 120000,
                cwd: path.join(__dirname, '..'),
                env: envVars
            });

            console.log('Python stdout:', stdout);
            if (stderr) {
                console.log('Python stderr:', stderr);
            }

            const result = JSON.parse(stdout);
            
            if (!result.success) {
                throw new Error(result.error || 'Generation failed');
            }
            
            // Debug logging for result
            console.log('✅ Python result parsed:', {
                success: result.success,
                hasImageData: !!result.imageData,
                imageDataLength: result.imageData?.length || 0,
                hasDrawioXml: !!result.drawioXml,
                drawioXmlLength: result.drawioXml?.length || 0,
                hasSvgData: !!result.svgData,
                hasGraph: !!result.graph,
                graphNodes: result.graph?.nodes?.length || 0,
                format: result.format
            });
            
            return result;

        } catch (error) {
            console.error('❌ Python error:', error);
            console.error('Error details:', {
                message: error.message,
                stdout: error.stdout,
                stderr: error.stderr
            });

            // What the renderer SAID, not what node says about the exit code.
            // execFile rejects on a non-zero exit before its output is read, and
            // the rejection's message is "Command failed:" plus the whole python
            // command line — prompt and all. That string is what reached the
            // person's screen for every failure, while the script's own
            // explanation sat unread in stdout. Two of five OIDC diagrams showed
            // "Command failed: python3.11 /app/scripts/generate_diagram.py
            // --prompt Depict how the Web App..." when what had gone wrong was
            // "Image not created".
            if (error.stdout) {
                let envelope = null;
                try {
                    envelope = JSON.parse(String(error.stdout));
                } catch (parseError) {
                    envelope = null;
                }
                if (envelope && envelope.error) {
                    throw new Error(`Diagram generation failed: ${envelope.error}`);
                }
            }
            const stderr = String(error.stderr || '').trim();
            if (stderr) {
                // The last traceback line names the exception; the command line
                // names nothing a person can act on.
                const lastLine = stderr.split('\n').filter(Boolean).pop();
                if (lastLine && lastLine.length < 300) {
                    throw new Error(`Diagram generation failed: ${lastLine.trim()}`);
                }
            }
            throw new Error(`Diagram generation failed: ${error.message}`);
        }
    }

    async handleRequestFailure(request, error) {
        try {
            await this.updateRequestStatus(request.requestId, 'failed', {
                message: error.message,
                error: error.message
            });

            await this.saveResultToDatabase(request.requestId, {
                status: 'failed',
                error: error.message,
                userId: request.userId
            });

            this.emit('failed', {
                requestId: request.requestId,
                error: error.message,
                code: 'GENERATION_FAILED'
            });

        } catch (updateError) {
            console.error('Error update failed:', updateError);
        }
    }

    async updateRequestStatus(requestId, status, data = {}) {
        const update = {
            requestId,
            status,
            timestamp: new Date().toISOString(),
            ...data
        };

        // Persist lightweight status/progress so HTTP pollers (e.g. the webapp) see live
        // progress, not just the final result. Result payloads are saved separately.
        if (this.db) {
            try {
                await this.db.collection('queue').updateOne(
                    { requestId },
                    { $set: {
                        status,
                        message: data.message || null,
                        progress: (typeof data.progress === 'number') ? data.progress : null,
                        updatedAt: new Date()
                    } },
                    { upsert: true }
                );
            } catch (error) {
                console.error('Status persist error:', error.message);
            }
        }

        this.broadcastUpdate(requestId, update);
        return update;
    }

    async saveResultToDatabase(requestId, data) {
        try {
            if (!this.db) return;

            const collection = this.db.collection('queue');
            
            await collection.updateOne(
                { requestId },
                { 
                    $set: {
                        status: data.status,
                        result: data.result,
                        graph: data.graph,
                        drawioXml: data.drawioXml,  // NEW: Save Draw.io XML
                        svgData: data.svgData,      // NEW: Save SVG data
                        code: data.code,            // NEW: Save generated code
                        error: data.error,
                        metadata: data.metadata,
                        completedAt: data.completedAt,
                        updatedAt: new Date()
                    }
                },
                { upsert: true }
            );
            
            console.log(`✓ DB saved: ${requestId}`);
            console.log(`  Has drawioXml: ${!!data.drawioXml}, Length: ${data.drawioXml?.length || 0}`);

        } catch (error) {
            console.error('DB save error:', error);
        }
    }

    async getRequestStatus(requestId) {
        try {
            // Use the SQLite store only (Redis disabled)
            if (this.db) {
                const dbData = await this.db.collection('queue').findOne({ requestId });
                if (dbData) {
                    return {
                        requestId: dbData.requestId,
                        status: dbData.status,
                        progress: (typeof dbData.progress === 'number') ? dbData.progress : null,
                        message: dbData.message || null,
                        deferred: dbData.status === 'deferred',
                        result: dbData.result,
                        graph: dbData.graph || null,
                        drawioXml: dbData.drawioXml,  // NEW: Return Draw.io XML
                        svgData: dbData.svgData,      // NEW: Return SVG data
                        code: dbData.code,
                        error: dbData.error,
                        completedAt: dbData.completedAt,
                        position: 0
                    };
                }
            }

            console.log(`Request ${requestId} not found in database`);
            return null;
        } catch (error) {
            console.error('Status check error:', error);
            return null;
        }
    }

    async cancelRequest(requestId, userId) {
        const index = this.queue.findIndex(req => 
            req.requestId === requestId && req.userId === userId
        );
        
        if (index > -1) {
            this.queue.splice(index, 1);
            await this.updateRequestStatus(requestId, 'cancelled', {
                message: 'Cancelled by user'
            });
            this.emit('cancelled', { requestId });
            return true;
        }

        return false;
    }

    getQueueStatus() {
        return {
            queueLength: this.queue.length,
            processing: this.processing,
            currentRequest: this.currentRequest ? {
                requestId: this.currentRequest.requestId,
                diagramType: this.currentRequest.diagramType,
                format: this.currentRequest.format,
                style: this.currentRequest.style
            } : null,
            upcomingRequests: this.queue.slice(0, 5).map(req => ({
                requestId: req.requestId,
                diagramType: req.diagramType,
                format: req.format,
                style: req.style
            }))
        };
    }

    getStats() {
        return {
            totalQueued: this.queue.length,
            processing: this.processing,
            activeConnections: this.wsClients.size
        };
    }

    async restoreQueue() {
        if (!this.db) {
            console.log('Queue restore skipped (no db)');
            return;
        }
        try {
            const pending = await this.db.collection('queue')
                .find({ status: { $in: ['queued', 'deferred', 'generating'] } })
                .sort({ timestamp: 1 })
                .toArray();

            for (const doc of pending) {
                this.queue.push({
                    requestId: doc.requestId,
                    userId: doc.userId,
                    userTier: doc.userTier,
                    prompt: doc.prompt,
                    format: doc.format || 'graphviz',
                    diagramType: doc.diagramType || 'python',
                    templateType: doc.templateType,
                    style: doc.style || 'azure',
                    quality: doc.quality || 'standard',
                    outputFormat: doc.outputFormat || 'png',
                    drawioNative: doc.drawioNative || false,
                    timestamp: doc.timestamp || new Date(),
                    deferred: doc.status === 'deferred'
                });
            }

            console.log(`Queue restored: ${this.queue.length} pending request(s)`);

            if (this.queue.length > 0 && await this.canProcessNow()) {
                this.processQueue();
            }
        } catch (error) {
            console.error('Queue restore error:', error.message);
        }
    }

    stopProcessing() {
        this.processing = false;
        console.log('Processing stopped');
    }
}

module.exports = QueueManager;