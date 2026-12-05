import SwiftUI

/*
 * The OBD screen: a sheet over the web shell, opened by casa://obd or by the
 * page's `casaObd` message (Lab → OBD). Small on purpose: connect the
 * adapter, turn the bridge on, watch the raw traffic, and — the only switch
 * that matters — write mode, with its countdown.
 */
struct ObdView: View {
    @ObservedObject var bridge = ObdBridge.shared
    @Environment(\.dismiss) private var dismiss
    @State private var settings = ObdBleSettings.load()
    @State private var confirmWrite = false

    var body: some View {
        NavigationStack {
            List {
                if bridge.writeMode.isOn { Section { ObdWriteBanner(bridge: bridge) } }
                Section("Bridge") {
                    Toggle("Relay to Casa", isOn: Binding(get: { bridge.enabled }, set: { bridge.setEnabled($0) }))
                    LabeledContent("Server", value: linkText)
                        .foregroundStyle(linkBad ? .red : .primary)
                    LabeledContent("Adapter", value: adapterText)
                    if let fw = bridge.firmware { LabeledContent("Firmware", value: fw) }
                }
                Section {
                    Toggle(isOn: Binding(get: { bridge.writeMode.isOn }, set: { on in
                        if on { confirmWrite = true } else { bridge.setWriteMode(false) }
                    })) {
                        VStack(alignment: .leading) {
                            Text("Write mode").foregroundStyle(.red)
                            Text(bridge.writeMode.isOn
                                 ? "Off in \(ObdWriteMode.countdown(bridge.writeMode.remaining(now: bridge.now)))"
                                 : "Off. Only read commands reach the car.")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .disabled(!bridge.enabled || !bridge.ble.isReady)
                } footer: {
                    Text("Lets CT105 send commands that can change the car (coding, routines, resets). It turns itself off after 10 minutes, when Casa leaves the screen, or when the adapter or server disconnects.")
                }
                Section("Adapters") {
                    Button("Scan for OBDLink adapters") { bridge.scan() }
                    if case .scanning = bridge.adapter { Text("Scanning…").foregroundStyle(.secondary) }
                    ForEach(bridge.devices) { d in
                        Button { bridge.connect(d.id) } label: {
                            HStack { Text(d.name); Spacer(); Text("\(d.rssi) dBm").font(.caption).foregroundStyle(.secondary) }
                        }
                    }
                    if bridge.ble.peripheralId != nil {
                        Button("Disconnect adapter", role: .destructive) { bridge.disconnectAdapter() }
                    }
                }
                Section {
                    ForEach(bridge.log.suffix(300).reversed()) { l in
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text(l.kind.rawValue).foregroundStyle(l.kind == .deny ? .red : .secondary)
                            Text(l.text).font(.system(.caption, design: .monospaced))
                                .foregroundStyle(l.kind == .deny ? .red : .primary)
                                .textSelection(.enabled)
                        }
                    }
                } header: {
                    HStack { Text("Raw log"); Spacer(); Button("Clear") { bridge.clearLog() }.font(.caption) }
                }
                Section {
                    TextField("Service UUID (blank = discover)", text: $settings.service)
                    TextField("Notify characteristic", text: $settings.notify)
                    TextField("Write characteristic", text: $settings.write)
                    Button("Save; applies on next connect") { settings.save() }
                } header: { Text("BLE layout (advanced)") } footer: {
                    Text("The OBDLink's BLE layout is discovered automatically and logged on connect. Pin it here only if discovery picks the wrong one.")
                }
                .textInputAutocapitalization(.characters).autocorrectionDisabled()
                .font(.system(.body, design: .monospaced))
            }
            .navigationTitle("OBD")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .alert("Turn on write mode?", isPresented: $confirmWrite) {
                Button("Cancel", role: .cancel) {}
                Button("On for 10 minutes", role: .destructive) { bridge.setWriteMode(true) }
            } message: {
                Text("Commands from CT105 that can change the car's modules will be sent to it. Do this only parked, engine off unless the procedure says otherwise.")
            }
        }
    }

    private var linkBad: Bool { if case .failed = bridge.link { return true } else { return false } }
    private var linkText: String {
        switch bridge.link {
        case .off: return "Off"
        case .connecting: return "Connecting…"
        case .connected: return "Connected"
        case .failed(let why): return why
        }
    }
    private var adapterText: String {
        switch bridge.adapter {
        case .off(let why): return why
        case .idle: return "Not connected"
        case .scanning: return "Scanning…"
        case .connecting(let n): return "Connecting to \(n)…"
        case .discovering(let n): return "Setting up \(n)…"
        case .ready(let n): return n
        }
    }
}

/// The red bar shown while write mode is on: in the OBD sheet and over the
/// whole app (CasaApp's ShellLayout). Tapping it turns write mode off.
struct ObdWriteBanner: View {
    @ObservedObject var bridge: ObdBridge

    var body: some View {
        Button { bridge.setWriteMode(false) } label: {
            HStack {
                Image(systemName: "exclamationmark.triangle.fill")
                Text("OBD WRITE MODE · \(ObdWriteMode.countdown(bridge.writeMode.remaining(now: bridge.now)))")
                    .font(.system(.subheadline, design: .monospaced).weight(.bold))
                Spacer()
                Text("Turn off").font(.caption.weight(.semibold))
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 12).padding(.vertical, 8)
            .frame(maxWidth: .infinity)
            .background(Color.red)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("OBD write mode is on. Tap to turn it off.")
    }
}
