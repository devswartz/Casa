#!/usr/bin/env bash
# Runs the phone's OBD gate (ios/Casa/ObdGate.swift) on Linux against the
# shared vector table, the same one test/obd-gate.test.mjs runs the server's
# gate (src/obd-gate.ts) against. Exits nonzero on any mismatch, and if the
# iOS test bundle's copy of the table has drifted from the canonical one.
#   bash tools/obd-sim/swift-gate-check.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
VEC="$ROOT/test/fixtures/obd-gate-vectors.json"
COPY="$ROOT/ios/CasaTests/obd-gate-vectors.json"
if ! cmp -s "$VEC" "$COPY"; then
  echo "FAIL: ios/CasaTests/obd-gate-vectors.json differs from test/fixtures/obd-gate-vectors.json (cp the fixture over it)" >&2
  exit 1
fi
command -v swiftc >/dev/null || { echo "FAIL: swiftc not found" >&2; exit 2; }
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
cat > "$WORK/main.swift" <<'SWIFT'
import Foundation

let path = CommandLine.arguments[1]
let data = try! Data(contentsOf: URL(fileURLWithPath: path))
let root = try! JSONSerialization.jsonObject(with: data) as! [String: Any]
var bad = 0, n = 0

for c in root["cases"] as! [[String: Any]] {
    n += 1
    var g = ObdGate()
    let v = g.check(c["line"] as! String, writeActive: c["write"] as! Bool)
    let got = v.ok ? "allow" : "deny"
    if got != c["expect"] as! String || v.cls.rawValue != c["cls"] as! String {
        bad += 1; print("FAIL case \(c["line"]!): got \(got)/\(v.cls.rawValue) (\(v.reason)), want \(c["expect"]!)/\(c["cls"]!)")
    }
}
for s in root["sequences"] as! [[String: Any]] {
    var g = ObdGate()
    for st in s["steps"] as! [[String: Any]] {
        n += 1
        let v = g.check(st["line"] as! String, writeActive: st["write"] as! Bool)
        if (v.ok ? "allow" : "deny") != st["expect"] as! String { bad += 1; print("FAIL seq '\(s["name"]!)' step \(st["line"]!): \(v.reason)") }
    }
}
for s in root["split"] as! [[String: Any]] {
    n += 1
    let got = ObdRules.splitLines(s["text"] as! String)
    if got != s["lines"] as! [String] { bad += 1; print("FAIL split \(String(reflecting: s["text"]!)): \(got)") }
}
// Write mode and framer: the pure helpers the phone also relies on.
var w = ObdWriteMode(); let t0 = Date(timeIntervalSince1970: 1_000_000)
func check(_ ok: Bool, _ what: String) { n += 1; if !ok { bad += 1; print("FAIL \(what)") } }
check(!w.active(now: t0), "write mode starts off")
w.turnOn(now: t0); check(w.active(now: t0.addingTimeInterval(599)), "on within 10 min")
check(!w.active(now: t0.addingTimeInterval(600)), "off at deadline even without a timer")
check(w.expireIfDue(now: t0.addingTimeInterval(601)) && !w.isOn, "expiry clears")
w.turnOn(now: t0, duration: 99_999); check(w.remaining(now: t0) == ObdWriteMode.maxDuration, "duration capped at 30 min")
check(ObdWriteMode.countdown(599.2) == "10:00" && ObdWriteMode.countdown(61) == "1:01", "countdown text")
var f = ObdPromptFramer()
check(f.feed(Data("41 00 BE".utf8)) == .init(text: "41 00 BE", ended: false), "framer passes partial chunk")
check(f.feed(Data(" 1F\r\r>".utf8)) == .init(text: " 1F\r\r>", ended: true), "framer ends at prompt")
check(f.feed(Data("OK\r\r>junk".utf8)).text == "OK\r\r>" && f.droppedAfterPrompt == 4, "framer drops bytes after prompt")
check(ObdRules.isMonitor("ATMA") && ObdRules.isMonitor("st ma") && !ObdRules.isMonitor("0100"), "monitor detection")

print("swift gate: \(n - bad)/\(n) passed")
exit(bad == 0 ? 0 : 1)
SWIFT
swiftc -O -o "$WORK/gatecheck" "$ROOT/ios/Casa/ObdGate.swift" "$WORK/main.swift" 2>&1 | grep -v "^$" || true
"$WORK/gatecheck" "$VEC"
