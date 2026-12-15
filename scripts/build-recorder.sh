#!/bin/sh
set -eu
case "$(uname -s)" in
  Darwin) ;;
  *) echo "The M1 recorder requires macOS" >&2; exit 2 ;;
esac
cd "$(dirname "$0")/.."
mkdir -p client/dist
swiftc -O -parse-as-library client/native/app-identity.swift -o client/dist/cuekeeper-identity
swiftc -O -parse-as-library client/native/input-source.swift -o client/dist/cuekeeper-ime
swiftc -O -parse-as-library client/native/recorder.swift client/native/capture-output.swift \
  client/native/recorded-path.swift \
  client/native/recording-indicator.swift \
  client/native/recording-label.swift \
  client/native/recording-pointer.swift client/native/pointer-identity.swift \
  client/native/focus-evidence.swift \
  client/native/recording-clock.swift \
  client/native/recording-pause.swift \
  client/native/driver/Accessibility.swift client/native/driver/Input.swift \
  client/native/driver/Screenshot.swift client/native/driver/Driver.swift \
  -o client/dist/cuekeeper-capture
