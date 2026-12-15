#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
build_dir=$(mktemp -d)
trap 'if [ -e "$build_dir/pause-tests" ]; then unlink "$build_dir/pause-tests"; fi; rmdir "$build_dir"' EXIT
# The pause integration test drives Capture's own togglePause and paused
# branches, so the full native helper is compiled (without running it: the
# test uses the injectable output sink and never starts a tap or run loop).
swiftc -parse-as-library client/native/recorder.swift client/native/capture-output.swift \
  client/native/recording-indicator.swift client/native/recording-label.swift \
  client/native/recording-pointer.swift client/native/pointer-identity.swift \
  client/native/recorded-path.swift \
  client/native/focus-evidence.swift client/native/recording-clock.swift \
  client/native/recording-pause.swift client/native/driver/Accessibility.swift \
  client/native/driver/Input.swift client/native/driver/Screenshot.swift \
  client/native/driver/Driver.swift client/test/recording-pause-tests.swift \
  -D CUEKEEPER_PAUSE_TESTS -o "$build_dir/pause-tests"
"$build_dir/pause-tests"
