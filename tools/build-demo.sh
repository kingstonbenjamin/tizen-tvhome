#!/bin/sh
# Builds docs/demo (GitHub Pages) from app/. The app already shows sample data when it is not on a TV.
set -e
cd "$(dirname "$0")/.."
rm -rf docs/demo && mkdir -p docs/demo
cp app/index.html app/main.js app/style.css docs/demo/
echo "built docs/demo"
