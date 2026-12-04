#!/bin/bash
# Double-click to start Runa on a Mac.
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Install it from https://nodejs.org (version 22 or newer), then try again."
  open "https://nodejs.org"
  read -r -p "Press Return to close."
  exit 1
fi
if [ ! -f .env ]; then
  cp .env.example .env
  echo "Created .env. Fill in your Supabase and Claude keys (see README.md), save it, then start Runa again."
  open -e .env
  read -r -p "Press Return to close."
  exit 0
fi
if [ ! -d node_modules ]; then
  echo "Installing (first run only)..."
  npm install || { read -r -p "Install failed. Press Return to close."; exit 1; }
fi
(sleep 2 && open "http://localhost:${PORT:-3100}") &
echo "Runa is running at http://localhost:${PORT:-3100}. Close this window to stop it."
node --env-file=.env server.js
