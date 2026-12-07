#!/bin/sh
# Gold Miner on Linux (or macOS): runs server.mjs with the system Node.js 20+.
# Usage:  sh start.sh [--port 4173] [--host [address]]
# The key for the arms (ARM_API_KEY) is read from .env in this folder or from the environment.
# For systemd, run node directly (see README) - this script is for manual starts.
cd "$(dirname "$0")" || exit 1

if [ -x "./node/bin/node" ]; then
  NODE="./node/bin/node"
elif command -v node >/dev/null 2>&1; then
  NODE="node"
else
  echo "[ERROR] Node.js not found. Install Node.js 20+ (e.g. from your distribution or nodejs.org)." >&2
  exit 1
fi

echo "To stop the server press Ctrl+C."
exec "$NODE" "$(pwd)/server.mjs" "$@"
