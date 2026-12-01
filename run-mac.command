#!/usr/bin/env bash
# Run NEXORA Launcher on macOS (double-click or ./run-mac.command).
set -e
cd "$(dirname "$0")"
[ -d node_modules ] || npm install
exec npx electron .
