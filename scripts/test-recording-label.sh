#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
build_dir=$(mktemp -d)
trap 'if [ -e "$build_dir/label-tests" ]; then unlink "$build_dir/label-tests"; fi; rmdir "$build_dir"' EXIT
swiftc -parse-as-library client/native/recording-label.swift client/test/recording-hotkey-chord.swift \
  client/test/recording-label-tests.swift -o "$build_dir/label-tests"
"$build_dir/label-tests"
