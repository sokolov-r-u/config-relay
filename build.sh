#!/bin/sh
set -eu
cd "$(dirname "$0")"
rm -rf dist
mkdir -p dist/server dist/shared dist/.openai
cp worker/index.js dist/server/index.js
cp shared/polling-policy.js dist/shared/polling-policy.js
cp .openai/hosting.json dist/.openai/hosting.json
