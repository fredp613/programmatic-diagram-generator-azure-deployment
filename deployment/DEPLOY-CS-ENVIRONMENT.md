# Deploy to a Cloudstrucc (CS) Azure environment — runbook

Stands up the diagram generator (API + webapp) in a **fresh, enabled** Azure subscription in your
Cloudstrucc tenant, and deploys the current code (including the generation-window + progress-UI
work). Use this to move off the disabled Pay-As-You-Go subscription.

Hosting model (same as the existing setup): **Azure Web App for Containers** (App Service) ×2,
one **Azure Container Registry**, one **Cosmos DB (MongoDB API)**.

> All commands are copy-paste `bash`. Edit the **Variables** block first. Nothing here writes to
> the Elections-Canada tenant — this is only the CS/Cloudstrucc diagram-generator stack.

---

## 0. Prerequisites

- Docker Desktop running (`open -a Docker`, wait for it).
- Azure CLI (`az version`), signed in to the **CS tenant** with rights to create resources.
- Run from the repo root: `cd /Users/frederickpearson/repos/programmatic-diagram-generator`

## 1. Variables — edit these

```bash
# --- Identity / target ---
export CS_TENANT_ID="<your-cloudstrucc-tenant-guid>"
export SUB_ID="<your-ENABLED-subscription-guid>"
export LOCATION="canadacentral"

# --- Resource names (must be globally unique where noted) ---
export RG="cs-diagram-rg"
export ACR_NAME="csdiagramacr$RANDOM"          # 5-50 lowercase alnum, globally unique
export PLAN="cs-diagram-plan"
export API_APP="cs-diagram-api-$RANDOM"         # globally unique (…azurewebsites.net)
export WEB_APP="cs-diagram-web-$RANDOM"         # globally unique
export COSMOS="cs-diagram-mongo-$RANDOM"        # globally unique, lowercase

# --- Secrets (generate fresh; keep out of git) ---
export ANTHROPIC_API_KEY="sk-ant-…"             # your Anthropic key
export CLAUDE_MODEL="claude-sonnet-4-5-20250929"
export JWT_SECRET="$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64"))')"
export SERVICE_ACCOUNT_KEY="$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64"))')"
export ADMIN_KEY="$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64"))')"
export SESSION_SECRET="$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64"))')"

echo "ACR=$ACR_NAME  API=$API_APP  WEB=$WEB_APP  COSMOS=$COSMOS"
```

## 2. Sign in and select the CS subscription

```bash
az login --tenant "$CS_TENANT_ID"
```
```bash
az account set --subscription "$SUB_ID" && az account show --query "{name:name,state:state}" -o table
```
State must be **Enabled**.

## 3. Register providers (once per subscription)

```bash
az provider register --namespace Microsoft.ContainerRegistry && az provider register --namespace Microsoft.Web && az provider register --namespace Microsoft.DocumentDB
```

## 4. Resource group

```bash
az group create --name "$RG" --location "$LOCATION"
```

## 5. Container registry (admin enabled so App Service can pull)

```bash
az acr create --resource-group "$RG" --name "$ACR_NAME" --sku Basic --admin-enabled true
```

## 6. Cosmos DB (MongoDB API) + connection string

```bash
az cosmosdb create --resource-group "$RG" --name "$COSMOS" --kind MongoDB --server-version 4.2 --default-consistency-level Session
```
```bash
export MONGO_CONN="$(az cosmosdb keys list --resource-group "$RG" --name "$COSMOS" --type connection-strings --query "connectionStrings[0].connectionString" -o tsv)"
echo "${MONGO_CONN:0:30}…  (captured)"
```
The API and webapp use **separate databases** on the same account:
`…/diagram-generator` (API) and `…/diagram-generator-web` (webapp).

## 7. App Service plan (Linux)

```bash
az appservice plan create --resource-group "$RG" --name "$PLAN" --is-linux --sku B1
```

## 8. Build and push both images to the new ACR

```bash
az acr login --name "$ACR_NAME"
```
```bash
docker buildx build --platform linux/amd64 --no-cache -t "$ACR_NAME.azurecr.io/api:latest" --push ./api
```
```bash
docker buildx build --platform linux/amd64 --no-cache -t "$ACR_NAME.azurecr.io/webapp:latest" --push ./webapp-frontend
```

## 9. Create the two Web Apps from those images

```bash
export ACR_USER="$(az acr credential show --name "$ACR_NAME" --query username -o tsv)"
export ACR_PASS="$(az acr credential show --name "$ACR_NAME" --query 'passwords[0].value' -o tsv)"
```
```bash
az webapp create --resource-group "$RG" --plan "$PLAN" --name "$API_APP" --deployment-container-image-name "$ACR_NAME.azurecr.io/api:latest"
```
```bash
az webapp create --resource-group "$RG" --plan "$PLAN" --name "$WEB_APP" --deployment-container-image-name "$ACR_NAME.azurecr.io/webapp:latest"
```

## 10. API app settings (incl. the new generation-window vars)

```bash
az webapp config appsettings set --resource-group "$RG" --name "$API_APP" --settings \
  WEBSITES_PORT=3000 \
  NODE_ENV=production \
  ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" \
  CLAUDE_MODEL="$CLAUDE_MODEL" \
  JWT_SECRET="$JWT_SECRET" \
  SERVICE_ACCOUNT_KEY="$SERVICE_ACCOUNT_KEY" \
  ADMIN_KEY="$ADMIN_KEY" \
  MONGODB_URI="${MONGO_CONN%/}/diagram-generator" \
  GENERATION_WINDOW_ENABLED=true \
  GENERATION_BUSINESS_START=07:00 \
  GENERATION_BUSINESS_END=19:00 \
  GENERATION_TZ=America/Toronto \
  GENERATION_MAX_OVERRIDE_MIN=720 \
  DOCKER_REGISTRY_SERVER_URL="https://$ACR_NAME.azurecr.io" \
  DOCKER_REGISTRY_SERVER_USERNAME="$ACR_USER" \
  DOCKER_REGISTRY_SERVER_PASSWORD="$ACR_PASS"
```

## 11. Webapp app settings (points at the API, shares the service key)

```bash
az webapp config appsettings set --resource-group "$RG" --name "$WEB_APP" --settings \
  WEBSITES_PORT=3001 \
  PORT=3001 \
  NODE_ENV=production \
  API_URL="https://$API_APP.azurewebsites.net" \
  SERVICE_ACCOUNT_KEY="$SERVICE_ACCOUNT_KEY" \
  API_JWT_SECRET="$JWT_SECRET" \
  SESSION_SECRET="$SESSION_SECRET" \
  MONGODB_URI="${MONGO_CONN%/}/diagram-generator-web" \
  DOCKER_REGISTRY_SERVER_URL="https://$ACR_NAME.azurecr.io" \
  DOCKER_REGISTRY_SERVER_USERNAME="$ACR_USER" \
  DOCKER_REGISTRY_SERVER_PASSWORD="$ACR_PASS"
```

> `SERVICE_ACCOUNT_KEY` **must be identical** on both apps — that's how the webapp authenticates
> to the API. `ADMIN_KEY` lives only on the API.

## 12. Restart both apps to pull the images

```bash
az webapp restart --resource-group "$RG" --name "$API_APP" && az webapp restart --resource-group "$RG" --name "$WEB_APP"
```

## 13. Verify (allow 2–5 min for containers to start)

```bash
curl -s "https://$API_APP.azurewebsites.net/health" | head -c 400; echo
```
```bash
curl -s -H "x-admin-key: $ADMIN_KEY" "https://$API_APP.azurewebsites.net/api/admin/generation/status"; echo
```
```bash
curl -I "https://$WEB_APP.azurewebsites.net"
```

## 14. (Optional) custom domain + SSL

Follow the existing [`deployment/DEPLOYMENT.md`](./DEPLOYMENT.md) "Custom Domain Setup" section —
same `az webapp config hostname add` / `az webapp config ssl bind` steps, substituting `$WEB_APP`,
`$API_APP`, and `$RG`.

---

## If you keep the SAME names as today (just a different, enabled subscription)

You don't need most of the above — the hardcoded names in the scripts already match. Just:

```bash
az login --tenant "$CS_TENANT_ID" && az account set --subscription "$SUB_ID"
```
```bash
cd api && ./deploy-api.sh && cd ../webapp-frontend && ./deploy-webapp.sh
```
The hardened scripts will preflight (Docker + subscription **Enabled**) and push. Then set the new
`GENERATION_*` + `ADMIN_KEY` app settings on the API app (step 10) — App Service reads env from
Azure, not your local `.env`.

## Notes

- **Secrets:** generated fresh above; never commit them. Store the four secrets somewhere safe
  (Key Vault ideally). The webapp↔API pair only works if `SERVICE_ACCOUNT_KEY` matches.
- **Cost:** `B1` plan + Basic ACR + Cosmos serverless-ish is a low-cost footprint; scale the plan
  up (`az appservice plan update --sku P1v3`) if generation load grows.
- **Python runtime:** the API image already installs Python + Graphviz (see `api/Dockerfile`); no
  extra host setup needed.
```
