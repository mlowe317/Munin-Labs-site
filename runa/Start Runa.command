#!/bin/bash
# Double-click to start Runa on a Mac.
cd "$(dirname "$0")"
# If this folder came from git, fetch the latest version first.
if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "Checking for updates..."
  before=$(git rev-parse HEAD)
  git pull --ff-only --quiet || echo "Could not update (offline or local changes); starting the current version."
  if [ "$before" != "$(git rev-parse HEAD)" ]; then echo "Updated."; npm install --silent; fi
fi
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
