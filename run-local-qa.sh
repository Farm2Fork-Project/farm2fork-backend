#!/usr/bin/env bash
# Full local QA: boot the stack, run every suite, tear down. Nothing is deployed
# and nothing outside this machine is used.
#
#   ./run-local-qa.sh                  everything
#   ./run-local-qa.sh api web          only some suites: unit api web mobile
#   ./run-local-qa.sh layout           slow screen-size and language sweep (web, mobile)
#   ./run-local-qa.sh --no-fabric      skip the local ledger
#   ./run-local-qa.sh --keep           leave the stack running afterwards
#   ./run-local-qa.sh --down           stop a stack left running
#
# Mobile needs a booted iOS simulator (F2F_SIMULATOR=<udid>, default: the booted one).
set -u
cd "$(dirname "$0")" || exit 1
. qa/stack.sh
mkdir -p "$RUN/logs" "$RUN/pids"

QA_FABRIC=1 KEEP=0 SUITES=()
for arg in "$@"; do
  case "$arg" in
    --down) stack_down; exit 0 ;;
    --no-fabric) QA_FABRIC=0 ;;
    --keep) KEEP=1 ;;
    unit|api|web|mobile|layout) SUITES+=("$arg") ;;
    *) sed -n '2,14p' "$0"; exit 2 ;;
  esac
done
[ ${#SUITES[@]} -gt 0 ] || SUITES=(unit api web mobile)
export QA_FABRIC

wants() { [[ " ${SUITES[*]} " == *" $1 "* ]]; }

RESULTS=() FAILED=0
step() { # label, directory, command...
  local label="$1" dir="$2" log="$RUN/logs/test-${1// /-}.log" from=$SECONDS; shift 2
  echo "▶ $label"
  if (cd "$dir" && "$@") >"$log" 2>&1; then
    RESULTS+=("PASS  $label ($((SECONDS - from))s)")
  else
    RESULTS+=("FAIL  $label ($((SECONDS - from))s)  $log"); FAILED=1; tail -25 "$log"
  fi
}

simulator() {
  SIM="${F2F_SIMULATOR:-$(xcrun simctl list devices booted | grep -oE '[0-9A-F-]{36}' | head -1)}"
  [ -n "$SIM" ] || { echo "✖ Boot an iOS simulator first."; return 1; }
  # The journeys pin a drop-off with "use my location".
  xcrun simctl privacy "$SIM" grant location com.farm2fork.app && xcrun simctl location "$SIM" set 31.5204,74.3587
}

mobile_suite() { # label, test file
  if ! simulator; then RESULTS+=("FAIL  $1 (no simulator)"); FAILED=1; return; fi
  local f LOCKS=(ios/Runner.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved ios/Runner.xcworkspace/xcshareddata/swiftpm/Package.resolved)
  for f in "${LOCKS[@]}"; do cp "$ROOT/farm2fork-mobile/$f" "$RUN/$(echo "$f" | tr / _)"; done
  step "$1" "$ROOT/farm2fork-mobile" flutter test "$2" -d "$SIM" \
    --dart-define=F2F_SIMULATOR="$SIM" \
    --dart-define=F2F_SHOTS="$RUN/layout/mobile" \
    --dart-define=API_BASE_URL=http://127.0.0.1:3102/api \
    --dart-define=FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 \
    --dart-define=PAYMENT_SIMULATOR_ENABLED=true \
    --dart-define=PUBLIC_TRACE_ORIGIN=http://localhost:3101
  for f in "${LOCKS[@]}"; do cp "$RUN/$(echo "$f" | tr / _)" "$ROOT/farm2fork-mobile/$f"; done
}

# Unit suites need no stack.
if wants unit; then
  step "backend unit" "$BACKEND" pnpm test
  step "backend e2e" "$BACKEND" pnpm run test:e2e
  step "web unit" "$WEB" pnpm test
  step "web lint" "$WEB" pnpm lint
  step "mobile analyze" "$ROOT/farm2fork-mobile" flutter analyze
  step "mobile unit" "$ROOT/farm2fork-mobile" flutter test
  step "ai" "$ROOT/farm2fork-ai" .venv/bin/python -m pytest -q
  step "chaincode" "$ROOT/farm2fork-blockchain/chaincode/farm2fork-chaincode" env GOPROXY=off go test ./...
fi

if wants api || wants web || wants mobile || wants layout; then
  [ $KEEP = 1 ] || trap 'stack_down' EXIT
  trap 'exit 130' INT TERM
  stack_up || exit 1
  wants api && step "api journeys" "$BACKEND" env QA_FABRIC="$QA_FABRIC" node --test --test-concurrency=1 'qa/api/*.qa.mjs'
  if wants web || wants layout; then
    web_up || exit 1
  fi
  wants web && step "web journeys" "$WEB" node_modules/.bin/playwright test
  wants layout && step "web layout" "$WEB" env F2F_LAYOUT=1 node_modules/.bin/playwright test
  wants mobile && mobile_suite "mobile journeys" integration_test/journeys_test.dart
  wants layout && mobile_suite "mobile layout" integration_test/layout_sweep_test.dart
fi

printf '\n%s\n' "${RESULTS[@]}"
exit $FAILED
