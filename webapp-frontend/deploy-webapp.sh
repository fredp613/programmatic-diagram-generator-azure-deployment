#!/usr/bin/env bash
set -euo pipefail

# Always build from this script's own directory (so it works no matter where it's invoked).
cd "$(dirname "$0")"

echo "── Preflight checks ─────────────────────────────────────────"

# 1) Docker daemon must be reachable (buildx --push needs it).
if ! docker info >/dev/null 2>&1; then
  echo "✗ Docker daemon not reachable. Start Docker Desktop:  open -a Docker" >&2
  echo "  Then wait for it to finish starting and re-run this script." >&2
  exit 1
fi
echo "✓ Docker daemon running"

# 2) Must be logged in to Azure with an ENABLED subscription.
STATE="$(az account show --query state -o tsv 2>/dev/null || echo NOT_LOGGED_IN)"
if [ "$STATE" = "NOT_LOGGED_IN" ]; then
  echo "✗ Not logged in to Azure. Run:  az login" >&2
  exit 1
fi
if [ "$STATE" != "Enabled" ]; then
  echo "✗ Azure subscription state is '$STATE' (must be 'Enabled')." >&2
  echo "  A disabled subscription is read-only — ACR push and app restart will fail." >&2
  echo "  Re-enable it in the Azure Portal → Subscriptions before deploying." >&2
  exit 1
fi
echo "✓ Azure subscription Enabled"
echo "─────────────────────────────────────────────────────────────"

# Login to Azure Container Registry (if not already)
az acr login --name cloudstruccacr

# Build and push
docker buildx build \
  --platform linux/amd64 \
  --no-cache \
  -t cloudstruccacr.azurecr.io/webapp:latest \
  --push .

# Verify image was pushed
az acr repository show-tags \
  --name cloudstruccacr \
  --repository webapp \
  --output table

# Restart to pull new image (set -e ensures we don't print success if this fails)
az webapp restart --resource-group cloudstrucc-rg --name webapp-cloudstrucc-unique
echo "✓ Webapp restarting — allow 2-5 minutes for the new container to come up"
