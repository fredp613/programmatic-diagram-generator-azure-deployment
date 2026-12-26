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
- The AI helper: `api/scripts/assist.py` (three modes), `api/routes/assist.js`,
  `webapp-frontend/routes/assist.js`, `public/js/ai-chat.js`. It only ever
  **proposes** — applying a suggestion goes through the same save path a hand
  edit does, so there is no route that writes on the model's say-so.
- Interactive diagrams + reports: `api/scripts/graph_export.py` (graphviz `-Tjson` → nodes,
  edges, clusters, inlined icons), `api/scripts/describe_diagram.py` (the prose),
  `api/routes/report.js`, `webapp-frontend/services/reportBuilder.js` (standalone HTML) and
  `services/docxBuilder.js` (Word), rendered by `public/js/diagram-view.js` (D3).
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
  defaults to **`low`**: `minimal` spends 0 reasoning tokens but emitted invalid Python
  (`logs >> backup Edge()`), so it is not worth the saving. Empty output almost always means
  reasoning ate the budget. Report prose has its own, larger budget
  (`AZURE_OPENAI_REPORT_MAX_TOKENS`, default 16000).
- **`VALID_CLASSES` in `generate_diagram.py` is fed to the model verbatim** as "use ONLY these
  EXACT classes". Every name must exist in the installed `diagrams` package — ten did not, which
  made azure-styled diagrams fail their imports and silently fall back to generic. Verify before
  adding.
- **Node >= 22 is required.** `better-sqlite3` v13 declares `engines.node >= 22`; on Node 20 its
  prebuild loads and then *segfaults* (exit 139) when a database is opened.
- **The deployed data is ephemeral.** SQLite lives on the App Service container filesystem,
  which is wiped on every restart/redeploy. See [`deployment/DEPLOYMENT-SQLITE.md`](./deployment/DEPLOYMENT-SQLITE.md).
- **Interactive view and reports need `graphData`.** It is produced by the renderer and
  carried through `queueManager` → the API status payload → the webapp's Diagram record.
  Diagrams generated before it existed have none, and the UI must say so rather than
  render an empty report.
- **`Model.find(filter)` takes only a filter.** Sorting is chained — `.sort({ createdAt: -1 })`.
  A second argument is silently ignored, so the rows come back unordered.
- **The model layer is Mongoose-*shaped*, not Mongoose.** It has `create`, `find`,
  `findOne`, `findById`, `findByIdAndUpdate`, `findOneAndUpdate`, `findByIdAndDelete`,
  `deleteOne` and `deleteMany` — and **no `updateOne`/`updateMany`**. Calling one throws
  at runtime, not at startup, so it only shows up when that route is exercised.
- **Don't reuse an element id for a section and its canvas.** `CSDiagram.render()` clears the
  element it is given; `querySelector('#diagram')` matched the enclosing `<section>` and wiped
  its heading, toolbar and legend. The canvas is `#diagram-canvas`.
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

- **`styleOptions` in `generator.hbs` decides which format offers which style.**
  Setting `#style` to a value the current format's list does not hold silently
  leaves the old selection. Look the owning format up from `styleOptions`
  rather than hardcoding it. The rebuild also used to bucket styles into four
  hardcoded group names and threw on anything else — leaving the select empty.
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
- The standalone report must stay self-contained: D3, the renderer, the graph and every
  icon are inlined so it opens from a disk with no network. Don't swap any of them for a
  CDN link.
- Design tokens live in `webapp-frontend/public/css/aegis-tokens.css`, taken from
  the brand layer at **aegis-id.io** (`styles/brand-layer.css`) — brand `#0F75BC`,
  Saira/Inter/JetBrains Mono. Use the `--ag-*` variables rather than hex values, and
  keep every token defined on bare `:root` — one declared only inside a media query
  is the classic unreadable-page bug. `aegis-app.css` re-points Bootstrap's own
  `--bs-*` variables at those tokens, which is why components restyle without
  per-component rules; it must load **after** bootstrap.min.css.
- **Dark mode is real.** `theme.js` sets `data-theme` *and* `data-bs-theme` together —
  set one without the other and the page goes half dark. "auto" removes both.
- **Nothing is loaded from a CDN.** Bootstrap, its icons and the brand fonts are
  vendored under `public/vendor` and `public/fonts`; the app used to lose all styling
  whenever jsdelivr was unreachable. Don't reintroduce a CDN link.
- **Vendor brand colours are not ours to restyle.** `examples.hbs` and `home.hbs`
  carry literal hexes like `#0078d4` (Azure) and `#ff9900` (AWS) on provider tiles.
  Those are correct as literals; every *other* literal colour in a view is a bug.
- The standalone report embeds the brand fonts as base64 and strips the token file's
  `@import` — a report must open from a disk with no network.
