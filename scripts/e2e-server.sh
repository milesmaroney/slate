#!/usr/bin/env bash
# Builds the SPA and serves the Worker on :8787 against a throwaway local state dir.
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf .wrangler/e2e
[ -f .dev.vars ] || cp .dev.vars.example .dev.vars
[ -f wrangler.jsonc ] || cp wrangler.jsonc.example wrangler.jsonc
npm run build
npx wrangler d1 migrations apply DB --local --persist-to .wrangler/e2e
exec npx wrangler dev --port 8787 --local-upstream localhost:8787 --persist-to .wrangler/e2e
