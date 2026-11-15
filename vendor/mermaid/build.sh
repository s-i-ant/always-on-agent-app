#!/bin/sh
# Refresh public/vendor/mermaid.min.js from the pinned version in package-lock.json.
#   cd vendor/mermaid && npm ci && sh build.sh
# Mermaid ships a ready-made single-file IIFE build (sets window.mermaid), so
# there is nothing to bundle — copy it. The ESM build is 200+ lazy chunks.
set -eu
cd "$(dirname "$0")"
mkdir -p ../../public/vendor
cp node_modules/mermaid/dist/mermaid.min.js ../../public/vendor/mermaid.min.js
ls -l ../../public/vendor/mermaid.min.js
