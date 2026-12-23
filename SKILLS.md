# SKILLS.md

Capability catalog for the **AI Diagram Generator** — what it can produce, and the levers
(styles, templates, quality, formats) that control output. This is a reference for humans and
agents deciding *how to ask* for a diagram. For architecture and setup see
[`AGENTS.md`](./AGENTS.md) / [`CLAUDE.md`](./CLAUDE.md).

## Core skill

Turn a natural-language description of a system into a professional architecture diagram, using
Anthropic Claude to author the diagram code and Python (`diagrams` + Graphviz) or a native
Draw.io generator to render it.

```bash
node cli/ai-diagram.js generate "<prompt>" --style <style> --quality <level> [--open]
node cli/ai-diagram.js generate --template <template> --style <style>
```

Via API:
```bash
curl -X POST http://localhost:3000/api/diagram/generate \
  -H "Authorization: Bearer <JWT>" -H "Content-Type: application/json" \
  -d '{"prompt":"3-tier web app","diagramType":"python","style":"azure","quality":"standard"}'
```

## Output formats

| Format | `--style` | Editable | Exports | Requirements | Best for |
|---|---|---|---|---|---|
| **PNG** | any cloud/EA style | No | PNG | Python + Graphviz | Docs, slides, official icons |
| **Draw.io XML** | `drawio` | Yes | PNG, SVG, PDF, XML | none | Client deliverables, hand-editing |

Every template works with **both** formats.

## Icon styles (18+)

- **Cloud providers:** `azure`, `aws`, `gcp`, `alibaba`, `ibm`, `oracle` (OCI),
  `digitalocean`, `openstack`, `outscale`
- **Container / DevOps:** `k8s` (Kubernetes), `generic` / OSS
- **Enterprise architecture:** `c4`, `uml` / `uml2`, `archimate`, `togaf`, `zachman`
- **Specialized:** `elastic`, `firebase`
- **Editable:** `drawio`

List the live set: `node cli/ai-diagram.js list-styles`

## Quality levels

| Level | Components | Use for |
|---|---|---|
| `simple` | 5–8 | Quick sketches, smoke tests (cheapest) |
| `standard` | 8–15 | Most documentation |
| `enterprise` | 15+ | Detailed reference architectures |

## Built-in templates (40+)

Skip prompt-writing with a named template (`--template <name>`):

- **Microsoft 365 / Azure:** `m365-cmk`, `power-platform-cmk`, `power-platform-dependencies`,
  `azure-landing-zone`, `zero-trust`
- **AWS:** `aws-serverless`, `aws-eks`
- **GCP:** `gcp-data-platform`
- **Kubernetes:** `k8s-microservices`, `k8s-production`
- **Open source:** `oss-observability`, `oss-cicd`, `oss-secrets`
- **Enterprise architecture:** `c4-context`, `c4-container`, `uml-class`, `uml-sequence`,
  `archimate-layered`, `togaf-layers`

Full list: `node cli/ai-diagram.js list-templates` · examples in [`docs/examples.md`](./docs/examples.md).

## Delivery skills (beyond generation)

- **Publishing** *(CLI)* — push generated diagrams to GitHub, Azure DevOps, or local output
  (`simple-git`). See the CLI README's publishing section.
- **Accounts & tiers** *(webapp + API)* — user registration/login (Passport), per-tier rate
  limits (`free` / `standard` / `pro` / `enterprise`), usage tracking and cost estimation.
- **Queued processing** *(API)* — priority queue with WebSocket progress updates for concurrent
  requests (`api/services/queueManager.js`).
- **Auth modes** *(API)* — external clients use JWT; the webapp uses a service-account key.

## Interfaces at a glance

| Skill | CLI | API | Webapp |
|---|:--:|:--:|:--:|
| Generate PNG (Python) | ✅ | ✅ | ✅ |
| Generate Draw.io XML | ✅ | ✅ | ✅ |
| Templates & styles | ✅ | ✅ | ✅ |
| Auth / accounts | — | ✅ | ✅ |
| Queue + WebSocket progress | — | ✅ | ✅ (via API) |
| Rate limiting / usage tracking | — | ✅ | ✅ |
| Publish to Git/ADO | ✅ | — | — |

## Prompting tips

- Name the concrete services you want ("Azure AKS + SQL DB + Key Vault"), not just "a cluster".
- Pick the `--style` that matches your icon set; use `drawio` when the recipient must edit it.
- Start at `--quality simple` while iterating to keep Anthropic API cost down, then scale up.
- Prefer a `--template` when one fits — it encodes a vetted layout you can refine by prompt.
