# CLAUDE.md

Working memory for Claude Code in the **AI Diagram Generator** repo. For the full contributor
guide see [`AGENTS.md`](./AGENTS.md); for what the tool can produce see [`SKILLS.md`](./SKILLS.md).

## The project in one paragraph

Natural-language → architecture diagram. A prompt (± template/style/quality) is sent to
**Azure AI Foundry** (Azure OpenAI, `gpt-5-nano`), which returns diagram code that Python
(`diagrams` + Graphviz) renders to PNG,
or that a native generator emits as editable Draw.io XML. Three runnable components live side by
side: a **CLI** (`cli/`), an **API server** (`api/`), and a **Handlebars webapp** (`webapp-frontend/`).

## Orient fast

- Generation logic (CLI): `cli/ai-diagram.js` (ESM) → spawns Python.
- API entrypoint: `api/server.js`; config: `api/config.js`; routes: `api/routes/diagram.js`.
- Queue + usage: `api/services/queueManager.js`, `api/services/usageTracker.js`.
- Business-hours gate (pause generation 07:00–19:00 ET, overnight drain, timed admin override):
  `api/services/generationWindow.js`, `api/routes/admin.js`, `api/scripts/generation-override.js`
  — see [`api/docs/GENERATION-WINDOW.md`](./api/docs/GENERATION-WINDOW.md).
- Auth + rate limit: `api/middleware/auth.js` (JWT **and** service-account key).
- Render engine: `api/scripts/generate_diagram.py`, `api/scripts/drawio_native_generator.py`.
- Storage: **SQLite**, not Mongo. `api/db/sqlite.js` is a Mongo-compatible document
  store (so service call sites were left intact); the webapp adds `webapp-frontend/db/model.js`
  (a Mongoose-shaped Model/Document layer) and `db/SqliteSessionStore.js`.
- Webapp → API bridge: `webapp-frontend/services/diagramApiClient.js`.

## Things that will bite you

- **Two module systems.** `cli/` is ESM (`import`); `api/` and `webapp-frontend/` are CommonJS
  (`require`). Match the file you're editing.
- **Node calls Python.** The Node layer only builds prompts and spawns Python; the Python script
  talks to the model and renders. Keep the argv + stdout-JSON / stderr-debug contract intact.
- **Webapp doesn't touch the model directly** — it calls the API with a JWT / service key.
- **Generation is queued + async** with WebSocket progress. Don't block a route on rendering.
- **No API keys.** The model backend is Azure AI Foundry, reached with Entra ID: the API
  container's managed identity holds `Cognitive Services OpenAI User` on the Foundry account,
  and `DefaultAzureCredential` falls back to your `az login` locally. An auth failure here means
  a missing role assignment, not a missing key.
- **`gpt-5-nano` is a reasoning model.** It spends (billed) completion tokens on hidden reasoning
  before emitting code, counted against `max_completion_tokens`. `AZURE_OPENAI_REASONING_EFFORT`
  defaults to `minimal` (measured 0 reasoning tokens, vs 1088 for `low`). Empty output almost
  always means reasoning ate the budget.
- **`VALID_CLASSES` in `generate_diagram.py` is fed to the model verbatim** as "use ONLY these
  EXACT classes". Every name must exist in the installed `diagrams` package — ten did not, which
  made azure-styled diagrams fail their imports and silently fall back to generic. Verify before
  adding.
- **Node >= 22 is required.** `better-sqlite3` v13 declares `engines.node >= 22`; on Node 20 its
  prebuild loads and then *segfaults* (exit 139) when a database is opened.
- **The deployed data is ephemeral.** SQLite lives on the App Service container filesystem,
  which is wiped on every restart/redeploy. See [`deployment/DEPLOYMENT-SQLITE.md`](./deployment/DEPLOYMENT-SQLITE.md).
- **`aggregate()` is intentionally unimplemented** in the SQLite shim — it throws. The old
  pipelines in `usageTracker.js` are plain SQL now.

## Commands

```bash
# CLI
cd cli && npm install && node ai-diagram.js generate "Azure AKS cluster" --style azure --open

# API (needs .env: AZURE_OPENAI_ENDPOINT, JWT_SECRET; SQLITE_PATH optional; `az login` for auth)
cd api && npm install && npm run dev
cd api && npm test                                  # jest --coverage
curl http://localhost:3000/health                   # NB: /health, not /api/health

# Webapp
cd webapp-frontend && npm install && npm run dev
```

## Guardrails

- Secrets live only in git-ignored `.env`. Never commit or hard-code `JWT_SECRET`,
  `SERVICE_ACCOUNT_KEY`, or API keys; flag any you find in source. The model backend needs no key.
- Ask before running deploy scripts, `docker-compose up`, or anything that pushes images / hits
  Azure. Generation bills **your Azure subscription** per token — smoke-test with small prompts.
- Never commit generated output (`api/diagrams/*.png`, `cli/.temp-ai-diagrams/`), `venv/`, or
  `node_modules/`; treat those as vendored/artifacts.

## Deploy (high level)

Docker images → Azure Container Registry → two Web Apps for Containers, plus an Azure AI Foundry
account for the model. **No database resource** — each app keeps a SQLite file inside its own
container. Images are pinned by digest on deploy (App Service won't reliably re-pull `:latest`).

```bash
SUBSCRIPTION=<sub> ./deployment/deploy-vanguardcs.sh init      # idempotent upsert
./deployment/deploy-vanguardcs.sh update                       # rebuild + restart
./deployment/deploy-vanguardcs.sh settings                     # re-apply app settings
```

Details in [`deployment/DEPLOYMENT-SQLITE.md`](./deployment/DEPLOYMENT-SQLITE.md).
[`deployment/DEPLOYMENT.md`](./deployment/DEPLOYMENT.md) is the older Cosmos-era guide.

- Diagram styles live in `VALID_CLASSES` in `api/scripts/generate_diagram.py`, and
  `--style`'s argparse choices are derived from it. The webapp offers the same set
  in two places (`views/generator.hbs`: the static `<option>`s and the `styleOptions`
  JS that rebuilds the select). Add a style in all three, and only with class names
  that exist in the installed `diagrams` package — an unknown style makes argparse
  reject the call and the generation fails before the model is reached.
- Never pass user input to `exec()`/a shell string. `queueManager` spawns the
  renderer with `execFile` and an argv array for this reason; the prompt is
  attacker-controlled.
- `webapp-frontend/public/images/**` is deliberately exempt from the `*.png` ignore
  rule: those are source assets, not generated output.
