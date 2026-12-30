#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "请先安装 Node.js 22+（推荐: brew install node@22）"
  exit 1
fi

npm install
node build-mac.mjs
