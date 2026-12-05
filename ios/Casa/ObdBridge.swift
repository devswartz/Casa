import Foundation
import UIKit

/*
 * THE OBD BRIDGE: OBDLink (BLE) <-> this phone <-> Casa (/api/v1/obd/phone)
 * <-> the shim on CT105 (tcp://127.0.0.1:35000). docs/obd-bridge.md has the
 * whole picture and the security model.
 *
 * The phone only ever ANSWERS. It never sends the adapter a command of its
 * own; every byte written to the OBDLink is a line that came from the server
 * as {"t":"cmd"} AND passed this phone's own gate (ObdGate) with this phone's
 * own write-mode state (ObdWriteMode). The one exception is the monitor
 * interrupt: a single space, sent only while a monitor command is in flight
 * (an ELM stops monitoring on any character; a space is ignored by an idle
 * ELM, where a bare CR would REPEAT the previous command).
 *
 * Write mode is switched on by a tap here and nowhere else. The server cannot
 * enable it (there is no such message), and it re-checks the state the phone
 * reports; the phone refuses on its own either way.
 *
 * Main thread only (BLE runs on the main queue; socket callbacks hop to it).
 */
final class ObdBridge: ObservableObject {
    static let shared = ObdBridge()

    enum Link: Equatable { case off, connecting, connected, failed(String) }

    struct LogLine: Identifiable, Equatable {
        enum Kind: String { case tx = "→", rx = "←", deny = "✕", info = "·" }
        let id: Int
        let at: Date
        let kind: Kind
        let text: String
    }

    @Published private(set) var enabled = UserDefaults.standard.bool(forKey: "casa.obd.enabled")
    @Published private(set) var link: Link = .off
    @Published private(set) var adapter: ObdBle.State = .idle
    @Published private(set) var devices: [ObdBle.Device] = []
    @Published private(set) var firmware: String?
    @Published private(set) var writeMode = ObdWriteMode()
    @Published private(set) var log: [LogLine] = []
    /// Ticks every second while write mode is on, so the countdown redraws.
    @Published private(set) var now = Date()

    let ble = ObdBle()
    private var gate = ObdGate()
    private var framer = ObdPromptFramer()
    private var socket: URLSessionWebSocketTask?
    private var session: URLSession?
    private var backoff: TimeInterval = 1
    private var reconnect: DispatchWorkItem?
    private var tick: Timer?
    private var lastModeReport = Date.distantPast
    private var logSeq = 0

    private struct InFlight { let id: Int; let line: String; let monitor: Bool; var timeout: DispatchWorkItem?; var response = "" }
    private var inflight: InFlight?

    static let commandTimeout: TimeInterval = 20

    private init() {
        ble.onState = { [weak self] s in self?.adapterChanged(s) }
        ble.onDevices = { [weak self] d in self?.devices = d }
        ble.onData = { [weak self] d in self?.adapterData(d) }
        ble.onLog = { [weak self] m in self?.note(.info, m) }
        NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            self?.backgrounded()
        }
    }

    // MARK: launch

    /// Called from didFinishLaunching. Creates the BLE central only if iOS is
    /// restoring it or the person left the bridge on, so a phone that never
    /// opened the OBD screen is never asked for Bluetooth.
    func launch(restoring: Bool) {
        guard restoring || enabled else { return }
        ble.resumeIfRemembered()
        if restoring { ble.start() }
        if enabled { openSocket() }
    }

    // MARK: user actions

    func setEnabled(_ on: Bool) {
        enabled = on
        UserDefaults.standard.set(on, forKey: "casa.obd.enabled")
        if on {
            ble.start()
            openSocket()
        } else {
            setWriteMode(false, why: "bridge turned off")
            closeSocket()
            link = .off
        }
    }

    func scan() { ble.scan() }
    func connect(_ id: UUID) { ble.connect(id) }
    func disconnectAdapter() { ble.disconnect() }

    /// Only ever called from the OBD screen's own toggle.
    func setWriteMode(_ on: Bool, why: String = "turned off in the app") {
        let was = writeMode.isOn
        if on {
            writeMode.turnOn(now: Date())
            note(.info, "WRITE MODE ON for \(ObdWriteMode.countdown(writeMode.remaining(now: Date())))")
            startTick()
        } else {
            writeMode.turnOff()
            if was { note(.info, "write mode off: \(why)") }
        }
        reportMode()
    }

    func clearLog() { log.removeAll() }

    // MARK: lifecycle

    private func backgrounded() {
        // Backgrounding ends write mode: nobody is looking at the banner.
        if writeMode.isOn { setWriteMode(false, why: "app went to the background") }
    }

    private func startTick() {
        tick?.invalidate()
        tick = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.onTick() }
    }

    private func onTick() {
        let t = Date()
        now = t
        if writeMode.expireIfDue(now: t) {
            note(.info, "write mode off: expired")
            reportMode()
        }
        if !writeMode.isOn { tick?.invalidate(); tick = nil; return }
        if t.timeIntervalSince(lastModeReport) >= 30 { reportMode() }
    }

    // MARK: adapter

    private func adapterChanged(_ s: ObdBle.State) {
        adapter = s
        switch s {
        case .ready:
            // NOT gate.reset(): the gate's raw-framing state (ATCAF0 sent
            // under write mode) belongs to the ADAPTER, which keeps it across
            // a BLE reconnect. Only ATZ/ATWS/ATD/ATCAF1 passing the gate clear
            // it, exactly as on the server (src/obd-bridge.ts).
            framer.reset()
            note(.info, "adapter ready: \(ble.peripheralName ?? "?")")
        case .idle, .off:
            if let f = inflight { finish(f.id, error: "adapter disconnected") }
            if writeMode.isOn { setWriteMode(false, why: "adapter disconnected") }
        default: break
        }
        reportAdapter()
    }

    private func adapterData(_ d: Data) {
        let chunk = framer.feed(d)
        guard var f = inflight else {
            if !chunk.text.isEmpty { note(.info, "unsolicited from adapter (dropped): \(chunk.text.debugDescription)") }
            return
        }
        f.response += chunk.text
        inflight = f
        send(["t": "rx", "id": f.id, "text": chunk.text, "end": chunk.ended])
        if chunk.ended {
            note(.rx, f.response.replacingOccurrences(of: "\r", with: " ⏎ "))
            // Learn the adapter's identity from the shim's own ATI/STI reads.
            if f.line == "STI" || f.line == "ATI" {
                let id = f.response.replacingOccurrences(of: f.line, with: "")
                    .components(separatedBy: CharacterSet(charactersIn: "\r\n>")).map { $0.trimmingCharacters(in: .whitespaces) }
                    .first { !$0.isEmpty && $0 != "?" }
                if let id, f.line == "STI" || firmware == nil { firmware = id; reportAdapter() }
            }
            f.timeout?.cancel()
            inflight = nil
        }
    }

    // MARK: commands from the server

    private func command(id: Int, line: String) {
        if inflight != nil { send(["t": "err", "id": id, "reason": "busy: one command at a time"]); return }
        guard ble.isReady else { send(["t": "err", "id": id, "reason": "no adapter connected to the phone"]); return }
        // THE PHONE'S OWN CHECK, with the phone's own write-mode state.
        let v = gate.check(line, writeActive: writeMode.active(now: Date()))
        guard v.ok else {
            note(.deny, "\(line) — \(v.reason)")
            send(["t": "err", "id": id, "reason": "phone refused: \(v.reason)"])
            return
        }
        let monitor = ObdRules.isMonitor(v.line)
        var f = InFlight(id: id, line: v.line, monitor: monitor)
        if !monitor {
            let w = DispatchWorkItem { [weak self] in self?.finish(id, error: "adapter did not answer within \(Int(Self.commandTimeout)) s") }
            f.timeout = w
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.commandTimeout, execute: w)
        }
        inflight = f
        framer.reset()
        note(.tx, v.cls == .write ? "\(v.line)  [WRITE]" : v.line)
        if !ble.send(v.line + "\r") { finish(id, error: "write to the adapter failed") }
    }

    private func interrupt(id: Int) {
        guard let f = inflight, f.id == id else { return }
        note(.info, "interrupt \(f.line)")
        _ = ble.send(" ")
    }

    private func finish(_ id: Int, error: String) {
        guard let f = inflight, f.id == id else { return }
        f.timeout?.cancel()
        inflight = nil
        note(.deny, "\(f.line) — \(error)")
        send(["t": "err", "id": id, "reason": error])
    }

    // MARK: server link

    private func socketURL() -> URL? {
        let origin = CollectorDefaults.origin ?? casaOrigin
        guard var c = URLComponents(string: origin) else { return nil }
        c.scheme = c.scheme == "http" ? "ws" : "wss"
        c.path = "/api/v1/obd/phone"
        return c.url
    }

    private func openSocket() {
        guard enabled, socket == nil else { return }
        reconnect?.cancel()
        guard let cred = CollectorCredential.load(), CollectorCredential.looksLikeCredential(cred) else {
            link = .failed("This iPhone has no Casa device credential yet. Open Casa's location settings once (it is minted there), then try again.")
            return
        }
        guard let url = socketURL() else { link = .failed("bad server address"); return }
        var req = URLRequest(url: url)
        req.setValue("Bearer " + cred, forHTTPHeaderField: "Authorization")
        let s = session ?? URLSession(configuration: .default)
        session = s
        let task = s.webSocketTask(with: req)
        socket = task
        link = .connecting
        task.resume()
        receive(task)
        // The socket reports itself open by the first frame (the server's
        // hello); adapter and mode are sent at once so the server never shows
        // stale state.
        reportAdapter(); reportMode()
    }

    private func closeSocket() {
        reconnect?.cancel()
        socket?.cancel(with: .normalClosure, reason: nil)
        socket = nil
        if let f = inflight { f.timeout?.cancel(); inflight = nil }
    }

    private func receive(_ task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            DispatchQueue.main.async {
                guard let self, self.socket === task else { return }
                switch result {
                case .failure(let e):
                    self.socketDropped(e.localizedDescription)
                case .success(let m):
                    if case .string(let s) = m { self.frame(s) }
                    self.receive(task)
                }
            }
        }
    }

    private func socketDropped(_ why: String) {
        socket = nil
        if let f = inflight { f.timeout?.cancel(); inflight = nil }
        // A server link drop ends write mode too: the server can no longer
        // see it, and it must not quietly survive a reconnect.
        if writeMode.isOn { setWriteMode(false, why: "server link dropped") }
        guard enabled else { link = .off; return }
        link = .failed("server link: \(why) — retrying in \(Int(backoff)) s")
        note(.info, "server link dropped: \(why)")
        let w = DispatchWorkItem { [weak self] in self?.openSocket() }
        reconnect = w
        DispatchQueue.main.asyncAfter(deadline: .now() + backoff, execute: w)
        backoff = min(backoff * 2, 30)
    }

    private func frame(_ s: String) {
        guard let data = s.data(using: .utf8),
              let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let t = o["t"] as? String else { note(.info, "unreadable frame from server (ignored)"); return }
        switch t {
        case "hello":
            link = .connected; backoff = 1
            note(.info, "server link up")
        case "cmd":
            guard let id = (o["id"] as? NSNumber)?.intValue, let line = o["line"] as? String else { return }
            command(id: id, line: line)
        case "interrupt":
            if let id = (o["id"] as? NSNumber)?.intValue { interrupt(id: id) }
        case "error":
            link = .failed(o["reason"] as? String ?? "server error")
        default:
            // Anything else — including any attempt to set write mode — is
            // ignored: there is no server-side switch for it.
            break
        }
    }

    private func send(_ o: [String: Any]) {
        guard let task = socket,
              let data = try? JSONSerialization.data(withJSONObject: o),
              let s = String(data: data, encoding: .utf8) else { return }
        task.send(.string(s)) { _ in }
    }

    private func reportAdapter() {
        let connected = ble.isReady
        var o: [String: Any] = ["t": "adapter", "connected": connected,
                                "name": NSNull(), "id": NSNull(), "firmware": NSNull()]
        if connected {
            o["name"] = ble.peripheralName ?? "adapter"
            o["id"] = ble.peripheralId?.uuidString ?? ""
        }
        if let firmware { o["firmware"] = firmware }
        send(o)
    }

    private func reportMode() {
        lastModeReport = Date()
        let rem = writeMode.remaining(now: Date())
        send(["t": "mode", "write": writeMode.active(now: Date()), "remainingMs": Int(rem * 1000)])
    }

    // MARK: log

    private func note(_ kind: LogLine.Kind, _ text: String) {
        logSeq += 1
        log.append(LogLine(id: logSeq, at: Date(), kind: kind, text: text))
        if log.count > 300 { log.removeFirst(log.count - 300) }
    }
}
