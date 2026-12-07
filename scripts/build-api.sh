#!/usr/bin/env bash
# Build only what services/api needs (used by render.yaml and the API Dockerfile equivalent).
set -euo pipefail
cd "$(dirname "$0")/.."
npm ci --no-audit --no-fund -w @seam/api --include-workspace-root
for p in compiler chain finance intents market-data identity protocol-adapters credit strategies agent notifications db worker api; do
  npm run build -w "@seam/$p"
done
