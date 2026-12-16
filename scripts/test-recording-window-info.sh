#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
build_dir=$(mktemp -d)
trap 'if [ -e "$build_dir/window-info-tests" ]; then unlink "$build_dir/window-info-tests"; fi; rmdir "$build_dir"' EXIT
# The driver's window inventory logic (AX frame matching, sheet merge) is
# compiled from the real driver sources; no window server is touched.
swiftc -parse-as-library client/native/driver/Accessibility.swift client/native/driver/Input.swift \
  client/native/driver/Screenshot.swift client/native/driver/Driver.swift \
  client/test/recording-window-info-tests.swift \
  -o "$build_dir/window-info-tests"
"$build_dir/window-info-tests"
