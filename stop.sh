#!/usr/bin/env bash
cd "$(dirname "$0")"

PORT=8080
PID_FILE=".server.pid"

if [ -f "$PID_FILE" ]; then
  PID=$(cat "$PID_FILE")
  if kill -0 "$PID" 2>/dev/null; then
    kill "$PID"
    echo "Stopped TruCut Quotation Server (PID: $PID)."
  fi
  rm -f "$PID_FILE"
elif command -v lsof >/dev/null 2>&1; then
  PID=$(lsof -ti:$PORT)
  if [ -n "$PID" ]; then
    kill -9 $PID
    echo "Stopped process on port $PORT (PID: $PID)."
  else
    echo "No active server found on port $PORT."
  fi
else
  echo "No active server found."
fi
