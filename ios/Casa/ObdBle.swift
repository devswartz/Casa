import CoreBluetooth
import Foundation

/*
 * THE OBDLINK OVER BLUETOOTH LOW ENERGY (CoreBluetooth central).
 *
 * Why BLE: iOS gives third-party apps no Bluetooth Classic serial (SPP). A
 * Classic accessory is reachable only through ExternalAccessory, and only if
 * it is MFi-certified AND its maker has registered this app's bundle id for
 * its protocol string — which no OBDLink owner can arrange. So the bridge
 * talks BLE GATT and nothing else.
 *
 * ── UNVERIFIED, READ THIS BEFORE THE FIRST TEST ──────────────────────────
 * The GATT layout of the OBDLink MX+ is NOT confirmed from documentation.
 * OBDScan's published material describes the OBDLink CX as BLE and the MX+
 * as Bluetooth (with iOS support through Apple's MFi program); whether the
 * MX+ ALSO advertises a BLE UART service has not been checked on the real
 * adapter. If it advertises none, this file cannot reach it and the bridge
 * needs either a BLE adapter (OBDLink CX) or an ExternalAccessory build that
 * OBDLink would have to whitelist. First test: open the OBD screen with the
 * adapter plugged in and powered, and look at what the scan lists (it shows
 * every device whose name starts "OBDLink", plus any advertising a known
 * UART service), or check with a generic BLE scanner app.
 *
 * Because of that, nothing here hard-codes one layout:
 *   · scanning matches the name prefix "OBDLink" OR a known UART-style
 *     service (FFF0, FFE0, 18F0, Nordic UART 6E400001-…);
 *   · after connecting, if the settings name explicit service/notify/write
 *     UUIDs, exactly those are used; otherwise it DISCOVERS: inside any
 *     non-standard service, the first characteristic that notifies and the
 *     first that accepts writes (preferring a pair in the same service);
 *   · the choice it made is logged, so the first real connection tells us
 *     the layout and it can be pinned in the OBD settings.
 * ──────────────────────────────────────────────────────────────────────────
 *
 * Everything runs on the main queue, so the bridge (ObdBridge) and SwiftUI
 * see one thread.
 */

struct ObdBleSettings: Equatable {
    var service: String = ""
    var notify: String = ""
    var write: String = ""

    private static let d = UserDefaults.standard
    static func load() -> ObdBleSettings {
        ObdBleSettings(service: d.string(forKey: "casa.obd.service") ?? "",
                       notify: d.string(forKey: "casa.obd.notify") ?? "",
                       write: d.string(forKey: "casa.obd.write") ?? "")
    }
    func save() {
        Self.d.set(service.trimmingCharacters(in: .whitespaces), forKey: "casa.obd.service")
        Self.d.set(notify.trimmingCharacters(in: .whitespaces), forKey: "casa.obd.notify")
        Self.d.set(write.trimmingCharacters(in: .whitespaces), forKey: "casa.obd.write")
    }

    /// nil for empty or malformed (CBUUID(string:) traps on bad input).
    static func uuid(_ s: String) -> CBUUID? {
        let t = s.trimmingCharacters(in: .whitespaces).uppercased()
        let short = t.range(of: "^[0-9A-F]{4}$", options: .regularExpression) != nil
        let long = t.range(of: "^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$", options: .regularExpression) != nil
        return (short || long) ? CBUUID(string: t) : nil
    }
}

final class ObdBle: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate {
    enum State: Equatable {
        case off(String)          // Bluetooth off / unauthorised / unsupported, with why
        case idle
        case scanning
        case connecting(String)
        case discovering(String)
        case ready(String)        // name
    }

    struct Device: Identifiable, Equatable {
        let id: UUID
        var name: String
        var rssi: Int
    }

    static let restoreId = "casa.obd"
    static let namePrefix = "OBDLink"
    /// UART-style services seen on ELM327/STN BLE adapters. Candidates, not facts.
    static let knownServices: [CBUUID] = ["FFF0", "FFE0", "18F0", "6E400001-B5A3-F393-E0A9-E50E24DCCA9E"].map { CBUUID(string: $0) }
    /// GATT services every peripheral has that never carry the UART.
    private static let standard: Set<CBUUID> = Set(["1800", "1801", "180A", "180F", "FE59"].map { CBUUID(string: $0) })

    private static let lastKey = "casa.obd.lastPeripheral"
    static var lastPeripheral: UUID? {
        get { UserDefaults.standard.string(forKey: lastKey).flatMap(UUID.init(uuidString:)) }
        set { UserDefaults.standard.set(newValue?.uuidString, forKey: lastKey) }
    }

    // Callbacks into the bridge; all called on the main queue.
    var onState: ((State) -> Void)?
    var onDevices: (([Device]) -> Void)?
    var onData: ((Data) -> Void)?
    var onLog: ((String) -> Void)?

    private(set) var state: State = .idle { didSet { if state != oldValue { onState?(state) } } }
    private var central: CBCentralManager?
    private var peripheral: CBPeripheral?
    private var notifyChar: CBCharacteristic?
    private var writeChar: CBCharacteristic?
    private var found: [UUID: (CBPeripheral, Device)] = [:]
    private var pending: [Data] = []
    private var awaitingWriteAck = false
    /// The person asked to be connected; drops are then retried.
    private var wantConnected = false

    var isReady: Bool { if case .ready = state { return true } else { return false } }
    var peripheralId: UUID? { peripheral?.identifier }
    var peripheralName: String? { peripheral?.name }

    /// Creating the central is what asks for Bluetooth permission, so it is
    /// done only when the OBD bridge is used — or when iOS relaunches the app
    /// to restore it (AppDelegate passes the restore identifier through).
    func start() {
        guard central == nil else { return }
        central = CBCentralManager(delegate: self, queue: .main, options: [
            CBCentralManagerOptionRestoreIdentifierKey: Self.restoreId,
            CBCentralManagerOptionShowPowerAlertKey: true,
        ])
    }

    func scan() {
        start()
        guard let central, central.state == .poweredOn else { return }
        found.removeAll(); onDevices?([])
        // No service filter: the MX+'s advertised services are unknown (see
        // the header), so matching is by name OR known service, below.
        // Foreground only; a background scan needs a service list.
        central.scanForPeripherals(withServices: nil, options: [CBCentralManagerScanOptionAllowDuplicatesKey: false])
        state = .scanning
        DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in
            guard let self, self.state == .scanning else { return }
            self.central?.stopScan(); self.state = .idle
        }
    }

    func connect(_ id: UUID) {
        start()
        guard let central else { return }
        central.stopScan()
        wantConnected = true
        let p = found[id]?.0 ?? central.retrievePeripherals(withIdentifiers: [id]).first
        guard let p else { onLog?("adapter \(id) is not known to iOS any more; scan again"); state = .idle; return }
        attach(p)
        Self.lastPeripheral = id
        state = .connecting(p.name ?? "adapter")
        // A pending connect never times out: if the adapter is out of range it
        // completes whenever it comes back, including in the background.
        central.connect(p, options: nil)
    }

    func disconnect() {
        wantConnected = false
        if let p = peripheral { central?.cancelPeripheralConnection(p) }
        clearLink()
        state = .idle
    }

    /// Writes ASCII to the adapter in chunks no larger than the link allows.
    func send(_ text: String) -> Bool {
        guard isReady, let p = peripheral, let c = writeChar, let data = text.data(using: .ascii) else { return false }
        let type: CBCharacteristicWriteType = c.properties.contains(.writeWithoutResponse) ? .withoutResponse : .withResponse
        let mtu = max(20, p.maximumWriteValueLength(for: type))
        var i = 0
        while i < data.count {
            pending.append(data.subdata(in: i..<min(i + mtu, data.count)))
            i += mtu
        }
        pump()
        return true
    }

    private func pump() {
        guard let p = peripheral, let c = writeChar else { pending.removeAll(); return }
        if c.properties.contains(.writeWithoutResponse) {
            while !pending.isEmpty && p.canSendWriteWithoutResponse {
                p.writeValue(pending.removeFirst(), for: c, type: .withoutResponse)
            }
        } else if !awaitingWriteAck, !pending.isEmpty {
            awaitingWriteAck = true
            p.writeValue(pending.removeFirst(), for: c, type: .withResponse)
        }
    }

    private func attach(_ p: CBPeripheral) {
        peripheral = p
        p.delegate = self
    }

    private func clearLink() {
        notifyChar = nil; writeChar = nil; pending.removeAll(); awaitingWriteAck = false
    }

    // MARK: CBCentralManagerDelegate

    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        switch central.state {
        case .poweredOn:
            if case .off = state { state = .idle }
            // Restored or remembered: reconnect without a scan.
            if let p = peripheral, p.state != .connected { wantConnected = true; state = .connecting(p.name ?? "adapter"); central.connect(p) }
            else if peripheral == nil, wantConnected, let id = Self.lastPeripheral { connect(id) }
        case .poweredOff: clearLink(); state = .off("Bluetooth is off")
        case .unauthorized: state = .off("Bluetooth permission is off for Casa (Settings → Casa → Bluetooth)")
        case .unsupported: state = .off("This device has no Bluetooth LE")
        case .resetting: clearLink(); state = .off("Bluetooth is resetting")
        default: state = .off("Bluetooth state unknown")
        }
    }

    func centralManager(_ central: CBCentralManager, willRestoreState dict: [String: Any]) {
        if let ps = dict[CBCentralManagerRestoredStatePeripheralsKey] as? [CBPeripheral], let p = ps.first {
            attach(p)
            wantConnected = true
            onLog?("restored by iOS: \(p.name ?? p.identifier.uuidString)")
        }
    }

    /// Opt-in reconnect at launch: only if the person had connected before.
    func resumeIfRemembered() {
        guard Self.lastPeripheral != nil else { return }
        wantConnected = true
        start()
    }

    func centralManager(_ central: CBCentralManager, didDiscover p: CBPeripheral,
                        advertisementData: [String: Any], rssi RSSI: NSNumber) {
        let name = (advertisementData[CBAdvertisementDataLocalNameKey] as? String) ?? p.name ?? ""
        let services = (advertisementData[CBAdvertisementDataServiceUUIDsKey] as? [CBUUID]) ?? []
        guard name.hasPrefix(Self.namePrefix) || services.contains(where: { Self.knownServices.contains($0) }) else { return }
        found[p.identifier] = (p, Device(id: p.identifier, name: name.isEmpty ? "Unnamed adapter" : name, rssi: RSSI.intValue))
        onDevices?(found.values.map { $0.1 }.sorted { $0.rssi > $1.rssi })
    }

    func centralManager(_ central: CBCentralManager, didConnect p: CBPeripheral) {
        attach(p)
        state = .discovering(p.name ?? "adapter")
        let s = ObdBleSettings.load()
        p.discoverServices(ObdBleSettings.uuid(s.service).map { [$0] })
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect p: CBPeripheral, error: Error?) {
        onLog?("connect failed: \(error?.localizedDescription ?? "unknown")")
        clearLink(); state = .idle
        retryLater(p)
    }

    func centralManager(_ central: CBCentralManager, didDisconnectPeripheral p: CBPeripheral, error: Error?) {
        onLog?("adapter disconnected\(error.map { ": \($0.localizedDescription)" } ?? "")")
        clearLink(); state = .idle
        retryLater(p)
    }

    private func retryLater(_ p: CBPeripheral) {
        guard wantConnected else { return }
        state = .connecting(p.name ?? "adapter")
        central?.connect(p) // pending until it is back in range
    }

    // MARK: CBPeripheralDelegate

    func peripheral(_ p: CBPeripheral, didDiscoverServices error: Error?) {
        if let error { fail("service discovery failed: \(error.localizedDescription)"); return }
        let candidates = (p.services ?? []).filter { !Self.standard.contains($0.uuid) }
        if candidates.isEmpty { fail("the adapter offers no UART-style BLE service"); return }
        for s in candidates { p.discoverCharacteristics(nil, for: s) }
    }

    func peripheral(_ p: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        if let error { onLog?("characteristics of \(service.uuid): \(error.localizedDescription)"); return }
        guard notifyChar == nil || writeChar == nil else { return }
        let s = ObdBleSettings.load()
        let chars = service.characteristics ?? []
        let wantN = ObdBleSettings.uuid(s.notify), wantW = ObdBleSettings.uuid(s.write)
        let n = chars.first { c in wantN.map { c.uuid == $0 } ?? (c.properties.contains(.notify) || c.properties.contains(.indicate)) }
        let w = chars.first { c in wantW.map { c.uuid == $0 } ?? (c.properties.contains(.write) || c.properties.contains(.writeWithoutResponse)) }
        // Prefer a pair from ONE service; take halves from different services only if configured.
        if let n, let w {
            notifyChar = n; writeChar = w
        } else if wantN != nil || wantW != nil {
            if notifyChar == nil, let n { notifyChar = n }
            if writeChar == nil, let w { writeChar = w }
        }
        guard let n = notifyChar, let w = writeChar else { return }
        onLog?("using service \(service.uuid) notify \(n.uuid) write \(w.uuid) (\(w.properties.contains(.writeWithoutResponse) ? "without" : "with") response), max write \(p.maximumWriteValueLength(for: .withoutResponse)) B")
        p.setNotifyValue(true, for: n)
    }

    func peripheral(_ p: CBPeripheral, didUpdateNotificationStateFor c: CBCharacteristic, error: Error?) {
        guard c == notifyChar else { return }
        if let error { fail("could not subscribe to \(c.uuid): \(error.localizedDescription)"); return }
        state = .ready(p.name ?? "adapter")
    }

    func peripheral(_ p: CBPeripheral, didUpdateValueFor c: CBCharacteristic, error: Error?) {
        guard c == notifyChar, error == nil, let v = c.value, !v.isEmpty else { return }
        onData?(v)
    }

    func peripheral(_ p: CBPeripheral, didWriteValueFor c: CBCharacteristic, error: Error?) {
        awaitingWriteAck = false
        if let error { onLog?("write failed: \(error.localizedDescription)"); pending.removeAll(); return }
        pump()
    }

    func peripheralIsReady(toSendWriteWithoutResponse p: CBPeripheral) { pump() }

    private func fail(_ why: String) {
        onLog?(why)
        // Visible, and the link is dropped rather than half-used.
        wantConnected = false
        if let p = peripheral { central?.cancelPeripheralConnection(p) }
        clearLink()
        state = .off(why)
    }
}
