> **PARKED 2026-12-05.** Devon's OBD adapter has no Bluetooth LE, so the app cannot connect. The code was
> removed from the product in commit `57cda61` (the OBD commits were 2c09ad3..fddf6eb, merge aa152c5, Dockerfile fix
> 3d3af29). Recover with `git revert 57cda61` (or `git show <sha>:path` from history). Everything below
> describes the removed code; `/api/v1/obd/*` now returns 404.

# OBD bridge: the truck's OBD-II adapter, reachable from CT105 through the phone

Built 2026-12-05 for Devon's request via the Silverado Link manager. Design input:
`/home/agent/Silverado/tools/README.md` §3 and `tools/elm_probe.py` (the allowlist
reference). Status: server, shim, simulator, web page and tests done and green on
Linux; **the iOS half is written but has never been compiled or run** (no Xcode
here), and **the adapter's BLE layout is unverified** (see "Open risk" first).

## Open risk: read this first

**The OBDLink MX+ may not speak BLE at all.** iOS gives apps no Bluetooth Classic
serial port (SPP). OBDLink sells the **CX** as its BLE adapter; the **MX+** is
Bluetooth Classic and reaches iPhones through Apple's MFi program (ExternalAccessory,
which needs OBDLink to register Casa's bundle id: not something we can arrange).
Neither the worker nor I could confirm from documentation whether the MX+ also
advertises a BLE GATT UART service. The Silverado README assumes it does.

Before the first TestFlight build is planned around this: with the adapter
plugged in and awake, run a generic BLE scanner on the iPhone (e.g. nRF Connect)
and look for an "OBDLink…" device and its services. If there is none, the iOS side
needs a BLE adapter (OBDLink CX) or nothing; the server, shim and tests are
adapter-agnostic and stay valid.

## Architecture

```
 CT105                               CT117 (casa)                     Devon's iPhone            truck
 ─────                               ────────────                     ──────────────            ─────
 elm_probe.py ─┐                                                       Casa app
 python-OBD  ──┼─ tcp 127.0.0.1:35000  wss /api/v1/obd/shim            ObdBridge.swift
 socat / pty ──┘   (or obd-pty.py)  ─────────────────────▶ ObdBridge ◀──── wss /api/v1/obd/phone
               scripts/obd-shim.mjs   Bearer CASA_OBD_SHIM_TOKEN   (src/obd-bridge.ts)  Bearer device cred
                 ELM framing,                              GATE #1          │  GATE #2 (ObdGate.swift)
                 traffic log                               (obd-gate.ts)    │  own write-mode toggle
                 /home/agent/Silverado/logs/obd-*.log      one phone,       │  CoreBluetooth ── BLE ──▶ OBDLink
                                                           one shim,        │                           (STN2255)
                                                           1 cmd in flight  │
                                       GET /api/v1/obd/status ──▶ web Lab → OBD (read-only, red banner)
```

One command line travels shim → server (gate #1) → phone (gate #2) → adapter;
the adapter's raw text (its echo, CRs and the `>` prompt) streams back verbatim.
The phone only ever answers; it never originates a command to the adapter.

### Wire protocol (JSON text frames)

| From → to | Frame | Meaning |
|---|---|---|
| shim → server | `{t:"cmd", id, line}` | one command line from the TCP client |
| shim → server | `{t:"interrupt", id}` | a byte arrived while busy (ELM abort; stops ATMA/STM) |
| server → shim | `{t:"rx", id, text, end}` | adapter output, verbatim; `end` on the chunk with `>` |
| server → shim | `{t:"deny", id, cls, reason}` | refused by the server gate |
| server → shim | `{t:"err", id, reason}` | no phone / no adapter / busy / timeout / phone refused |
| server → shim | `{t:"status", phone, adapter, write}` | on every change |
| server → phone | `{t:"hello", maxLine}` / `{t:"cmd", id, line}` / `{t:"interrupt", id}` | |
| phone → server | `{t:"adapter", connected, name, id, firmware}` | BLE state |
| phone → server | `{t:"mode", write, remainingMs}` | write-mode toggle state, every change and every 30 s while on |
| phone → server | `{t:"rx", id, text, end}` / `{t:"err", id, reason}` | |

## Security model

Defence in depth, each layer sufficient on its own for "read-only by default":

1. **Server gate** (`src/obd-gate.ts`, applied in `src/obd-bridge.ts`): every line
   from the shim is split on CR/LF (a frame carrying more than one command is
   refused whole), length-limited (96 chars), charset-limited (`A-Z 0-9 space @ : ,`;
   anything else is refused, not stripped: the ELM ignores control characters, so
   stripping would validate a different string from the one executed), normalised
   the way the ELM does (spaces dropped, upper case) and classified. The
   **normalised** line is what is forwarded, so the adapter runs exactly the
   validated string. Rate limit 10/s (burst 20); one command in flight; 25 s timeout.
2. **Phone gate** (`ios/Casa/ObdGate.swift`): the same rules, line for line, with the
   phone's **own** write-mode state. A wrong server cannot make the phone write.
3. **Write mode lives only on the phone.** Devon flips it in the OBD screen
   (confirmation dialog), default 10 minutes, red banner over the whole app while
   on, countdown. Off on expiry, on the app leaving the foreground, on adapter or
   server-link loss. The phone reports `{t:"mode"}`; the server re-checks: write
   lines pass only while the last report said on **and** its deadline (server
   clock, capped at 30 min) has not passed. There is **no API** that sets write
   mode, the shim's socket cannot send a mode frame, and the web page has no
   control for it. Phone disconnect = write mode off.
4. **Never-class commands** are refused even in write mode: anything that would cut
   the bridge or rewrite the adapter's persistent config (`ATPP…`, `ATBRD/ATBRT`,
   `ATLP`, `ATSD`, `ATCV`, `STSBR/STBR/STWBR`, `STSL…`).
5. **Adapter state that changes meaning**: `ATCAF0` (CAN auto-formatting off) turns
   a data line into a raw frame whose first byte is a PCI, so `02 10 03` would be a
   diagnostic-session request dressed as a Mode 02 read. `ATCAF0` is write-class,
   and once it has passed, both gates refuse **every** data line in read-only mode
   until `ATCAF1`, `ATZ`, `ATWS` or `ATD` passes. That state lives as long as the
   server process / the app (not per link), because the adapter keeps it across a
   reconnect.
6. **Empty lines** are never forwarded (an empty CR makes an ELM repeat the previous
   command, which might have been a write). The shim answers them with a bare `>`.
7. **No remote allowlist changes**: the lists are code, in two places, tied together
   by one shared vector file (`test/fixtures/obd-gate-vectors.json`, copied to
   `ios/CasaTests/`; the Swift check fails if the copies differ).
8. **Auth**: phone side is an **admin** cookie session or an admin's device
   credential (`casa1.…`; `GET /api/v1/obd/phone` added to `devicecreds.ts`
   ALLOWED with its blast radius written down). Shim side is
   `CASA_OBD_SHIM_TOKEN` (≥ 32 chars, compared in constant time). Without the token
   the feature is off: every `/api/v1/obd/*` is 404, logged once at start. Always
   off in the demo/fixture process. One phone and one shim at a time; a newer
   connection replaces the older (logged), so a reconnect after a network drop is
   not locked out.
9. **Logs**: the server keeps the last 200 lines in memory (for the status page) and
   writes refusals and write-mode changes to its log; connections and write-mode
   changes go to the audit log. No token is ever logged. The shim logs everything.

### The allowlist and how it maps to elm_probe.py

| | elm_probe.py | bridge (read-only default) |
|---|---|---|
| AT/ST | `AT_ALLOW` (13 commands) | all 13, plus identification/format/protocol/timing/receive-filter commands: `ATWS ATD AT@1 AT@2 ATE1 ATL1 ATS1 ATSPx ATTPx ATSTxx ATSH<3/6/8 hex> ATCRA ATCF ATCM ATCAF1 ATCFC1 ATAL ATNL ATATx ATR0/1 ATCS ATRD ATKW ATD0/1 ATCSM1 ATIB ATIIA ATTA ATSR ATSI ATFI ATIGN ATBD ATM0 ATJE ATJS`, `STSN STMFR STPRS STPO STPC STPn` |
| Monitors | `ATMA` refused (self-test) | **allowed**: `ATMA ATMR ATMT ATMP ATDM1 STM STMA` (listen-only; the ELM default is silent monitoring, `ATCSM0` is write-class). This is the one deliberate widening of elm_probe's own refusals, per Devon's brief. |
| STN filters | not listed | pass/block filters and clears (`STFAP/STFPA`, `STFAB/STFBA`, `STFCP/STFPC`, `STFCB/STFBC`, `STFAC`) allowed: receive-side only. **Flow-control filters** (`STFAFC/STFFCA`) are write-class: they make the adapter transmit frames with our bytes. |
| Mode 01 | `01xx` | `01` + 1-6 PIDs, optional response-count nibble |
| Mode 09 | `0900`, `0902` | `09xx` |
| Mode 02/03/06/07/0A | refused | allowed (freeze frame, DTCs, monitor results, pending/permanent DTCs) |
| 22 | in `BLOCKED_PREFIX` | **allowed** (UDS ReadDataByIdentifier, 1-4 DIDs): Devon's brief names it a read |
| 1A | not allowed | allowed (KWP2000 readEcuIdentification) |
| 04, 08, 10, 11, 14, 23, 27, 28, 2E, 2F, 31, 34-36, 3D, 3E, 85, AE | refused | write-class (refused unless write mode) |
| Anything else hex, any other AT/ST, `STPX`, `ATWM`, `ATFC…`, `ATCAF0`, `ATCFC0` | refused | write-class |
| `0100;2E`, `0x0100`, tabs, NULs, unicode | refused | invalid (always refused) |

`test/obd-bridge.test.mjs` asserts that every command elm_probe allows is read-class
and every prefix it blocks stays refused (22 excepted, by design).

## Running it

### Server (CT117)

Set on the box only (`/opt/casa/.env`), then deploy/restart as usual:

```
CASA_OBD_SHIM_TOKEN=<openssl rand -hex 32>
```

`GET /api/v1/obd/status` (admin) answers; Lab shows a quiet **OBD** link.

### Shim (CT105)

Token in a file readable only by `agent`, e.g. `~/.config/casa/obd-shim.token` (mode 600):

```
node /home/agent/casa/scripts/obd-shim.mjs --token-file ~/.config/casa/obd-shim.token
#   --url https://home.devswartz.com   --listen 127.0.0.1:35000   --log-dir /home/agent/Silverado/logs
```

Logs: `/home/agent/Silverado/logs/obd-YYYYMMDD-HHMMSS.log`, one file at shim start and
a new one per TCP client session. Tab-separated: ISO time, direction (`TCP>` `RX`
`DENY` `ERR` `INFO`), verdict (`-`, `allowed`, `denied:<class>`, `denied:phone`,
`error`, `local`), then the text JSON-quoted. Reconnects to Casa with backoff (1 s
doubling to 30 s, jittered). One TCP client at a time.

Tools:

- **elm_probe.py** opens a device path with `serial.Serial(port)`, which does **not**
  understand `socket://` (the Silverado README says it does; it does not). Give it a pty:
  ```
  python3 /home/agent/casa/scripts/obd-pty.py --link /tmp/obdlink &
  .venv/bin/python tools/elm_probe.py /tmp/obdlink
  ```
  (equivalent to `socat pty,link=/tmp/obdlink,raw,echo=0 tcp:127.0.0.1:35000`; socat
  is not installed on CT105).
- pyserial code using `serial.serial_for_url("socket://127.0.0.1:35000")` and python-OBD
  (`obd.OBD("socket://127.0.0.1:35000")`) can use the TCP port directly.
- python-can has no ELM327 interface; for ISO-TP over the ELM use the pty with an
  ELM-aware library, or send `ATSH`/`22…` lines directly (reads are allowed).

systemd user unit example (`~/.config/systemd/user/obd-shim.service`):

```
[Unit]
Description=Casa OBD shim (OBDLink via the phone, as tcp://127.0.0.1:35000)
After=network-online.target

[Service]
ExecStart=/usr/bin/node /home/agent/casa/scripts/obd-shim.mjs --token-file %h/.config/casa/obd-shim.token
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

`systemctl --user daemon-reload && systemctl --user enable --now obd-shim` (needs
`loginctl enable-linger agent` for it to run without a login session).

### Phone

Lab → OBD → "Open the OBD screen" (in the app; `casa://obd` or the `casaObd`
message handler). Pick the adapter, turn the bridge on. Write mode is a separate
toggle on that screen.

### Simulator (no hardware)

`tools/obd-sim/elm-sim.mjs` (ELM327/STN text, 20-byte chunks, echo/linefeed/header
state, monitors, empty-line repeat, records every executed command) and
`tools/obd-sim/fake-phone.mjs` (the app's job in Node, with its own gate and toggle).
The fake phone can be pointed at a dev server:
`CASA_DEVICE_CRED=casa1.… node tools/obd-sim/fake-phone.mjs ws://127.0.0.1:8080/api/v1/obd/phone`.

## Tests

- `test/obd-bridge.test.mjs`: the shared vector table (126 cases, 5 stateful
  sequences, splitting), elm_probe parity, token checks, and the whole chain
  (TCP client ↔ real shim process ↔ bridge ↔ fake phone ↔ simulator): reads with
  ELM framing and echo, writes refused and never reaching the adapter,
  concatenation, empty lines, write mode from the phone only, expiry, the 30-min
  cap, the phone refusing when the server says yes, ATCAF0 raw-framing evasion,
  monitor + interrupt, the log file contents (and no token), bad shim token, and
  **elm_probe.py run unmodified** through `obd-pty.py` against the simulator
  (skipped where `/home/agent/Silverado/.venv` does not exist).
- `test/obd-view.test.mjs`: the web page.
- `bash tools/obd-sim/swift-gate-check.sh`: compiles `ios/Casa/ObdGate.swift` with
  Linux swiftc and runs it against the same vectors (plus write mode, the prompt
  framer, monitor detection) — 161 checks.
- `ios/CasaTests/ObdGateTests.swift`: the same, as XCTests in CI.

## TestFlight test plan (real adapter, **no vehicle controls**)

Prerequisite: the BLE check in "Open risk". Write mode stays **off** for the whole
first test; nothing outside the read-only list is sent.

1. Server: set `CASA_OBD_SHIM_TOKEN`, deploy; Lab shows OBD; status says phone/shim
   not connected.
2. Shim on CT105 started; status shows shim connected.
3. Phone, adapter plugged in, ignition **off** (or accessory): OBD screen lists the
   adapter; connect; the log shows which service/characteristics were chosen; note
   them (pin them in settings if discovery picked wrong).
4. Bridge on: status shows phone + adapter connected.
5. On CT105: `obd-pty.py` + `elm_probe.py /tmp/obdlink` (adapter-only commands first:
   ATZ, ATI, STI, STDI, ATRV). Expect the STN2255 identification and battery voltage.
6. Ignition on, engine off: `0100`, the PID walk, `0902` VIN.
7. Negative checks with write mode off: send `2EF190`, `1003`, `04` from the TCP port
   by hand: each must come back `CASA DENIED`, appear as DENY in the shim log and on
   the Lab page, and never reach the phone's adapter log.
8. Background the app: the bridge link should report the adapter/phone state honestly
   (iOS may suspend it); bring it back and repeat a read.
9. Do **not** enable write mode in this test.

## Devon's checklist (his steps)

- [ ] Confirm the MX+ shows up over BLE (scanner app) — or decide on a BLE adapter.
- [ ] Create `CASA_OBD_SHIM_TOKEN` on CT117 and the shim's token file on CT105
      (credential step: his, or the manager's with his OK).
- [ ] Approve the Bluetooth permission prompt on first use of the OBD screen.
- [ ] App Store Connect → App Privacy: add the vehicle-diagnostics row
      (`docs/app-store-privacy.md`).
- [ ] A first build with widgets still needs the pending Apple portal steps
      (`docs/ios-bundle.md`); the widget-less variant does not.
- [ ] Any test with write mode on: his decision, on the phone, later.
