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
- **The deployed data persists, on `/home`.** The container filesystem is wiped on every
  restart and redeploy, so the database must not live there:
  `WEBSITES_ENABLE_APP_SERVICE_STORAGE=true` mounts the app's `/home` share and
  `SQLITE_PATH` points into it. `/home` is **Azure Files over SMB**, which has no
  shared-memory mapping, so **WAL does not work there** — `db/sqlite.js` asks for a
  journal mode and then *reads back* what the database is actually in, falling back to
  the rollback journal. (The pragma used to sit in a bare `catch`, so a refusal was
  invisible and writes failed later.) **The plan must stay at one instance**: a SQLite
  file cannot be shared across instances over SMB. See
  [`deployment/DEPLOYMENT-SQLITE.md`](./deployment/DEPLOYMENT-SQLITE.md).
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
- The standalone report must stay self-contained: the renderer, the graph and every
  icon are inlined so it opens from a disk with no network. Don't swap any of them for a
  CDN link.
- **There are two diagram engines**, both taking the same graph from
  `graph_export.py` and both returning the same controller: `public/js/diagram-view.js`
  (D3, 274 KB — straight edges, the layout exactly as generated) and
  `public/js/diagram-view-joint.js` (JointJS, 465 KB — edges that route AROUND
  the boxes, clusters that are real containers, draggable link waypoints,
  `addArtifact`). The choice rides on `graph.renderer`, so a diagram reopens and
  its report renders the way it was drawn. `CSDiagram.render()` dispatches;
  `options.renderer` wins for a preview.
- **A report inlines only the engines its own diagrams use** (`services/diagramEngines.js`).
  Inlining both would add 465 KB of JointJS to every D3 report that never calls it.
  `diagram-view-joint.js` installs itself as `window.CSDiagram` when the D3 file is
  absent, which is what makes a JointJS-only report work through the same call.
- **Never give `joint.dia.Paper` an element you did not create for it.** `paper.remove()`
  deletes that element, not just its contents — handing it `#diagram-canvas` meant
  switching back to D3 found no container and drew nothing. The engine appends its own
  `.csd-joint-host` child and gives the Paper that.
- `public/vendor/joint/joint.min.js` is **MPL-2.0** and must stay byte-identical to the
  npm package (`@joint/core@4.3.5`); the licence sits beside it. Patch it only by wrapping
  it from `diagram-view-joint.js`. v4 is deliberate — v3 drags in jQuery and Backbone.
- A one-field write on a diagram uses `findOneAndUpdate` with the owner in the filter,
  not `doc.save()`: `save()` revalidates the whole record, so a diagram written before a
  field became required would 500 on an unrelated change.
- **The page STRUCTURE is aegis-id.io's too, not just the colours** —
  `public/css/aegis-site.css`. The first restyle swapped tokens into a generic
  SaaS template and left the shapes: a navy gradient hero, centred headings,
  gradient icon tiles, a full-bleed blue call-to-action, a navy four-column
  footer. None of those exist on aegis-id.io. Measured off the live site:
  header white / 64px / one hairline rule; container 1188 with 24px padding;
  h1 Saira 700 62px / line-height 1.03 / letter-spacing -0.028em / **left**;
  eyebrow Saira 600 11.5px / 0.13em / uppercase / muted; h2 Saira 700 32px
  left; body Inter 17.6/1.6 muted capped at ~645px; card white / 1px `#e4e4e7`
  / radius 12 / `--ag-raise`; button radius 6px, 10px 17px, 14px/550; footer
  white with one hairline. **Gradients on aegis-id.io: zero.** A gradient or a
  centred heading is the tell that something came from the template.
- `body` has **no `padding-top`**. The old navbar was `position: fixed` and
  needed 70px of clearance; `.ag-header` is `position: sticky` and sits in
  flow, so that padding was an empty band above the header on every page.
- A **vendor colour belongs in a dot, not behind white text**. White on
  `#ff9900` is 2.1:1 and on `#ffca28` is 1.5:1 — unreadable in either theme.
  `.badge-cloud` is a themed pill with the vendor colour as a `--chip-dot`.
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
- **The custom report builder** is `webapp-frontend/routes/builder.js` +
  `services/customReportBuilder.js` (HTML) + `buildCustomDocx` in `docxBuilder.js`
  (Word), edited by `public/js/report-builder.js`. A custom report is a `Report`
  with `scope: 'custom'` whose `content` is `{ blocks: [...] }`.
- **The builder's preview is the server's own renderer in an iframe**, not a
  second implementation of the blocks in the browser. That is why the preview
  can be trusted; don't "optimise" it into client-side rendering.
- **A block's ids are re-resolved by owner at render time** (`resolve()` in
  `routes/builder.js`). A block naming someone else's diagram or dataset must
  render as unavailable, never as their data.
- **Spreadsheets are read by `services/sheetReader.js`, by hand, with no
  dependency.** `xlsx` has an unfixed prototype-pollution advisory and
  `exceljs` pulls in `unzipper` (Zip Slip). Zip entry names are matched against
  a fixed list, never used as paths, and nothing is written to disk. Don't
  swap it for a library without checking those advisories again.
- **Uploads bypass `express.json()`** — the import route mounts `express.raw`
  and takes the filename from `X-Filename`, because the global 100 kB JSON
  limit would 413 a real spreadsheet first.
- **Word gets a table where the HTML gets a chart.** Word will not take an SVG
  without a raster fallback and the container has no browser to rasterize one,
  so `buildCustomDocx` writes the chart's figures as a table and says so in the
  document. Don't ship an empty frame instead.
- **Numbers and booleans are formatted once**, by `cellText` in
  `customReportBuilder.js`, which `docxBuilder.js` imports: Yes/No, thousands
  separators. The chart's table view uses `exact()` in `chart-view.js` — never
  the axis's abbreviated `fmt()`, or the accessible relief would be less
  precise than the picture.
- **`--ag-nav-h` is measured, not assumed.** The builder is a fixed full-height
  app under a fixed navbar whose height changes when it wraps; `report-builder.js`
  measures it and re-measures on resize and after the web fonts land.
- **`ask()` in `assist.py` already returns parsed JSON.** Wrapping it in
  `extract_json()` fails with `'dict' object has no attribute 'strip'`.
- The webapp's entry point is **`server.js`**, not `app.js` — `app.js` only
  exports the Express app, so `node app.js` starts nothing and exits silently.
- Running the API locally needs **`az` on its PATH**: `DefaultAzureCredential`
  shells out to it, and without it every model call fails with "failed to
  retrieve a token".
- **Starting from a document** is `webapp-frontend/routes/intake.js` + `views/intake.hbs`
  + `public/js/intake.js`, over `api/scripts/read_document.py` (fetch and extract)
  and the `project-plan` mode in `assist.py`. A URL, an upload or pasted text
  becomes a *plan* — N diagram briefs and the reports — which the user accepts,
  refines by chat, or dismisses. **`/propose` never generates; only `/accept`
  queues renders**, because N renders for a proposal that gets thrown away bills
  the subscription for nothing.
- **`read_document.py` validates the address the socket actually connected to**
  (`getpeername()`), before the TLS handshake and on every redirect hop — not the
  hostname, and not a resolved address, because DNS can answer publicly for the
  check and privately a moment later. The container holds a managed identity that
  Azure's metadata endpoint hands a token to, so a server-side fetch of an
  attacker-chosen URL is credential theft, not just an open proxy. Redirects are
  followed by hand for the same reason.
- **A `.decode('utf-8', 'replace')` never fails**, so binary came back as a wall of
  U+FFFD and was sent to the model as somebody's design doc. `_looks_like_text()`
  rejects it; a legitimately symbol-heavy document still passes.
- **Planned reports live on the Project as JSON (`plannedReports`), not as `Report`
  rows.** `Report.status` is only `generating | completed | failed` — a placeholder
  would claim work was under way with nothing doing it, spinning for ever.
- **The project page reconciles its own diagrams** (`services/diagramStatus.js`).
  Generation is async and the webapp record only catches up when something asks;
  that used to be the generator page's poll alone, so any diagram whose page was
  closed — every diagram the document import creates — sat on `generating` for ever
  though the render had finished. It also refreshes itself while any are pending.
- **Enqueue and status reconciliation are shared services**
  (`services/enqueueDiagram.js`, `services/diagramStatus.js`), not copies in each
  route: the status endpoint matches on the request id the enqueue sets, so a second
  copy would drift into diagrams that never reconcile. The old enqueue also logged
  the first ten characters of `SERVICE_ACCOUNT_KEY` on every generation.
- **`main.js` looked for `.navbar`** — renamed `.ag-header` by the aegis rebuild —
  with no null check, so *every scroll event on every page* threw. `showToast()`
  likewise appended to a `#toast-container` that no view has ever had. A
  `querySelector(...).foo` with no guard is the shape to watch for.
- **One measure, app-wide**: `--ag-measure` (1188) and `--ag-gutter` (24) in
  `aegis-tokens.css`. The app had FOUR — `.ag-wrap` 1188, Bootstrap `.container`
  1320 at xl, `.report-shell` 1120, `.rp-page` 1100 — and pages mixed them, so a
  page head sat 66px right of the cards under it and the offset changed with the
  viewport. `aegis-app.css` re-points every Bootstrap container at those tokens;
  don't reintroduce a bespoke `max-width` on a page container.
- `justify-content-center` on a form column centres it inside the measure, which
  puts it 198px right of the page head. aegis is left-aligned: don't centre a
  column.
- **A card's shape is in CSS, never inline.** Seven cards carried
  `style="border: 2px solid; border-radius: 10px|15px"`, giving three card
  shapes, none of them aegis's (1px hairline, radius 12). `.card` is defined once
  in `aegis-app.css`; `.card--accent` is the deliberately-highlighted one.
- **In an equal-height row, `.card.h-100 > .card-body` is a flex column and its
  last child gets `margin-top: auto`**, so the action buttons across a row land
  on one line instead of floating at whatever height the description ends.
- **There is no `--ag-ink`.** The text tokens are `--ag-text` and `--ag-muted`,
  two levels, not three. A `var()` with no fallback and no definition silently
  renders as inherited colour, which looks right in light mode and fails in dark.
- **French and English**: `services/i18n.js` + `locales/{en,fr}.json`, reached as
  `{{t 'nav.dashboard'}}` and `req.t(...)`. The locale comes from `?lang=`, then
  the session, then `Accept-Language`, then English; `formatDate` follows it, so
  a French reader gets "26 décembre 2026". Keep the two files at key parity — a
  missing key falls back to English rather than printing the key, so a gap is
  silent unless you check.
- **Client-side strings go through a `<script type="application/json">` island**
  (`#intake-strings`, `#generator-strings`), never `{{t}}` inside a JS string
  literal: Handlebars escapes an apostrophe to `&#x27;`, and French has one in
  nearly every phrase. `generator.hbs` rebuilds its style select from JS, so its
  labels must come from the island or the select reverts to English.

- **Reports follow the reader's language too.** `req.locale` rides the narrate
  request to `describe_diagram.py --locale`, which appends `LANGUAGE_RULE` to the
  system prompt; component and product names stay untranslated, because they are
  names. The API validates the tag against the languages the narrator knows
  rather than forwarding it, so an unknown one falls back to English instead of
  leaving the model to choose. A French UI wrapped around English prose is a
  half-translated product.
- **`api/requirements.txt` is the only Python list.** The Dockerfile used to carry
  a second, hand-copied one in a `RUN pip3 install` line, and the two drifted in
  both directions: the file still pinned `anthropic` (dropped with the move to
  Azure AI Foundry) and never had `openai` or `azure-identity`, which the image
  did. So adding `pypdf` to the file shipped nothing and PDF upload failed in
  production with "pypdf is not installed". The image now installs `-r
  requirements.txt` and imports each package at build time, so a missing one
  fails the build rather than a user's upload.
- **The document planner asks whether things ACT ON each other**, not whether the
  file is a system design document. The old test refused a page about Pong with a
  lecture about architecture and data flows. Loosening it carelessly went the
  other way and drew a CV, so `api/test/plan-acceptance.sh` pins both directions:
  a design doc, Pong and a recipe draw; a CV and an invoice refuse. It makes real
  model calls, so it bills the subscription.
- **A render that fails is shown its own error before anything is thrown away.**
  The static checks in `generate_diagram.py` catch code that will not parse,
  imports that do not resolve and nodes built outside the `with Diagram(...)`
  block — but not a call that is wrong only at run time, and those are what
  actually reached users: `SystemBoundary() takes 1 positional argument but 2
  were given`, `name 'diagram' is not defined`, `Global diagrams context not set
  up`. The old fallback regenerated from the prompt in the generic style without
  telling the model anything, so a model inclined to make that mistake made it
  again and the diagram failed outright. `repair_diagram_code()` hands back the
  code and the traceback; all three of those repair in one round-trip. The
  regenerate-as-generic path is still there as the last resort.
- **Translation is tested, not eyeballed**: `webapp-frontend/test/i18n-coverage.js`
  loads 15 pages with `?lang=fr` and fails on any English left. It checks twice —
  a rendered string equal to an `en.json` value whose French differs, and a
  curated stopword list — and skips `[data-user-content]`, which marks text the
  *user* wrote (a diagram title, a project name) and must never be translated.
  Mark new user-written text with it or the test will flag the user's own words.
- **A page's `<title>` is a translated string too.** Eleven of them were English
  literals in the routes, which the browser tab and the history show even when the
  page itself is French.
- **Stored values translate by id, not by text**: the plan name (`{{tier user.tier}}`)
  and the report types (`reportTypes.<id>` in `locales/*.json`, applied in
  `routes/reports.js`). An unknown id keeps the stored English rather than
  vanishing from the menu. The report types' names come from the API, which owns
  the list; localising them there would mean teaching the renderer about the
  reader's language for text it only passes through.
- **Wiring the same key into two places is the i18n bug to watch for.** A sentence
  split around `<code>diagrams</code>` got one key for both halves and read
  "…every node. diagrams …every node."; pricing's `<h1>` took the lede's key and
  the two lines rendered identically. `grep -oE "\{\{t '[a-z]+\.[a-zA-Z0-9_]+'" view | sort | uniq -d`
  finds them — some duplicates are legitimate (a button on three cards, the nav in
  both menus), so read each one.
- **The document planner's limit is a RATE limit, not a context window.**
  `MAX_PLAN_CHARS` in `api/routes/assist.js` (default 32,000) exists because the
  Foundry deployment is `GlobalStandard` **capacity 10 = 10,000 tokens a
  minute**, and one request carries the document *plus* the completion budget.
  Measured on the live deployment: 36,000 characters planned in 7s, 42,000 came
  back 429. A 63-page upload used to fail as a **timeout**, not a rate limit —
  the SDK retried with backoff for ~123s and the caller's 120s timeout fired
  first. Two things follow: the length is checked after extraction (under a
  second) and refused with a message naming the size and the limit, and the
  client takes `max_retries=1` so a 429 surfaces inside the caller's patience.
  Raising the deployment's capacity is what lifts the limit; `MAX_PLAN_CHARS`
  and `AZURE_OPENAI_PLAN_DOC_CHARS` are env vars so they can rise with it.
- **Deleting asks for the name to be typed** — `public/js/confirm-delete.js` and
  `views/partials/confirm-delete.hbs`, included from the layout for signed-in
  pages, after `bootstrap.bundle.min.js` because it is a bootstrap Modal (and
  built lazily so a load-order change cannot resurrect "bootstrap is not
  defined"). Any button opens it with `data-delete-url` + `data-delete-name`;
  `data-delete-after` navigates, `data-delete-row` takes the row out in place.
  Matching is trimmed and case-folded: the point is knowing *which* item it is,
  not transcription, and refusing a stray capital only teaches copy-paste.
- **A control on a `.stretched-link` card needs `z-index: 2`, not just
  `position: relative`.** The stretched link is z-index 1 and an auto z-index
  does not beat it, so the click lands on the link. That is what `.cd-above` is.
- **A DELETE route must answer JSON.** `reports.js`'s redirected, because its
  only caller had been a form POST with a method override. `fetch` follows the
  redirect, gets the list page back as 200 HTML, and the delete looks like it
  worked while the row stays on screen until the next reload.
- **The business-hours gate is OFF by default** (`GENERATION_WINDOW_ENABLED`,
  December 2026). It accepted a diagram during the day, answered `deferred`, and
  left it queued for hours — and the cost it deferred is per-token, paid
  whenever the work runs, so it postponed the bill rather than avoiding it. The
  whole mechanism is still there and still deployed; set the flag to `true` with
  `GENERATION_BUSINESS_START`/`END` to pause again. See
  [`api/docs/GENERATION-WINDOW.md`](./api/docs/GENERATION-WINDOW.md).
- **A non-zero exit threw away the script's own explanation.** `execFile` rejects
  before its output is read, and the rejection's message is "Command failed:"
  plus the whole command line — which is what users saw instead of the sentence
  `assist.py` had already written to stdout for them. The runner now parses the
  rejection's `stdout` first. Without that, `friendly()` in `assist.py` is dead
  code for every failure that exits non-zero, which is all of them.
- **The three document limits are pinned to each other** by
  `api/test/plan-limits.sh` (no model calls). `MAX_PLAN_CHARS` refuses,
  `DOC_BUDGET` is what the prompt carries, `MAX_KEPT_CHARS` is what a refine
  re-reads; if either of the last two drops below the first, a document is
  accepted and then quietly cut.
- **Where the drawing is written is ours, not the model's.** The output path
  used to be injected into the generated source with a regex needing a
  non-empty quoted title. The model also writes `with Diagram("")` and
  `with Diagram(graph_attr=...)` — 42 and 21 of those in the production logs —
  so no filename was injected, graphviz wrote the drawing under its own default
  name, and the run died at the very end with **"Image not created"** having
  actually rendered it. It is set in `ThemedDiagram.__init__` now, which every
  generated `Diagram(...)` goes through whatever its arguments look like;
  `api/test/output-path.py` pins the five shapes.
- **`deferred` is not `failed`.** `my-diagrams.hbs` and `dashboard.hbs` badged
  every status that was not `completed` or `generating` as **Failed**, so five
  diagrams the business-hours gate had merely queued were reported as failures —
  with `error: null` and a statusMessage explaining the pause. A status badge
  needs a branch per status it can actually hold, not an `{{else}}`.
- **A French string that looks English is still French.** The i18n coverage
  test's stopword list flagged "En file d'attente" — the correct translation of
  "Queued" — because `file` is an English word, and also an ordinary French
  noun. The test now accepts any string the French catalogue defines before the
  word heuristic gets a say, so a false positive is never a reason to reword
  the French.
- **A list page has to reconcile, or it lies.** Generation is async and a webapp
  record only catches up when something asks the API. That was the generator's
  own poll and the project page — so `my-diagrams` and the dashboard, the two
  pages people actually judge a diagram by, showed whatever status the record
  held when its generator tab was closed, for ever. Five diagrams read
  "deferred" there hours after their renders had finished. Both call
  `reconcileAll` now.
- **A diagram that failed can be retried in place** — `POST /diagrams/:id/retry`
  with `public/js/retry-diagram.js`. It re-enqueues the SAME record, so a
  retried diagram stays one diagram and a report pointing at it keeps pointing
  at it; the alternative was retyping the prompt as a new diagram and losing the
  title, the project and its place in the list. The button is disabled in
  flight, because a second click bills for a second render. **Who gets the
  button is decided in the route** (`canRetry`), not by status alone: a failed
  render always, and one still waiting only after 15 minutes — far longer than
  a render takes. Offering it during a normal render invites a duplicate on the
  bill; never offering it strands the records a restart leaves behind, because
  the API's queue is in memory and a status lookup for a forgotten request id
  404s, which reconcile correctly leaves alone. Such a card is badged
  **Stalled**, not "Generating…", so the badge and the button agree.
