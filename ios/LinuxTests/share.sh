#!/usr/bin/env bash
# Runs the share hand-off tests on Linux (swift + XCTest, no Xcode):
# ios/ShareCore/*.swift with ios/CasaTests/ShareLinkTests.swift. CI's macOS
# job runs the same test file against the real app target.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
ios=$(dirname "$here")
work=${TMPDIR:-/tmp}/casa-ios-sharetests
rm -rf "$work"
mkdir -p "$work/Sources/Casa" "$work/Tests/CasaTests"
cp "$ios"/ShareCore/*.swift "$work/Sources/Casa/"
cp "$ios/CasaTests/ShareLinkTests.swift" "$work/Tests/CasaTests/"
cat > "$work/Package.swift" <<'PKG'
// swift-tools-version:5.9
import PackageDescription
let package = Package(name: "Casa", targets: [
  .target(name: "Casa", path: "Sources/Casa"),
  .testTarget(name: "CasaTests", dependencies: ["Casa"], path: "Tests/CasaTests"),
])
PKG
cd "$work" && swift test 2>&1
