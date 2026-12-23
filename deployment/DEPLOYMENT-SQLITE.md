# SQLite storage — what it means for this deployment

The API and webapp were ported from MongoDB/Cosmos DB to **SQLite**. There is no
database resource in Azure any more: each app keeps its own SQLite file inside its
own container.

## ⚠️ The data is ephemeral

Azure App Service container filesystems are **wiped on every restart, redeploy and
scale event**. Because the SQLite files live inside the containers, that means:

| Resets on restart | Where |
|---|---|
| User accounts (registrations) | webapp — `users` table |
| Diagram history | webapp — `diagrams` table |
| Login sessions | webapp — `sessions.db` |
| Usage counters / rate-limit history | API — `usage` table |
| Queued + deferred generation requests | API — `queue` table |
| Active generation-window override | API — `settings` table |

A restart happens when you redeploy, when you change an app setting, when the
platform patches the host, and whenever App Service recycles the worker. In
practice: **expect the data to disappear regularly.** Anyone signed in is signed
out and has to register again.

This was a deliberate trade-off — it removes the Cosmos DB bill and the
provisioning step, in exchange for not retaining anything.

## Also: single instance only

SQLite cannot be shared across App Service instances. Do not scale the plan out
beyond one instance; two instances would each have their own divergent database.
Scaling *up* (a bigger SKU) is fine.

## Making it durable, if you change your mind

1. Attach persistent storage to the app (Azure Files share mounted at, say,
   `/mnt/data`), then set `SQLITE_PATH=/mnt/data/diagram-generator.db`.
   Note that SQLite over SMB has known locking problems — disable WAL
   (`db/sqlite.js` sets `journal_mode = WAL`; it is not safe on SMB) and keep to a
   single instance.
2. Or go back to a managed database. The storage layer is isolated behind
   `api/db/sqlite.js` and `webapp-frontend/db/{sqlite,model}.js`, so the route and
   service code does not need to change.

## Where the files live

| App | Env var | Default in container |
|---|---|---|
| API | `SQLITE_PATH` | `/app/data/diagram-generator.db` |
| Webapp | `SQLITE_PATH` | `/app/data/diagram-generator-web.db` |
| Webapp sessions | *(derived)* | `<dir of SQLITE_PATH>/sessions.db` |

Locally they default to `api/data/` and `webapp-frontend/data/`, both git-ignored.

## Inspecting the database

The generation-window admin CLI talks to the file directly, so it must run
**inside** the API container (App Service → SSH), not from your laptop:

```bash
node scripts/generation-override.js status
node scripts/generation-override.js enable 60
node scripts/generation-override.js clear
```

Run it anywhere else and it just creates a new, unrelated database.

---

## Model backend: Azure AI Foundry (no API keys)

Generation runs on **Azure AI Foundry** in your own subscription. There is no Anthropic key, and
no API key of any kind: the API container authenticates with **Entra ID**.

| Piece | Value |
|---|---|
| Foundry account | `vanguardcs-diagram-foundry` (kind `AIServices`, SKU `S0`) |
| Region | `canadaeast` — the cheap gpt-5 nano/mini models are not offered in `canadacentral` |
| Deployment | `gpt-5-nano`, SKU `GlobalStandard`, capacity 10 |
| Auth | API app's **system-assigned managed identity** + `Cognitive Services OpenAI User` on the account |
| Local auth | `DefaultAzureCredential` → your `az login` session (you need the same role) |

`./deployment/deploy-vanguardcs.sh init` (or `settings`) creates the account, the model deployment,
enables the identity and assigns the role. All of it is idempotent.

### Cost

`GlobalStandard` is the cheapest tier: **pay-per-token, no hourly or provisioned commitment**.
Nothing accrues while the app is idle. Note that "Global" means requests may be served by capacity
**outside Canada** — if that is unacceptable, switch to a model/region offering a regional
`Standard` SKU (in `canadaeast`, `gpt-4.1-mini` has one) and set `FOUNDRY_*` accordingly.

### Reasoning tokens — the thing that will surprise you

`gpt-5-nano` is a reasoning model: it spends billed completion tokens on hidden reasoning before
emitting any code, and those count against `max_completion_tokens`. Measured on an identical
prompt: `reasoning_effort=minimal` → **0** reasoning tokens; `low` → **1088**. `minimal` is the
default here on cost grounds and produced valid diagram code.

Tune with app settings, no rebuild needed:

```bash
az webapp config appsettings set -g rg-diagram-generator -n vanguardcs-diagram-api --settings \
  AZURE_OPENAI_REASONING_EFFORT=low \
  AZURE_OPENAI_MAX_COMPLETION_TOKENS=8000
```

If a diagram comes back with `model returned no content`, reasoning consumed the whole budget:
raise `AZURE_OPENAI_MAX_COMPLETION_TOKENS` or lower the effort.

### Image pulls

App Service does **not** reliably re-pull a floating `:latest` tag on restart. The deploy script
pins each app to the image **digest** after every build, which forces the pull. If you deploy by
hand, do the same or you may keep serving the previous image.
