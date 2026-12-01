#!/usr/bin/env bash
# Run NEXORA Launcher on Linux (installs deps on first run).
set -e
cd "$(dirname "$0")"
[ -d node_modules ] || npm install
# If you get a "SUID sandbox" error (Ubuntu 24.04+ etc.), uncomment the next line:
# EXTRA="--no-sandbox"
exec npx electron . ${EXTRA:-} "$@"
