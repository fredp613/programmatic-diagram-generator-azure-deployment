# AGENTS.md

Guidance for AI coding agents (and humans) working in the **AI Diagram Generator** monorepo.
This is the vendor-neutral companion to [`CLAUDE.md`](./CLAUDE.md); read both.

## What this project is

An AI-powered architecture-diagram toolkit. A natural-language prompt (plus optional
template/style/quality) is sent to Anthropic Claude, which returns diagram code that is
rendered to an image or editable XML. It ships in three independently runnable components.

| Component | Path | Runtime | Role |
|---|---|---|---|
| **CLI** | `cli/` | Node.js (ESM) + Python | Local one-shot diagram generation |
| **API server** | `api/` | Node.js (CommonJS) + Python | RESTful generation service with auth, queue, rate limits |
| **Webapp frontend** | `webapp-frontend/` | Node.js (CommonJS) | Handlebars UI + user accounts; calls the API |

Rendering backends:
- **Python `diagrams` library + Graphviz** → PNG (official cloud icons).
- **Draw.io native generator** (`api/scripts/drawio_native_generator.py`) → editable `.drawio` XML.

## Repository layout

```
cli/                     Standalone CLI (ai-diagram.js is the entrypoint)
api/                     Express API server
  server.js              App bootstrap (Express + ws + SQLite)
  config.js              Central config (env-driven)
  routes/diagram.js      /api/diagram/* endpoints
  services/              queueManager.js, usageTracker.js
  db/sqlite.js           Mongo-compatible document store over SQLite
  middleware/auth.js     JWT + service-account auth, rate limiting
  scripts/               generate_diagram.py, drawio_native_generator.py, token/JWT helpers
  Dockerfile, docker-compose.yml
webapp-frontend/         Express + Handlebars MVC (models/ controllers/ routes/ services/ views/)
  db/                    SQLite store, Mongoose-shaped model layer, session store
docs/                    Shared docs (styles, icons, examples, env templates)
deployment/              Azure deployment guide + deploy.sh
scripts/                 Install helpers
```

## Tech stack

**Shared:** Node.js **≥22** (`better-sqlite3` v13 requires it; Node 20 segfaults),
Azure AI Foundry / Azure OpenAI (default deployment `gpt-5-nano`, Entra ID auth, no API key),
`dotenv`, Docker.

**CLI (`cli/`)** — ESM (`"type": "module"`):
`@anthropic-ai/sdk`, `commander`, `chalk`, `inquirer`, `ora`, `fs-extra`, `simple-git`.
Shells out to Python via `child_process.spawn`.

**API (`api/`)** — CommonJS:
`express`, `better-sqlite3` (via the Mongo-compatible shim in `api/db/sqlite.js`),
`ioredis`/`redis` (unused — `config/redis.js` is empty), `ws` (WebSocket), `jsonwebtoken`,
`bcryptjs`, `cors`. Diagram rendering runs Python (`diagrams`, `graphviz`, `anthropic`) as a
subprocess. Tests: `jest`; dev: `nodemon`.

**Webapp (`webapp-frontend/`)** — CommonJS:
`express`, `express-handlebars`, `passport` + `passport-local`, `express-session`,
`better-sqlite3` (behind `db/model.js`, a Mongoose-shaped layer, plus the in-repo
`db/SqliteSessionStore.js`), `helmet`, `compression`, `morgan`, `method-override`,
`express-rate-limit`, `axios`/`node-fetch`, `jsonwebtoken`.

**Python:** `diagrams`, `graphviz`, `anthropic` (see `api/requirements.txt`); system `graphviz` binary required.

## Setup & common commands

```bash
# CLI
cd cli && npm install
pip3 install diagrams graphviz anthropic && brew install graphviz   # macOS
node ai-diagram.js generate "Azure AKS cluster" --style azure --open
node ai-diagram.js list-templates
node ai-diagram.js list-styles

# API
cd api && npm install
cp .env.example .env            # add AZURE_OPENAI_ENDPOINT, JWT_SECRET (SQLITE_PATH optional)
# auth is Entra ID: `az login` locally, managed identity in Azure
npm run dev                     # local (nodemon) — no external services needed
npm test                        # jest --coverage

# Webapp
cd webapp-frontend && npm install
cp .env.example .env            # add API_URL, API_JWT_SECRET, SESSION_SECRET (SQLITE_PATH optional)
npm run dev
```

## Conventions & guardrails

- **Module systems differ per package.** `cli/` is ESM; `api/` and `webapp-frontend/` are
  CommonJS. Match the surrounding file — don't mix `import`/`require` within a package.
- **Secrets live in `.env` only.** Never hard-code or commit API keys, `JWT_SECRET`,
  `SERVICE_ACCOUNT_KEY`, or Mongo URIs. `.env` files are git-ignored; keep it that way.
  If you spot a committed secret or fallback secret in source, flag it — don't propagate it.
- **The webapp never calls Claude directly.** It authenticates to the API with a JWT / service
  key (`webapp-frontend/services/diagramApiClient.js`) and the API owns all generation.
- **Generation is async & queued.** New request flow goes through `queueManager.enqueue()`;
  progress is pushed over WebSocket. Don't add synchronous long-running generation to a route.
- **Python is the render engine.** Node builds the prompt and spawns
  `api/scripts/generate_diagram.py` (or the CLI's own pipeline). Keep the Node↔Python contract
  (argv + JSON on stdout, debug on stderr) intact when editing either side.
- **Model IDs are env-configurable** (`ANTHROPIC_MODEL` / `CLAUDE_MODEL`). Don't hard-code a
  model string in logic; read it from config.
- **Do not commit generated artifacts** (`api/diagrams/*.png`, `cli/.temp-ai-diagrams/`) or
  `venv/`, `node_modules/`.

## Testing & verification

- API has Jest (`npm test`). CLI/webapp have no real test suite — verify by running a
  generation end-to-end and confirming an output file is produced.
- Health check: `curl http://localhost:3000/health` (there is **no** `/api/health` route).
- After changes to the Python contract, run one CLI generation and one API generation.

## Deployment

Docker images → Azure Container Registry → two Web Apps for Containers, via the idempotent
`deployment/deploy-vanguardcs.sh`. There is **no database resource**: each app stores SQLite
inside its own container, which means the data is **ephemeral** (wiped on restart/redeploy).
See [`deployment/DEPLOYMENT-SQLITE.md`](./deployment/DEPLOYMENT-SQLITE.md).
`api/docker-compose.yml` still references mongo + redis and is stale.

## Safety notes for agents

- Ask before running `deploy*.sh`, `docker-compose up`, or anything that pushes images or
  touches Azure — these are outward-facing and cost money.
- Generation calls the paid Anthropic API. Prefer `--quality simple` / small prompts when
  smoke-testing.
- Treat everything under `venv/` and `node_modules/` as vendored — never edit.
