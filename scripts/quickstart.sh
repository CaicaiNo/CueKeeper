#!/bin/sh
# One command to go from a checkout to a working workbench.
#
#   npm run quickstart
#
# It builds only what is missing, checks the environment, starts the local
# workbench on 17899 and opens it in the browser. Ctrl+C stops the server.
set -e
cd "$(dirname "$0")/.."

if [ ! -f client/dist/cli.js ]; then
  echo "==> building CueKeeper"
  npm ci
  npm run build
fi

if [ ! -x client/dist/cuekeeper-capture ]; then
  echo "==> building the capture helper"
  npm run build:recorder
fi

echo "==> checking environment (accessibility, input monitoring, desktop driver)"
node client/dist/cli.js doctor || {
  echo
  echo "doctor reported a problem. Grant the listed permissions in System Settings,"
  echo "then run: npm run quickstart"
  exit 1
}

echo "==> starting the workbench on http://127.0.0.1:17899"
node client/dist/cli.js workbench --port 17899 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null' INT TERM EXIT

sleep 1
if command -v open >/dev/null 2>&1; then
  open "http://127.0.0.1:17899" || true
fi

echo
echo "Workbench: http://127.0.0.1:17899"
echo "Press Ctrl+C to stop."
wait $SERVER
