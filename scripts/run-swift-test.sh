#!/bin/sh
# Runs one offline Swift test script through `npm run test:<name>`, keeps its
# output in out/swift-<name>.log for scripts/ci-summary.mjs, and appends the
# exit code so the summary can tell a failed script from a missing one.
set -u
name="$1"
mkdir -p out
log="out/swift-$name.log"
: > "$log"
start=$(date +%s)
npm run "test:$name" > "$log" 2>&1
status=$?
elapsed=$(( $(date +%s) - start ))
cat "$log"
printf '__EXIT_CODE=%s\n__DURATION_S=%s\n' "$status" "$elapsed" >> "$log"
exit "$status"
