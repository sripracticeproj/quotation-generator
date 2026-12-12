#!/usr/bin/env bash
cd "$(dirname "$0")"

PORT=8080
PID_FILE=".server.pid"

if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  echo "TruCut Quotation Server is already running (PID: $(cat "$PID_FILE"))."
else
  echo "Starting TruCut Quotation Server on http://localhost:$PORT ..."
  if command -v python3 >/dev/null 2>&1; then
    nohup python3 -m http.server $PORT >/dev/null 2>&1 &
    echo $! > "$PID_FILE"
  elif command -v python >/dev/null 2>&1; then
    nohup python -m http.server $PORT >/dev/null 2>&1 &
    echo $! > "$PID_FILE"
  elif command -v npx >/dev/null 2>&1; then
    nohup npx --yes serve -l $PORT >/dev/null 2>&1 &
    echo $! > "$PID_FILE"
  else
    echo "Error: Python 3 or Node.js is required to run the local server."
    exit 1
  fi
  sleep 1
  echo "Server started (PID: $(cat "$PID_FILE"))."
fi

# Open default browser on macOS or Linux
URL="http://localhost:$PORT/index.html"
if command -v open >/dev/null 2>&1; then
  open "$URL"
elif command -v xdg-open >/dev/null 2>&1; then
  xdg-open "$URL"
fi
