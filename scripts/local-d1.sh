#!/bin/bash
# 手元の D1 (astro dev / preview が使う .cloudflare/state) に SQL ファイルを流す
# 使い方: bash scripts/local-d1.sh <SQL ファイル>
set -euo pipefail

cd "$(dirname "$0")/.."
bunx wrangler d1 execute shirankedo --local --config scripts/local-d1.jsonc \
  --persist-to .cloudflare/state --file="$1"
