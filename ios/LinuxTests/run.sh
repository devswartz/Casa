#!/usr/bin/env bash
# Runs the pure dictation tests on Linux (swift + XCTest, no Xcode):
# ios/Casa/ComposerCore.swift, the ComposerModel shim beside this script, and
# the CasaTests files that only drive that path. CI's macOS job runs the same
# test files against the real ComposerModel.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
ios=$(dirname "$here")
work=${TMPDIR:-/tmp}/casa-ios-linuxtests
rm -rf "$work"
mkdir -p "$work/Sources/Casa" "$work/Tests/CasaTests"
grep -v '^import CoreGraphics$' "$ios/Casa/ComposerCore.swift" > "$work/Sources/Casa/ComposerCore.swift"
cp "$here/ComposerModelShim.swift" "$work/Sources/Casa/"
for t in DictationDuplicationTests DictationPauseTests; do
  [ -f "$ios/CasaTests/$t.swift" ] && cp "$ios/CasaTests/$t.swift" "$work/Tests/CasaTests/"
done
# ComposerTests: its dictation sections only (the rest needs UIKit or the built
# app), minus the one test that posts UIApplication notifications.
{
  echo 'import XCTest'
  echo '@testable import Casa'
  echo 'final class ComposerDictationTests: XCTestCase {'
  awk '/MARK: dictation into a draft/{on=1} /MARK: the plist/{on=0} on' "$ios/CasaTests/ComposerTests.swift" |
    awk '/func testResigningActiveDoesNotDropTheDictation/{skip=1} skip&&/^    }$/{skip=0; next} !skip'
  echo '}'
} > "$work/Tests/CasaTests/ComposerDictationTests.swift"
cat > "$work/Package.swift" <<'PKG'
// swift-tools-version:5.9
import PackageDescription
let package = Package(name: "Casa", targets: [
  .target(name: "Casa", path: "Sources/Casa"),
  .testTarget(name: "CasaTests", dependencies: ["Casa"], path: "Tests/CasaTests"),
])
PKG
cd "$work" && swift test 2>&1
