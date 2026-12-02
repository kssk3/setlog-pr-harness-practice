#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
root="$(pwd -P)"
export CI=1 NEXT_TELEMETRY_DISABLED=1
mkdir -p test-results
output="$(mktemp -d "$root/test-results/setlog-pr.XXXXXXXX")"
revision="$(git rev-parse HEAD)"
printf '%s\n' "$revision" > "$output/revision.txt"
printf 'Setlog PR check at %s\nEvidence: %s\n' "$revision" "$output"

run_step() {
  local name="$1" status=0
  shift
  printf '\n%s: %s\n' "$name" "$*"
  "$@" > "$output/$name.log" 2>&1 || status=$?
  printf '%s\n' "$status" > "$output/$name.exit-status.txt"
  cat "$output/$name.log"
  return "$status"
}

run_step unit timeout -k 5s 30s npm test
run_step typecheck timeout -k 5s 35s npm run typecheck
run_step build timeout -k 5s 55s npm run build
run_step e2e npm run test:e2e -- --global-timeout=60000 --output "$output/e2e"

acceptance_data=
observer_pid=
server_pid=
cleanup_acceptance() {
  local pid
  for pid in "$observer_pid" "$server_pid"; do
    if [[ -n "$pid" ]]; then
      kill -TERM "$pid" 2>/dev/null || true
    fi
  done
  for pid in "$observer_pid" "$server_pid"; do
    if [[ -n "$pid" ]]; then
      wait "$pid" 2>/dev/null || true
    fi
  done
  observer_pid=
  server_pid=
  if [[ -n "$acceptance_data" ]]; then
    node -e 'require("node:fs").rmSync(process.argv[1], {recursive: true, force: true})' "$acceptance_data" || return 2
    acceptance_data=
  fi
}
trap cleanup_acceptance EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

run_acceptance() {
  local scenario="$1" case_output origin= attempt observer_status=0
  case_output="$output/$scenario"
  mkdir "$case_output" || return 2
  acceptance_data="$(mktemp -d "${TMPDIR:-/tmp}/setlog-pr-data.XXXXXXXX")" || return 2

  # Read the loopback port from this process's log after the OS binds it.
  : > "$case_output/server.log" || return 2
  SETLOG_DATA_DIR="$acceptance_data" NO_COLOR=1 FORCE_COLOR=0 timeout --foreground -k 5s 85s \
    node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 0 \
    > "$case_output/server.log" 2>&1 &
  server_pid=$!
  for ((attempt = 0; attempt < 20; attempt++)); do
    kill -0 "$server_pid" 2>/dev/null || break
    origin="$(awk '/- Local:/ { print $NF; exit }' "$case_output/server.log")"
    if [[ "$origin" =~ ^http://127\.0\.0\.1:[1-9][0-9]*$ ]] \
      && curl --noproxy '*' -fsS --max-time 1 "$origin/api/groups" > /dev/null 2>&1 \
      && kill -0 "$server_pid" 2>/dev/null; then
      break
    fi
    origin=
    sleep 0.25
  done
  if [[ -z "$origin" ]]; then
    printf '%s: production server did not become ready\n' "$scenario" >&2
    cat "$case_output/server.log" >&2
    return 2
  fi

  printf '\n%s: production app at %s\n' "$scenario" "$origin"
  # Share the check's process group and wait in Bash so TERM can interrupt the wait.
  timeout --foreground -k 5s 50s node scripts/reload-acceptance.mjs "$root" "$origin" "$case_output" "$scenario" \
    > "$case_output/runner.log" 2>&1 &
  observer_pid=$!
  wait "$observer_pid" || observer_status=$?
  observer_pid=
  printf '%s\n' "$observer_status" > "$case_output/observer.exit-status.txt" || return 2
  cat "$case_output/runner.log" || return 2
  if [[ "$observer_status" != 0 && "$observer_status" != 1 ]]; then
    printf '%s: observer did not finish with test results (exit %s)\n' "$scenario" "$observer_status" >&2
    return 2
  fi

  # An observer process can exit 1 before producing a behavioral result.
  node --input-type=module -e '
    import assert from "node:assert/strict"
    import { readFileSync } from "node:fs"
    const [file, head, scenario, exitStatus] = process.argv.slice(1)
    const evidence = JSON.parse(readFileSync(file, "utf8"))
    assert.equal(evidence.head, head)
    assert.equal(evidence.contractCase, scenario)
    assert.equal(evidence.status, exitStatus === "0" ? "PASS" : "RED")
  ' "$case_output/evidence.json" "$revision" "$scenario" "$observer_status" || return 2
  return "$observer_status"
}

result=0
for scenario in AC-01 AC-02; do
  case_status=0
  run_acceptance "$scenario" || case_status=$?
  cleanup_acceptance || case_status=2
  printf '%s\n' "$case_status" > "$output/$scenario.exit-status.txt"
  if (( case_status > result )); then
    result="$case_status"
  fi
done

printf '\nSetlog PR check at %s finished with exit %s\n' "$revision" "$result"
exit "$result"
