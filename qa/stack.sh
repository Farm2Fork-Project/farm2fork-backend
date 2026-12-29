#!/usr/bin/env bash
# Starts and stops the local QA stack. Sourced by run-local-qa.sh.
QA_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND="$(dirname "$QA_DIR")"
ROOT="$(dirname "$BACKEND")"
RUN="$BACKEND/.qa"
COMPOSE=(docker compose -f "$BACKEND/docker-compose.test.yml")
AI_CHECKPOINT="${F2F_AI_CHECKPOINT_FILE:-$ROOT/farm2fork-ai/models/exports/mvp-2026-10-14/best_model.pth}"

# A "${CLEAN[@]}" environment: nothing from your shell or .env reaches the services.
CLEAN=(env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}")

. "$QA_DIR/fabric.sh"

port_free() { ! lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }

start() { # name, directory, command...
  local name="$1" dir="$2"; shift 2
  (cd "$dir" && exec "$@") >"$RUN/logs/$name.log" 2>&1 &
  echo $! >"$RUN/pids/$name"
}

wait_url() { # name, url
  local i
  for i in $(seq 1 120); do
    curl -s -o /dev/null -f "$2" && return 0
    kill -0 "$(cat "$RUN/pids/$1")" 2>/dev/null || break
    sleep 1
  done
  echo "✖ $1 did not start. Last lines of $RUN/logs/$1.log:" >&2
  tail -20 "$RUN/logs/$1.log" >&2
  return 1
}

stack_up() {
  mkdir -p "$RUN/logs" "$RUN/pids" "$RUN/uploads" "$RUN/cwd"
  local port
  for port in 27117 6479 9199 8100 8101 3102; do
    port_free "$port" || { echo "✖ Port $port is in use. Run: ./run-local-qa.sh --down" >&2; return 1; }
  done
  [ -f "$AI_CHECKPOINT" ] || { echo "✖ No AI checkpoint at $AI_CHECKPOINT" >&2; return 1; }

  echo "• MongoDB and Redis"
  "${COMPOSE[@]}" up -d --wait >"$RUN/logs/compose.log" 2>&1 || { cat "$RUN/logs/compose.log" >&2; return 1; }

  echo "• Firebase Auth emulator"
  start emulator "$RUN/cwd" "${CLEAN[@]}" CI=true NO_UPDATE_NOTIFIER=1 \
    firebase emulators:start --only auth --project demo-farm2fork --config "$QA_DIR/firebase.json"
  wait_url emulator http://127.0.0.1:9199/ || return 1

  echo "• AI service (local model)"
  start ai "$ROOT/farm2fork-ai" "${CLEAN[@]}" APP_ENV=development HF_HUB_OFFLINE=1 OMP_NUM_THREADS=1 \
    AI_SERVICE_TOKEN=local-qa-only-ai-token MODEL_CHECKPOINT="$AI_CHECKPOINT" \
    .venv/bin/python -m uvicorn crop_grading.service.app:app --host 127.0.0.1 --port 8100
  wait_url ai http://127.0.0.1:8100/health || return 1
  start ai-proxy "$RUN/cwd" "${CLEAN[@]}" node "$QA_DIR/ai-proxy.mjs"

  rm -f "$RUN/fabric.env"
  if [ "${QA_FABRIC:-0}" = 1 ]; then
    fabric_up || return 1
    fabric_env >"$RUN/fabric.env"
  fi

  echo "• API (build, then start)"
  (cd "$BACKEND" && pnpm run build) >"$RUN/logs/api-build.log" 2>&1 || { tail -30 "$RUN/logs/api-build.log" >&2; return 1; }
  # Started outside the repo folder so that .env is never read.
  local load=". '$QA_DIR/env.sh'; [ ! -f '$RUN/fabric.env' ] || . '$RUN/fabric.env'; export UPLOAD_DIR='$RUN/uploads'"
  start api "$RUN/cwd" "${CLEAN[@]}" bash -c "$load; exec node '$BACKEND/dist/main.js'"
  wait_url api http://127.0.0.1:3102/api/health || return 1
  if [ -f "$RUN/fabric.env" ]; then
    echo "• Blockchain worker"
    start worker "$RUN/cwd" "${CLEAN[@]}" bash -c "$load; export BLOCKCHAIN_WORKER_ENABLED=true; exec node '$BACKEND/dist/worker.js'"
  fi
}

stack_down() {
  local file
  for file in "$RUN"/pids/*; do
    [ -f "$file" ] || continue
    kill "$(cat "$file")" 2>/dev/null
    rm -f "$file"
  done
  "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1
  fabric_down
  rm -rf "$RUN/uploads"
}

# The web app, built into its own folder against the QA API and emulator.
WEB="$ROOT/farm2fork-web"
WEB_ENV=(
  F2F_NEXT_DIST_DIR=.next-qa
  NEXT_PUBLIC_API_BASE_URL=http://localhost:3102/api
  NEXT_PUBLIC_FIREBASE_API_KEY=fake-api-key
  NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=demo-farm2fork.firebaseapp.com
  NEXT_PUBLIC_FIREBASE_PROJECT_ID=demo-farm2fork
  NEXT_PUBLIC_FIREBASE_APP_ID=1:000000000000:web:qa
  NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID=000000000000
  NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_URL=http://127.0.0.1:9199
  NEXT_PUBLIC_PAYMENT_SIMULATOR_ENABLED=true
  NEXT_PUBLIC_FIREBASE_VAPID_KEY=
  NEXT_PUBLIC_GOOGLE_MAPS_API_KEY=
  NEXT_PUBLIC_SITE_URL=http://localhost:3101
  NEXT_PUBLIC_CONTACT_EMAIL=qa@qa.farm2fork.test
  NEXT_TELEMETRY_DISABLED=1
)

web_up() {
  port_free 3101 || { echo "✖ Port 3101 is in use." >&2; return 1; }
  echo "• Web (build, then start)"
  # Next rewrites these two tracked files when the output folder changes.
  cp "$WEB/tsconfig.json" "$RUN/tsconfig.json.bak"
  cp "$WEB/next-env.d.ts" "$RUN/next-env.d.ts.bak" 2>/dev/null
  (cd "$WEB" && "${CLEAN[@]}" "${WEB_ENV[@]}" node_modules/.bin/next build) >"$RUN/logs/web-build.log" 2>&1
  local built=$?
  cp "$RUN/tsconfig.json.bak" "$WEB/tsconfig.json"
  [ -f "$RUN/next-env.d.ts.bak" ] && cp "$RUN/next-env.d.ts.bak" "$WEB/next-env.d.ts"
  [ $built -eq 0 ] || { tail -30 "$RUN/logs/web-build.log" >&2; return 1; }
  start web "$WEB" "${CLEAN[@]}" "${WEB_ENV[@]}" node_modules/.bin/next start -p 3101
  wait_url web http://localhost:3101/login
}
