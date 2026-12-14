#!/usr/bin/env bash
# Runs CollectorCadence's thinning-rule tests on Linux (swift + XCTest, no
# Xcode): ios/Casa/CollectorCadence.swift with CoreLocation's two typealiases
# shimmed, and the "keep" and "settling" sections of CollectorCadenceTests.
# The burst-state and wire-format sections need the app (CollectorFix, Tasks
# on the main actor) and run only in CI's macOS job.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
ios=$(dirname "$here")
work=${TMPDIR:-/tmp}/casa-ios-cadencetests
rm -rf "$work"
mkdir -p "$work/Sources/Casa" "$work/Tests/CasaTests"
grep -v '^import CoreLocation$' "$ios/Casa/CollectorCadence.swift" > "$work/Sources/Casa/CollectorCadence.swift"
printf 'import Foundation\npublic typealias CLLocationSpeed = Double\npublic typealias CLLocationDistance = Double\n' \
  > "$work/Sources/Casa/CoreLocationShim.swift"
t="$ios/CasaTests/CollectorCadenceTests.swift"
{
  echo 'import XCTest'
  echo '@testable import Casa'
  awk '/^final class CollectorCadenceTests/{on=1} /MARK: - when a significant change/{on=0} on' "$t"
  awk '/MARK: - helper/{on=1} on&&/^}$/{print; exit} on' "$t"
} > "$work/Tests/CasaTests/CollectorCadenceTests.swift"
cat > "$work/Package.swift" <<'PKG'
// swift-tools-version:5.9
import PackageDescription
let package = Package(name: "Casa", targets: [
  .target(name: "Casa", path: "Sources/Casa"),
  .testTarget(name: "CasaTests", dependencies: ["Casa"], path: "Tests/CasaTests"),
])
PKG
cd "$work" && swift test 2>&1
