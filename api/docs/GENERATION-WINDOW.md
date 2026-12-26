# Generation window — protecting the day-to-day site

> **Off by default since December 2026.** `GENERATION_WINDOW_ENABLED` defaults to
> `false`, so generation runs whenever it is asked for. Everything below still
> works and is still deployed — set the flag to `true` to pause again.
>
> Why it was turned off: what the pause did to someone using the site in the
> afternoon was accept their diagram, answer `deferred`, and leave it in a queue
> for hours. The cost it was protecting is per-token and is paid whenever the
> work runs, so deferring postpones the bill rather than avoiding it; the CPU it
> was protecting is one B1 instance, which the queue already serialises.
>
> To pause again over different hours, set `GENERATION_WINDOW_ENABLED=true` with
> `GENERATION_BUSINESS_START` / `GENERATION_BUSINESS_END` (and `GENERATION_TZ`),
> then `./deployment/deploy-vanguardcs.sh settings`.

Diagram generation is heavy: each request spawns Python + Graphviz and calls the model, which
spikes CPU/memory and latency on the container that also serves the live web app. When the gate
is **enabled**, generation is **paused during business hours** and runs **overnight** instead.
An admin can temporarily re-open it with a **timed override**.

- **Location:** Ottawa/Ontario → timezone `America/Toronto` (Eastern). DST is handled
  automatically (EDT until 2026-11-01, EST after) — no hardcoded UTC offset.
- **Default business window:** `07:00–19:00` ET. During this band, generation is paused.
- **Overnight (`19:00–07:00` ET):** generation runs normally.

## How it behaves

| Time (ET) | New request | Existing queue |
|---|---|---|
| Business hours, no override | Accepted and **deferred** (status `deferred`) with a message | Held, not processed |
| Business hours, override active | Processed immediately | Drains |
| Overnight | Processed immediately | Drains |

Deferred requests are **persisted to MongoDB** (`queue` collection) so they survive an API
restart, and a 60-second scheduler drains them automatically the moment the window opens at
19:00 ET. End users see: *"Diagram generation is paused during business hours … your request is
queued and will run automatically after 19:00."*

## Configuration (`api/.env`)

```bash
# Generation window
GENERATION_WINDOW_ENABLED=true          # false = run 24/7 (kill switch, no gating)
GENERATION_BUSINESS_START=07:00         # pause generation from here...
GENERATION_BUSINESS_END=19:00           # ...until here (local time)
GENERATION_TZ=America/Toronto           # IANA zone; DST-aware
GENERATION_MAX_OVERRIDE_MIN=720         # cap on a single override (minutes)

# Admin controls — REQUIRED to use the override endpoint. No key => admin API disabled.
ADMIN_KEY=<long-random-secret>
```

`ADMIN_KEY` is a secret — keep it in the git-ignored `.env`, never in source. A window that
crosses midnight is supported (e.g. `GENERATION_BUSINESS_START=22:00`,
`GENERATION_BUSINESS_END=06:00`).

## Admin override — the command

Run generation during business hours when you (the admin) actually need it. Two ways:

**1. CLI (works even if the API is not running — talks to Mongo directly):**

```bash
cd api
npm run gen:status                 # show window + override state
npm run gen:override -- 60         # allow generation for the next 60 minutes
npm run gen:clear                  # end the override now
```

**2. HTTP (against a running API), guarded by `x-admin-key`:**

```bash
# Status
curl -H "x-admin-key: $ADMIN_KEY" http://localhost:3000/api/admin/generation/status

# Override for 90 minutes
curl -X POST http://localhost:3000/api/admin/generation/override \
  -H "x-admin-key: $ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"minutes":90}'

# End override now
curl -X DELETE http://localhost:3000/api/admin/generation/override \
  -H "x-admin-key: $ADMIN_KEY"
```

The override **auto-expires** after its duration (or `GENERATION_MAX_OVERRIDE_MIN`, whichever is
smaller), so it can't be left on by accident. Clearing mid-drain re-pauses at the next request /
scheduler tick if still in business hours.

## Runbook (process-wise)

**Normal day**
1. Users submit diagrams during the day → requests are accepted and **queued**, not run.
2. At **19:00 ET** the scheduler opens the window and the overnight drain processes the backlog.
3. By morning the queue is empty; the live site was never impacted during business hours.

**Exception — an admin needs a diagram during the day**
1. `cd api && npm run gen:override -- 60` (or the POST endpoint).
2. Confirm with `npm run gen:status` → `processingAllowed: true`.
3. Generate as normal; queued items drain within ~60s (or instantly via the override endpoint).
4. The override auto-reverts after the duration — or run `npm run gen:clear` to stop early.

**Turn the gate off entirely (e.g. a maintenance weekend)**
- Set `GENERATION_WINDOW_ENABLED=false` and restart the API → generation runs 24/7, no gating.

**Verify after deploy**
```bash
curl http://localhost:3000/health                                   # queue + env
curl -H "x-admin-key: $ADMIN_KEY" http://localhost:3000/api/admin/generation/status
```

## Where it lives (for maintainers)

| Concern | File |
|---|---|
| Window/override logic (time math, Mongo-backed override) | `api/services/generationWindow.js` |
| Queue gating + deferral + restart-safe restore + scheduler | `api/services/queueManager.js` |
| Admin endpoints | `api/routes/admin.js` |
| Wiring (build window, attach to queue, start scheduler) | `api/server.js` (`initServices`) |
| Admin CLI command | `api/scripts/generation-override.js` |
| Config + env | `api/config.js` (`generation`, `admin`) |
| Webapp: deferred status surfaced to users | `webapp-frontend/routes/diagrams.js`, `models/Diagram.js` |
