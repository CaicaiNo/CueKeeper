#!/bin/sh
set -eu
case "$(uname -s)" in
  Darwin) ;;
  *) echo "The desktop driver requires macOS" >&2; exit 2 ;;
esac
cd "$(dirname "$0")/.."
mkdir -p dist
swiftc -O native/driver/Driver.swift native/driver/Accessibility.swift native/driver/Input.swift -o dist/cuekeeper-driver
echo "built dist/cuekeeper-driver"
