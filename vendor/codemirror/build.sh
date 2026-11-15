#!/bin/sh
# Rebuild public/vendor/cm6.js from the pinned versions in package-lock.json.
#   cd vendor/codemirror && npm ci && sh build.sh
set -eu
cd "$(dirname "$0")"
mkdir -p ../../public/vendor
npx esbuild entry.js --bundle --format=esm --minify --target=es2020,safari15 \
  --legal-comments=eof --outfile=../../public/vendor/cm6.js
ls -l ../../public/vendor/cm6.js
