# Waking homepc (Devon's Home PC)

homepc is woken with **Wi-Fi Wake-on-LAN from S3 sleep**. This is already
built into casa and was live-tested on 2026-12-01; nothing new is needed.

| | |
|---|---|
| NIC | Intel AX211 Wi-Fi, MAC `08:B4:D2:EC:4F:28` (the two wired NICs may wake it but are unplugged) |
| Address | DHCP. Seen at `192.168.12.179` (2026-12-01) and **`192.168.12.122` (2026-12-06)**; Tailscale `100.95.55.91` (down while asleep) |
| Wakes from | SLEEP (S3) only: not hibernate, not shutdown (Wi-Fi cannot; see below) |
| Sleep setting | AC: never; battery: 25 min (left as Devon set it) |
| Time to wake | ping in ~5–15 s, casa runner online a few seconds after Wi-Fi reconnects |

## Ways to wake it

1. **casa** (preferred): the Wake button (Usage → Machines), or
   `POST /api/v1/claude/runners/homepc/wake` (admin). casa asks the waker
   runner (ct105, always on, on the LAN) to send the magic packet: op `wake`
   (`runner/src/wake.mjs`), 6×`FF` + MAC×16 as UDP to `192.168.12.255`,
   `255.255.255.255` and the directed IP, ports 9 and 7. Configured in
   `/opt/casa/.env`: `CASA_CLAUDE_WAKE=homepc:08B4D2EC4F28:192.168.12.255:<directed ip>:ct105`
   (`runner/README.md` "Waking a sleeping machine"). A chat started or a
   message sent to homepc while it is asleep wakes it automatically.
2. **Any manager or worker: `mcp__casa__wake_pc {machine: "homepc", wait_s?}`**
   (runner/src/wakepc.mjs -> `POST /api/v1/claude/agent/wake` and `/wake/status`,
   src/wake-agent.ts). Same path as the button; waits up to 300 s by default
   (max 600), re-sends the packet at 30 s and 90 s while nothing answers, and
   returns *already up* / *woke in N s* with timed steps (packet sent -> OS
   answers on the LAN -> runner connected -> ComfyUI up) / *not reachable*
   with the reason (see "Telling the failures apart").
3. **The image generator**: `wake: true` on `generate_image` / `comfy_run`
   uses path 1, then waits up to 5 min in the background job. The harness
   (`harness_run` / `harness_script` `wake: true`) waits only 90 s because
   it holds the agent's HTTP request open: wake with `wake_pc` first.
4. **From CT105**: `scripts/wake-homepc [--wait 90]` (path 1 with Devon's
   unattended sign-in, then waits for the runner; exit 1 with the reason if it
   does not come back).
5. **Without casa**, from any LAN host: `ssh root@192.168.12.50 python3 /root/wake_pc.py`,
   or a UDP broadcast of `b"\xff"*6 + bytes.fromhex("08B4D2EC4F28")*16` to
   `192.168.12.255:9`. The packet must come from the LAN (Tailscale is down
   while the PC sleeps).

## Address (2026-12-09)

homepc's Wi-Fi address changed from .179 to **.122** (DHCP);
`CASA_CLAUDE_WAKE` on CT117 names .122 now. A DHCP reservation for
`08:B4:D2:EC:4F:28` on the router would stop it drifting again (the
broadcasts reach the PC either way; the directed packet and the LAN probe
need the right address).

## Telling the failures apart (wake_pc, the Wake button)

The waker runner (ct105) also probes the PC (op `probe`, feature `probe1`,
`runner/src/wake.mjs`): a TCP handshake to 3389, 445, 135, 5357, 22. Ping
proves nothing (Windows' firewall drops it) and neither does ARP (a sleeping
NIC answers ARP itself, "ARP offload": on 2026-12-09 .122 was ARP-REACHABLE
the whole time). A port that accepts or refuses needs the OS, so:

| Probe | Runner | Meaning | Fix |
|---|---|---|---|
| answers | connects | woke | none |
| answers | never connects | **the PC is awake; its casa runner is not running**. It starts at Devon's logon (`install-task.ps1`), so a PC restarted for Windows Update sits at the sign-in screen with no runner and no ComfyUI | Devon signs in (or starts `casa-runner-supervisor`); waking cannot fix it |
| silent | never connects | hibernating, shut down or unpowered | power button (or set up WOL for S4/S5, below) |

**2026-12-09 14:10Z**: the Cribbage board manager's two `comfy_run wake:true`
attempts and a Wake from casa all "failed". The probe showed Windows up
(TCP 3389, 5040, 5357, 7680 open; http.sys on 5357 answering) with no runner
and no ComfyUI: case 2, not a sleep problem. Whether it sat at the sign-in
screen or the runner had died was not visible from the LAN.

## Waking from hibernate (S4) and shutdown (S5)

**Over Wi-Fi this does not work.** WoWLAN needs the Wi-Fi radio associated
with the access point, which only S3 (and Modern Standby) keep; from S4/S5
the AX211 is off and Intel does not support wake from S5 over Wi-Fi. homepc
can only wake from S4/S5 over a **wired** NIC, so the first step is plugging
one of its Ethernet ports in, then put that NIC's MAC and address in
`CASA_CLAUDE_WAKE` (one MAC per machine today: a second entry for homepc is
refused as a duplicate).

Then, on homepc (Devon's steps; BIOS and some Windows parts need him at the PC):

1. **BIOS/UEFI**: *Wake on LAN* / *Power On By PCI-E* (or *PCIe/PCI PME*,
   *Resume by LAN*) **Enabled**; **ErP / EuP Ready Disabled** (ErP cuts
   standby power to the NIC in S5); *Deep Sleep* (if present) Disabled.
2. **Wired NIC, Device Manager -> Properties -> Advanced**:
   *Wake on Magic Packet* Enabled; *Shutdown Wake-On-Lan* (Intel) /
   *Wake from S5* / *WOL & Shutdown Link Speed* (Realtek: 10 Mbps First)
   Enabled; *Energy Efficient Ethernet* / *Green Ethernet* Disabled.
3. **Same NIC -> Power Management**: *Allow this device to wake the
   computer* and *Only allow a magic packet to wake the computer* both ticked.
4. **Fast Startup off**: Control Panel -> Power Options -> *Choose what the
   power buttons do* -> untick *Turn on fast startup* (with it on, "Shut
   down" is a hybrid S4 that many NIC drivers do not arm for WOL). If
   hibernate is not wanted at all, `powercfg /h off` (as admin) removes it
   and fast startup with it.
5. **Sign-in**: casa's runner and ComfyUI start at Devon's LOGON. After a
   cold boot nothing of casa runs until he signs in, so WOL from S5 only
   helps with automatic sign-in (Sysinternals Autologon) or with the tasks
   changed to run at startup, which they deliberately are not (his own
   rights, for mapped drives and git credentials). Resume from S4 keeps the
   session, so hibernate does not have this problem.

Time budget after a cold boot: POST + Windows ~40-90 s, sign-in, then the
runner task and ComfyUI's model load; `wake_pc` waits 300 s by default.

### Doing the Windows parts through casa

`runner/windows/enable-wol.ps1` (in the repo, **never run yet**) reads every
setting above that Windows exposes (adapters and whether they are Wi-Fi,
their wake/WOL advanced properties, `powercfg /devicequerywake_armed`, Fast
Startup's `HiberbootEnabled`, hibernate) and changes nothing. With `-Apply`
(elevated) it sets the NIC properties, arms the wired NICs for wake and
turns Fast Startup off. A worker could run the read-only part through the
homepc runner when it is up; `-Apply` needs Devon's go-ahead and an
elevated shell. BIOS settings cannot be done from Windows.

## If wake stops working

- After an Intel Wi-Fi driver update: check the AX211's `PnPCapabilities` is
  not 16 (the NDIS "disable wake-up" bit) and that `powercfg /devicequerywake_armed`
  lists the Wi-Fi adapter; re-arm with `powercfg /deviceenablewake "<adapter name>"`.
  Devon's step on the PC (it needs his session; some of it needs elevation).
- The PC hibernated or was shut down: only a physical power-on brings it back
  (see "Waking from hibernate (S4) and shutdown (S5)").
- `wake_pc` says the PC is awake but its runner never connected: someone
  must sign in on it or start `casa-runner-supervisor`.
