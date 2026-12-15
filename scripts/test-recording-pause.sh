#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
build_dir=$(mktemp -d)
trap 'if [ -e "$build_dir/pause-tests" ]; then unlink "$build_dir/pause-tests"; fi; rmdir "$build_dir"' EXIT
swiftc -parse-as-library client/native/recording-clock.swift client/native/recording-pause.swift \
  client/test/recording-pause-tests.swift -o "$build_dir/pause-tests"
"$build_dir/pause-tests"
