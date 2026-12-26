#!/usr/bin/env bash
###############################################################################
# AI Diagram Generator — idempotent Azure upsert deploy (VanguardCS)
#
#   ./deployment/deploy-vanguardcs.sh [init|update|settings|status|urls|logs]
#
# Stands up / refreshes the whole stack in ITS OWN resource group:
#   RG  ├─ ACR (Basic, admin-enabled)       images: api:latest, webapp:latest
#       ├─ App Service plan (Linux, B1)
#       ├─ Web App for Containers  -> API      (port 3000)
#       └─ Web App for Containers  -> webapp   (port 3001)
#
# There is NO database resource: both apps use SQLite inside their own container.
#
#   THE DATA IS PERSISTENT, on /home. App Service container filesystems are wiped
#   on every restart, redeploy and scale event, so the database must not live in
#   the container: WEBSITES_ENABLE_APP_SERVICE_STORAGE mounts the app's /home
#   share and SQLITE_PATH points into it. Accounts, diagram history, usage
#   counters and sessions then survive a release.
#
#   Two things follow from /home being an Azure Files (SMB) mount:
#     - SQLite runs in rollback-journal mode there, not WAL, which needs a
#       shared-memory mapping SMB does not have (db/sqlite.js detects this).
#     - THE PLAN MUST STAY AT ONE INSTANCE. A SQLite file cannot be shared by
#       several instances over SMB; scaling out would corrupt it. Scaling up
#       (a bigger instance) is fine.
#
# Every step is an UPSERT: safe to re-run. Generated secrets are persisted to
# deployment/.deploy-state/<RG>.env so re-runs do NOT rotate the shared
# SERVICE_ACCOUNT_KEY (which would break the webapp -> API pair).
#
# Images are built with `az acr build` (server-side in Azure) so no local
# Docker daemon is required.
###############################################################################
set -euo pipefail

#------------------------------------------------------------------------------
# CONFIGURATION — override any of these via environment variables
#------------------------------------------------------------------------------
SUBSCRIPTION="${SUBSCRIPTION:-}"                 # name or GUID; blank = current
LOCATION="${LOCATION:-canadacentral}"
RG="${RG:-rg-diagram-generator}"
PLAN="${PLAN:-plan-diagram-generator}"
PLAN_SKU="${PLAN_SKU:-B1}"
ACR_NAME="${ACR_NAME:-vanguardcsdiagramacr}"     # 5-50 lowercase alnum, GLOBALLY unique
API_APP="${API_APP:-vanguardcs-diagram-api}"     # globally unique
WEB_APP="${WEB_APP:-vanguardcs-diagram-web}"     # globally unique
# Azure AI Foundry (Azure OpenAI). The model backend. No API key is used anywhere:
# the API app's system-assigned managed identity is granted "Cognitive Services
# OpenAI User" on this account.
FOUNDRY_NAME="${FOUNDRY_NAME:-vanguardcs-diagram-foundry}"
# canadaeast, not canadacentral: the cheap gpt-5 nano/mini models are offered there.
FOUNDRY_LOCATION="${FOUNDRY_LOCATION:-canadaeast}"
FOUNDRY_DEPLOYMENT="${FOUNDRY_DEPLOYMENT:-gpt-5-nano}"
FOUNDRY_MODEL="${FOUNDRY_MODEL:-gpt-5-nano}"
FOUNDRY_MODEL_VERSION="${FOUNDRY_MODEL_VERSION:-2025-08-07}"
# GlobalStandard is the cheapest tier: pay-per-token, no hourly or provisioned
# commitment. It can route requests to capacity outside Canada.
FOUNDRY_SKU="${FOUNDRY_SKU:-GlobalStandard}"
FOUNDRY_CAPACITY="${FOUNDRY_CAPACITY:-10}"
AZURE_OPENAI_API_VERSION="${AZURE_OPENAI_API_VERSION:-2024-12-01-preview}"
# gpt-5-nano is a reasoning model and bills hidden reasoning tokens. "minimal"
# measured 0 reasoning tokens vs 1088 for "low" on the same prompt.
AZURE_OPENAI_REASONING_EFFORT="${AZURE_OPENAI_REASONING_EFFORT:-low}"

# Generation-window settings (see api/docs/GENERATION-WINDOW.md)
#
# OFF by default. The gate paused all rendering 07:00-19:00 Toronto and drained
# the queue overnight, to spare a small plan the cost and the CPU. What it
# actually did to someone using the site in the afternoon was accept their
# diagram, answer "deferred", and leave it sitting in a queue for hours. The
# machinery is all still here: set this to true, with START and END, to pause
# again over whatever hours suit.
GENERATION_WINDOW_ENABLED="${GENERATION_WINDOW_ENABLED:-false}"
GENERATION_BUSINESS_START="${GENERATION_BUSINESS_START:-07:00}"
GENERATION_BUSINESS_END="${GENERATION_BUSINESS_END:-19:00}"
GENERATION_TZ="${GENERATION_TZ:-America/Toronto}"
GENERATION_MAX_OVERRIDE_MIN="${GENERATION_MAX_OVERRIDE_MIN:-720}"

#------------------------------------------------------------------------------
# DO NOT EDIT BELOW
#------------------------------------------------------------------------------
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STATE_DIR="$REPO_ROOT/deployment/.deploy-state"
STATE_FILE="$STATE_DIR/$RG.env"

RED=$'\033[0;31m'; GREEN=$'\033[0;32m'; YELLOW=$'\033[1;33m'; BLUE=$'\033[0;34m'; NC=$'\033[0m'
info()    { echo -e "${BLUE}ℹ${NC}  $1"; }
success() { echo -e "${GREEN}✓${NC}  $1"; }
warning() { echo -e "${YELLOW}⚠${NC}  $1"; }
error()   { echo -e "${RED}✗${NC}  $1" >&2; exit 1; }
step()    { echo; echo -e "${BLUE}──${NC} $1 ${BLUE}──────────────────────────────${NC}"; }

rand_secret() { openssl rand -base64 32 | tr -d '\n'; }

#------------------------------------------------------------------------------
# State: persist generated secrets so re-runs are stable
#------------------------------------------------------------------------------
load_state() {
  mkdir -p "$STATE_DIR"
  # shellcheck disable=SC1090
  [ -f "$STATE_FILE" ] && source "$STATE_FILE"
  JWT_SECRET="${JWT_SECRET:-$(rand_secret)}"
  SERVICE_ACCOUNT_KEY="${SERVICE_ACCOUNT_KEY:-$(rand_secret)}"
  ADMIN_KEY="${ADMIN_KEY:-$(rand_secret)}"
  SESSION_SECRET="${SESSION_SECRET:-$(rand_secret)}"
}

save_state() {
  mkdir -p "$STATE_DIR"
  umask 077
  cat > "$STATE_FILE" <<EOF
# Generated by deploy-vanguardcs.sh — git-ignored, keep it secret.
# RG=$RG  generated=$(date -u +%Y-%m-%dT%H:%M:%SZ)
JWT_SECRET='$JWT_SECRET'
SERVICE_ACCOUNT_KEY='$SERVICE_ACCOUNT_KEY'
ADMIN_KEY='$ADMIN_KEY'
SESSION_SECRET='$SESSION_SECRET'
EOF
  chmod 600 "$STATE_FILE"
  success "Secrets persisted to deployment/.deploy-state/$RG.env (chmod 600, git-ignored)"
}

#------------------------------------------------------------------------------
# Upsert the Azure AI Foundry account and the model deployment, then give the
# API app's managed identity access to it. No API key is created or stored.
#------------------------------------------------------------------------------
upsert_foundry() {
  step "Azure AI Foundry ($FOUNDRY_LOCATION)"

  if az cognitiveservices account show -n "$FOUNDRY_NAME" -g "$RG" --output none 2>/dev/null; then
    success "Foundry account '$FOUNDRY_NAME' already exists"
  else
    info "Creating AIServices account '$FOUNDRY_NAME' (S0, pay-as-you-go)..."
    # --custom-domain is required for Entra ID (token) auth to work at all.
    az cognitiveservices account create -n "$FOUNDRY_NAME" -g "$RG" -l "$FOUNDRY_LOCATION" \
      --kind AIServices --sku S0 --custom-domain "$FOUNDRY_NAME" --yes --output none \
      || error "Could not create Foundry account '$FOUNDRY_NAME' (name may be taken globally)."
    success "Created '$FOUNDRY_NAME'"
  fi

  FOUNDRY_ENDPOINT="$(az cognitiveservices account show -n "$FOUNDRY_NAME" -g "$RG" \
    --query properties.endpoint -o tsv)"
  FOUNDRY_ID="$(az cognitiveservices account show -n "$FOUNDRY_NAME" -g "$RG" --query id -o tsv)"
  info "Endpoint: $FOUNDRY_ENDPOINT"

  if az cognitiveservices account deployment show -n "$FOUNDRY_NAME" -g "$RG" \
       --deployment-name "$FOUNDRY_DEPLOYMENT" --output none 2>/dev/null; then
    success "Model deployment '$FOUNDRY_DEPLOYMENT' already exists"
  else
    info "Deploying $FOUNDRY_MODEL ($FOUNDRY_SKU, capacity $FOUNDRY_CAPACITY)..."
    az cognitiveservices account deployment create -n "$FOUNDRY_NAME" -g "$RG" \
      --deployment-name "$FOUNDRY_DEPLOYMENT" \
      --model-name "$FOUNDRY_MODEL" --model-version "$FOUNDRY_MODEL_VERSION" --model-format OpenAI \
      --sku-name "$FOUNDRY_SKU" --sku-capacity "$FOUNDRY_CAPACITY" --output none \
      || error "Could not deploy '$FOUNDRY_MODEL'. Check regional availability and quota."
    success "Deployed '$FOUNDRY_DEPLOYMENT'"
  fi
}

grant_foundry_access() {
  step "Managed identity access to Foundry"
  local principal
  principal="$(az webapp identity assign -g "$RG" -n "$API_APP" --query principalId -o tsv)" \
    || error "Could not enable managed identity on '$API_APP'"
  info "API app principal: $principal"

  # Idempotent: a repeat assignment returns a conflict, which is not an error here.
  if az role assignment create --assignee-object-id "$principal" --assignee-principal-type ServicePrincipal \
       --role "Cognitive Services OpenAI User" --scope "$FOUNDRY_ID" --output none 2>/dev/null; then
    success "Granted 'Cognitive Services OpenAI User' on $FOUNDRY_NAME"
  else
    success "Role already assigned (or insufficient rights to re-assign) — continuing"
  fi
  warning "RBAC can take a minute or two to propagate before the first call succeeds."
}

#------------------------------------------------------------------------------
# Preflight
#------------------------------------------------------------------------------
preflight() {
  step "Preflight"
  command -v az >/dev/null 2>&1 || error "Azure CLI not found. Install: https://aka.ms/azure-cli"
  success "Azure CLI $(az version --query '"azure-cli"' -o tsv 2>/dev/null || echo '?')"

  az account show >/dev/null 2>&1 || error "Not logged in. Run: az login --use-device-code"

  if [ -n "$SUBSCRIPTION" ]; then
    az account set --subscription "$SUBSCRIPTION" || error "Cannot select subscription '$SUBSCRIPTION'"
  fi

  local name state
  name="$(az account show --query name -o tsv)"
  state="$(az account show --query state -o tsv)"
  [ "$state" = "Enabled" ] || error "Subscription '$name' is '$state' (must be Enabled — a disabled sub is read-only)."
  success "Subscription: $name ($state)"

  [ -f "$REPO_ROOT/api/Dockerfile" ] || error "api/Dockerfile missing"
  ls "$REPO_ROOT/webapp-frontend/"[Dd]ockerfile >/dev/null 2>&1 || error "webapp-frontend Dockerfile missing"
  success "Dockerfiles present"
}

register_providers() {
  step "Resource providers"
  local ns
  for ns in Microsoft.ContainerRegistry Microsoft.CognitiveServices Microsoft.Web; do
    if [ "$(az provider show --namespace "$ns" --query registrationState -o tsv 2>/dev/null)" = "Registered" ]; then
      success "$ns already registered"
    else
      info "Registering $ns ..."
      az provider register --namespace "$ns" --wait
      success "$ns registered"
    fi
  done
}

#------------------------------------------------------------------------------
# Upsert: resource group
#------------------------------------------------------------------------------
upsert_rg() {
  step "Resource group: $RG"
  if [ "$(az group exists --name "$RG")" = "true" ]; then
    success "Resource group '$RG' already exists ($(az group show -n "$RG" --query location -o tsv))"
  else
    az group create --name "$RG" --location "$LOCATION" --output none
    success "Created resource group '$RG' in $LOCATION"
  fi
}

#------------------------------------------------------------------------------
# Upsert: container registry
#------------------------------------------------------------------------------
upsert_acr() {
  step "Container registry: $ACR_NAME"
  if az acr show --name "$ACR_NAME" --resource-group "$RG" --output none 2>/dev/null; then
    success "ACR '$ACR_NAME' already exists"
    az acr update --name "$ACR_NAME" --admin-enabled true --output none
  else
    if [ "$(az acr check-name --name "$ACR_NAME" --query nameAvailable -o tsv)" != "true" ]; then
      error "ACR name '$ACR_NAME' is taken globally. Re-run with: ACR_NAME=<other> $0 $CMD"
    fi
    az acr create --resource-group "$RG" --name "$ACR_NAME" --sku Basic --admin-enabled true --output none
    success "Created ACR '$ACR_NAME'"
  fi
  ACR_LOGIN_SERVER="$(az acr show --name "$ACR_NAME" --query loginServer -o tsv)"
  ACR_USER="$(az acr credential show --name "$ACR_NAME" --query username -o tsv)"
  ACR_PASS="$(az acr credential show --name "$ACR_NAME" --query 'passwords[0].value' -o tsv)"
  success "Login server: $ACR_LOGIN_SERVER"
}

#------------------------------------------------------------------------------
# Upsert: App Service plan
#------------------------------------------------------------------------------
upsert_plan() {
  step "App Service plan: $PLAN ($PLAN_SKU, Linux)"
  if az appservice plan show --name "$PLAN" --resource-group "$RG" --output none 2>/dev/null; then
    success "Plan '$PLAN' already exists ($(az appservice plan show -n "$PLAN" -g "$RG" --query sku.name -o tsv))"
  else
    az appservice plan create --resource-group "$RG" --name "$PLAN" --is-linux --sku "$PLAN_SKU" --output none
    success "Created plan '$PLAN'"
  fi
}

#------------------------------------------------------------------------------
# Build images server-side in ACR (no local Docker needed)
#------------------------------------------------------------------------------
build_images() {
  step "Building images in ACR (server-side)"
  info "Building api:latest from ./api ..."
  az acr build --registry "$ACR_NAME" --image "api:latest" --platform linux/amd64 --file api/Dockerfile ./api
  success "Pushed $ACR_LOGIN_SERVER/api:latest"

  local webdockerfile
  webdockerfile="$(ls webapp-frontend/[Dd]ockerfile | head -1)"
  info "Building webapp:latest from ./webapp-frontend ($webdockerfile) ..."
  az acr build --registry "$ACR_NAME" --image "webapp:latest" --platform linux/amd64 --file "$webdockerfile" ./webapp-frontend
  success "Pushed $ACR_LOGIN_SERVER/webapp:latest"

  az acr repository show-tags --name "$ACR_NAME" --repository api --output table || true
  az acr repository show-tags --name "$ACR_NAME" --repository webapp --output table || true
}

#------------------------------------------------------------------------------
# Pin each Web App to the image DIGEST that was just pushed.
#
# App Service does NOT reliably re-pull a floating tag such as :latest on
# `az webapp restart` — it can keep serving the image it already has cached, so a
# rebuild appears to deploy while the old code keeps running. Setting the image to
# repo@sha256:... changes the configured value every build, which forces a pull.
#------------------------------------------------------------------------------
pin_digest() {
  local app="$1" repo="$2" digest
  digest="$(az acr repository show --name "$ACR_NAME" --image "$repo:latest" --query digest -o tsv 2>/dev/null)"
  if [ -z "$digest" ]; then
    info "Could not resolve digest for $repo:latest — leaving the tag in place"
    return 0
  fi
  az webapp config container set --name "$app" --resource-group "$RG" \
    --container-image-name "$ACR_LOGIN_SERVER/$repo@$digest" \
    --container-registry-url "https://$ACR_LOGIN_SERVER" \
    --container-registry-user "$ACR_USER" \
    --container-registry-password "$ACR_PASS" \
    --output none
  success "$app pinned to $repo@${digest:0:19}..."
}

pin_digests() {
  step "Pinning apps to the images just built"
  pin_digest "$API_APP" "api"
  pin_digest "$WEB_APP" "webapp"
}

#------------------------------------------------------------------------------
# Upsert: the two Web Apps for Containers
#------------------------------------------------------------------------------
upsert_webapp() {
  local app="$1" image="$2"
  if az webapp show --name "$app" --resource-group "$RG" --output none 2>/dev/null; then
    success "Web App '$app' already exists — updating image"
    az webapp config container set --name "$app" --resource-group "$RG" \
      --container-image-name "$ACR_LOGIN_SERVER/$image" \
      --container-registry-url "https://$ACR_LOGIN_SERVER" \
      --container-registry-user "$ACR_USER" \
      --container-registry-password "$ACR_PASS" \
      --output none
  else
    if [ "$(az webapp list-runtimes --os linux >/dev/null 2>&1; echo ok)" = "ok" ] && \
       ! az rest --method get --url "https://management.azure.com/providers/Microsoft.Web/checknameavailability?api-version=2022-03-01" >/dev/null 2>&1; then
      : # best-effort; `az webapp create` surfaces a clear error if the name is taken
    fi
    az webapp create --resource-group "$RG" --plan "$PLAN" --name "$app" \
      --deployment-container-image-name "$ACR_LOGIN_SERVER/$image" --output none \
      || error "Could not create Web App '$app' (name may be taken globally). Re-run with API_APP=/WEB_APP= overrides."
    success "Created Web App '$app'"
  fi
  az webapp config set --name "$app" --resource-group "$RG" --always-on true --output none 2>/dev/null \
    || warning "Could not set Always On for '$app' (not supported below B1)"
}

upsert_apps() {
  step "Web Apps"
  upsert_webapp "$API_APP" "api:latest"
  upsert_webapp "$WEB_APP" "webapp:latest"
}

#------------------------------------------------------------------------------
# App settings (idempotent; re-runnable on its own via `settings`)
#------------------------------------------------------------------------------
apply_settings() {
  step "App settings"

  info "API: $API_APP"
  az webapp config appsettings set --resource-group "$RG" --name "$API_APP" --output none --settings \
    WEBSITES_PORT=3000 \
    PORT=3000 \
    NODE_ENV=production \
    AZURE_OPENAI_ENDPOINT="$FOUNDRY_ENDPOINT" \
    AZURE_OPENAI_DEPLOYMENT="$FOUNDRY_DEPLOYMENT" \
    AZURE_OPENAI_API_VERSION="$AZURE_OPENAI_API_VERSION" \
    AZURE_OPENAI_REASONING_EFFORT="$AZURE_OPENAI_REASONING_EFFORT" \
    JWT_SECRET="$JWT_SECRET" \
    SERVICE_ACCOUNT_KEY="$SERVICE_ACCOUNT_KEY" \
    ADMIN_KEY="$ADMIN_KEY" \
    SQLITE_PATH=/home/data/diagram-generator.db \
    GENERATION_WINDOW_ENABLED="$GENERATION_WINDOW_ENABLED" \
    GENERATION_BUSINESS_START="$GENERATION_BUSINESS_START" \
    GENERATION_BUSINESS_END="$GENERATION_BUSINESS_END" \
    GENERATION_TZ="$GENERATION_TZ" \
    GENERATION_MAX_OVERRIDE_MIN="$GENERATION_MAX_OVERRIDE_MIN" \
    WEBSITES_ENABLE_APP_SERVICE_STORAGE=true \
    DOCKER_REGISTRY_SERVER_URL="https://$ACR_LOGIN_SERVER" \
    DOCKER_REGISTRY_SERVER_USERNAME="$ACR_USER" \
    DOCKER_REGISTRY_SERVER_PASSWORD="$ACR_PASS"
  success "API settings applied"

  info "Webapp: $WEB_APP"
  az webapp config appsettings set --resource-group "$RG" --name "$WEB_APP" --output none --settings \
    WEBSITES_PORT=3001 \
    PORT=3001 \
    NODE_ENV=production \
    API_URL="https://$API_APP.azurewebsites.net" \
    SERVICE_ACCOUNT_KEY="$SERVICE_ACCOUNT_KEY" \
    API_JWT_SECRET="$JWT_SECRET" \
    SESSION_SECRET="$SESSION_SECRET" \
    SQLITE_PATH=/home/data/diagram-generator-web.db \
    CLOUDSTRUCC_URL="https://www.cloudstrucc.com" \
    WEBSITES_ENABLE_APP_SERVICE_STORAGE=true \
    DOCKER_REGISTRY_SERVER_URL="https://$ACR_LOGIN_SERVER" \
    DOCKER_REGISTRY_SERVER_USERNAME="$ACR_USER" \
    DOCKER_REGISTRY_SERVER_PASSWORD="$ACR_PASS"
  success "Webapp settings applied"
  info "SERVICE_ACCOUNT_KEY is identical on both apps (required for webapp -> API auth)"
}

restart_apps() {
  step "Restart"
  az webapp restart --resource-group "$RG" --name "$API_APP" --output none
  az webapp restart --resource-group "$RG" --name "$WEB_APP" --output none
  success "Both apps restarting — containers take 2-5 minutes to come up"
}

#------------------------------------------------------------------------------
# Verify / report
#------------------------------------------------------------------------------
show_urls() {
  step "Deployed URLs"
  echo
  echo "   Webapp (share this one):  https://$WEB_APP.azurewebsites.net"
  echo "   API:                      https://$API_APP.azurewebsites.net"
  echo "   API health:               https://$API_APP.azurewebsites.net/health"
  echo "   Portal (resource group):  https://portal.azure.com/#@/resource/subscriptions/$(az account show --query id -o tsv)/resourceGroups/$RG/overview"
  echo
}

verify() {
  step "Verify (polling up to 5 minutes)"
  # NOTE: the API exposes /health. There is no /api/health route (the repo docs
  # say otherwise — /api/health returns 404).
  local url="https://$API_APP.azurewebsites.net/health" i code
  for i in $(seq 1 30); do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$url" || echo 000)"
    if [ "$code" = "200" ]; then success "API health 200"; break; fi
    printf '\r   waiting for API ... (%s/30, last HTTP %s)' "$i" "$code"; sleep 10
  done
  echo
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "https://$WEB_APP.azurewebsites.net" || echo 000)"
  if [ "$code" = "200" ] || [ "$code" = "302" ]; then success "Webapp HTTP $code"; else warning "Webapp HTTP $code (may still be starting)"; fi
}

show_status() {
  step "Status"
  az webapp list --resource-group "$RG" \
    --query "[].{name:name,state:state,host:defaultHostName,image:siteConfig.linuxFxVersion}" -o table
}

show_logs() {
  local app="${1:-$API_APP}"
  step "Live logs: $app  (Ctrl-C to stop)"
  az webapp log tail --resource-group "$RG" --name "$app"
}

#------------------------------------------------------------------------------
# Main
#------------------------------------------------------------------------------
CMD="${1:-init}"
cd "$REPO_ROOT"
load_state

case "$CMD" in
  init)
    preflight; register_providers
    upsert_rg; upsert_acr; upsert_plan
    upsert_foundry
    build_images
    upsert_apps; grant_foundry_access; apply_settings; pin_digests; restart_apps
    save_state
    verify; show_urls
    success "Deployment complete."
    ;;
  update)
    preflight; upsert_acr; upsert_foundry
    build_images
    pin_digests; restart_apps; verify; show_urls
    ;;
  settings)
    preflight; upsert_acr; upsert_foundry
    grant_foundry_access; apply_settings; restart_apps; save_state
    ;;
  status)  preflight; show_status; show_urls ;;
  urls)    preflight; show_urls ;;
  logs)    preflight; show_logs "${2:-}" ;;
  *) error "Unknown command '$CMD'. Use: init | update | settings | status | urls | logs [app]" ;;
esac
