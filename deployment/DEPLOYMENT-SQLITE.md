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
