import Foundation

/*
 * THE OBD COMMAND GATE, PHONE SIDE. A line-for-line port of src/obd-gate.ts.
 *
 * The server applies the TypeScript original to every line the CT105 shim
 * sends; this copy applies the same rules again, on the phone, immediately
 * before a byte is written to the OBDLink. Neither trusts the other: a
 * compromised or buggy server still cannot make this phone write to the car
 * unless Devon has switched write mode on HERE, and the phone's write-mode
 * state (ObdWriteMode) is its own, not the server's.
 *
 * Both ports are checked against ONE table of cases,
 * test/fixtures/obd-gate-vectors.json (copied into CasaTests as a resource;
 * tools/obd-sim/swift-gate-check.sh asserts the copies are identical and runs
 * this file on Linux). Change a rule in one place and the other port's tests
 * fail until it is mirrored.
 *
 * Foundation only — no UIKit, no CoreBluetooth — so it compiles and runs on
 * Linux swiftc.
 */

enum ObdClass: String {
    case read, write, never, invalid
}

struct ObdVerdict: Equatable {
    var ok: Bool
    /// The normalised line to send to the adapter (only meaningful when ok).
    var line: String
    var cls: ObdClass
    var reason: String
}

/// Longest line accepted, before normalisation (src/obd-gate.ts OBD_MAX_LINE).
let obdMaxLine = 96

private func rx(_ p: String) -> NSRegularExpression {
    // Literal patterns written in this file: a failure here is a programming
    // error caught by the first test run, never a runtime condition.
    // swiftlint:disable:next force_try
    return try! NSRegularExpression(pattern: p)
}

private extension NSRegularExpression {
    func whole(_ s: String) -> Bool {
        let r = NSRange(s.startIndex..<s.endIndex, in: s)
        guard let m = firstMatch(in: s, options: [], range: r) else { return false }
        return m.range.location == 0 && m.range.length == r.length
    }
}

enum ObdRules {
    static let charset = rx("^[A-Za-z0-9 @:,]*$")
    static let hex = rx("^[0-9A-F]+$")

    /// elm_probe.py AT_ALLOW, verbatim.
    static let elmProbeAT = ["ATZ", "ATI", "STI", "STDI", "ATRV", "ATDP", "ATE0", "ATL0", "ATS0", "ATH1", "ATH0", "ATSP0", "ATDPN"]

    static let readExact: Set<String> = Set(elmProbeAT + [
        "ATWS", "ATD", "AT@1", "AT@2", "ATE1", "ATL1", "ATS1", "ATPC", "ATCAF1", "ATCFC1",
        "ATAL", "ATNL", "ATAT0", "ATAT1", "ATAT2", "ATR0", "ATR1", "ATCS", "ATRD", "ATKW0", "ATKW1", "ATKW",
        "ATD0", "ATD1", "ATM0", "ATCSM1", "ATMA", "ATBD", "ATIGN", "ATSI", "ATFI", "ATCRA", "ATAR", "ATDM1",
        "ATJE", "ATJS", "ATJHF0", "ATJHF1",
        "STSN", "STMFR", "STPRS", "STM", "STMA", "STPO", "STPC",
        "STFCP", "STFPC", "STFCB", "STFBC", "STFAC",
    ])

    static let readPatterns: [NSRegularExpression] = [
        "^AT(SP|TP)A?[0-9A-C]$",
        "^ATST[0-9A-F]{2}$",
        "^ATSH([0-9A-F]{3}|[0-9A-F]{6}|[0-9A-F]{8})$",
        "^ATCRA([0-9A-FX]{3}|[0-9A-FX]{8})$",
        "^ATC[FM]([0-9A-F]{3}|[0-9A-F]{8})$",
        "^ATSR[0-9A-F]{2}$",
        "^ATTA[0-9A-F]{2}$",
        "^ATIIA[0-9A-F]{2}$",
        "^ATIB(10|48|96)$",
        "^ATM[RT][0-9A-F]{2}$",
        "^ATMP[0-9A-F]{4}([0-9A-F]{2})?[1-9A-F]?$",
        "^STP[0-9]{1,3}$",
        "^ST(FAP|FPA|FAB|FBA)[0-9A-F]{3,8},[0-9A-F]{3,8}$",
    ].map(rx)

    static let readData: [NSRegularExpression] = [
        "^01([0-9A-F]{2}){1,6}[1-9A-F]?$",
        "^02([0-9A-F]{4}){1,3}[1-9A-F]?$",
        "^0[37A][1-9A-F]?$",
        "^06[0-9A-F]{2}[1-9A-F]?$",
        "^09[0-9A-F]{2}[1-9A-F]?$",
        "^22([0-9A-F]{4}){1,4}[1-9A-F]?$",
        "^1A[0-9A-F]{2}[1-9A-F]?$",
    ].map(rx)

    static let neverPrefix = ["ATPP", "ATBRD", "ATBRT", "ATLP", "ATSD", "ATCV", "STSBR", "STBR", "STWBR", "STSL"]

    static let resets: Set<String> = ["ATZ", "ATWS", "ATD"]

    /// Commands after which the adapter streams until any character arrives.
    /// No 20 s timeout for these: they end when the shim interrupts.
    static let monitor = rx("^(ATMA|ATM[RT][0-9A-F]{2}|ATMP[0-9A-F]+|STM|STMA)$")

    static func normalize(_ raw: String) -> String {
        raw.replacingOccurrences(of: " ", with: "").uppercased()
    }

    static func isHex(_ c: String) -> Bool { hex.whole(c) }

    static func classify(_ c: String) -> ObdClass {
        if c.isEmpty { return .invalid }
        if neverPrefix.contains(where: { c.hasPrefix($0) }) { return .never }
        if readExact.contains(c) || readPatterns.contains(where: { $0.whole(c) }) { return .read }
        if isHex(c) { return readData.contains(where: { $0.whole(c) }) ? .read : .write }
        if c.hasPrefix("AT") || c.hasPrefix("ST") { return .write }
        return .invalid
    }

    static func isMonitor(_ line: String) -> Bool { monitor.whole(normalize(line)) }

    /// CR and LF both end a line; empty lines are dropped, never forwarded
    /// (an empty line to an ELM repeats the previous command).
    static func splitLines(_ text: String) -> [String] {
        // Split on unicode scalars: Swift treats "\r\n" as ONE Character, so
        // a Character-based split would miss it.
        var out: [String] = []
        var cur = String.UnicodeScalarView()
        for u in text.unicodeScalars {
            if u == "\r" || u == "\n" {
                out.append(String(cur)); cur = String.UnicodeScalarView()
            } else {
                cur.append(u)
            }
        }
        out.append(String(cur))
        return out.filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
    }
}

/// Stateful gate: one per BLE connection. Tracks whether CAN auto-formatting
/// is off, because then a hex line is a raw frame whose first byte is a PCI,
/// not a service ("021003" would be a session change dressed as Mode 02).
struct ObdGate {
    private(set) var rawFraming = false

    mutating func check(_ raw: String, writeActive: Bool) -> ObdVerdict {
        // Count UTF-16 units like JavaScript's String.length does.
        if raw.utf16.count > obdMaxLine {
            return ObdVerdict(ok: false, line: "", cls: .invalid, reason: "line longer than \(obdMaxLine) characters")
        }
        if !ObdRules.charset.whole(raw) {
            return ObdVerdict(ok: false, line: "", cls: .invalid, reason: "character outside A-Z 0-9 space @ : ,")
        }
        let c = ObdRules.normalize(raw)
        var cls = ObdRules.classify(c)
        if cls == .invalid {
            return ObdVerdict(ok: false, line: c, cls: cls, reason: c.isEmpty ? "empty line (an ELM repeats the last command)" : "not an AT/ST command or hex request")
        }
        if cls == .never {
            return ObdVerdict(ok: false, line: c, cls: cls, reason: "never allowed: would cut the bridge or rewrite adapter configuration")
        }
        let hex = ObdRules.isHex(c)
        if cls == .read && rawFraming && hex { cls = .write }
        if cls == .write && !writeActive {
            return ObdVerdict(ok: false, line: c, cls: cls, reason: rawFraming && hex
                ? "CAN auto-formatting is off (ATCAF0): data lines are raw frames; write mode is off"
                : "write-class command and write mode is off")
        }
        if ObdRules.resets.contains(c) || c == "ATCAF1" { rawFraming = false }
        else if c == "ATCAF0" { rawFraming = true }
        return ObdVerdict(ok: true, line: c, cls: cls, reason: cls == .read ? "read" : "write mode active")
    }

    mutating func reset() { rawFraming = false }
}

/*
 * WRITE MODE: Devon's own switch, held on the phone.
 *
 * Off by default, on only by a deliberate tap in the OBD screen, and it turns
 * itself off: at its deadline, when the app goes to the background, and when
 * the adapter or the server link drops. Nothing remote can turn it on — the
 * server API has no such call and the socket handler ignores any attempt.
 * Pure value type so its rules are tested without a clock or a phone.
 */
struct ObdWriteMode: Equatable {
    static let defaultDuration: TimeInterval = 600
    static let maxDuration: TimeInterval = 1800

    private(set) var until: Date?

    var isOn: Bool { until != nil }

    mutating func turnOn(now: Date, duration: TimeInterval = ObdWriteMode.defaultDuration) {
        let d = min(max(duration, 1), ObdWriteMode.maxDuration)
        until = now.addingTimeInterval(d)
    }

    mutating func turnOff() { until = nil }

    /// Active means on AND not yet past the deadline. Checked at the moment of
    /// every write, not only by a timer, so a missed timer cannot extend it.
    func active(now: Date) -> Bool {
        guard let until else { return false }
        return now < until
    }

    func remaining(now: Date) -> TimeInterval {
        guard let until else { return 0 }
        return max(0, until.timeIntervalSince(now))
    }

    /// Clears an expired deadline; returns true if it just expired.
    mutating func expireIfDue(now: Date) -> Bool {
        guard let until, now >= until else { return false }
        self.until = nil
        return true
    }

    /// "9:59" for the banner.
    static func countdown(_ t: TimeInterval) -> String {
        let s = Int(t.rounded(.up))
        return String(format: "%d:%02d", s / 60, s % 60)
    }
}

/*
 * ELM PROMPT FRAMING. BLE notifications arrive in pieces of up to the ATT
 * payload size (often 20 bytes); a response is complete when the adapter
 * prints its '>' prompt. Every chunk is passed on immediately (monitors stream
 * for minutes), and `ended` says whether this chunk carried the prompt. Bytes
 * after the prompt in the same chunk (there should be none: the adapter waits
 * for the next command) are dropped and counted rather than misattributed to
 * the next command.
 */
struct ObdPromptFramer {
    struct Chunk: Equatable { var text: String; var ended: Bool }

    private(set) var buffered = ""
    private(set) var droppedAfterPrompt = 0

    mutating func feed(_ data: Data) -> Chunk {
        // ELM output is ASCII; anything else is shown, not trusted (U+FFFD).
        var text = String(decoding: data, as: UTF8.self)
        // ELMs emit NUL padding on some firmware; never forward it.
        text = text.replacingOccurrences(of: "\u{0}", with: "")
        if let i = text.firstIndex(of: ">") {
            let head = String(text[...i])
            droppedAfterPrompt += text[text.index(after: i)...].utf8.count
            buffered += head
            let out = Chunk(text: head, ended: true)
            buffered = ""
            return out
        }
        buffered += text
        return Chunk(text: text, ended: false)
    }

    mutating func reset() { buffered = ""; droppedAfterPrompt = 0 }
}
