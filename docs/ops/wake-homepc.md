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
   `POST /api/v1/claude/runners/homepc/wake` (admin). Every wake in casa goes
   through ONE sender, `ClaudeHub.sendMagic` (src/claude.ts), which tries
   **relays** in this order (see "Relays: waking homepc with CT105 down"):
   1. **casa itself** (src/wol.ts, on unless `CASA_CLAUDE_WAKE_DIRECT=0`):
      unverified, see below;
   2. each **relay runner** listed in the entry, in order, until one confirms:
      op `wake` (`runner/src/wake.mjs`), 6×`FF` + MAC×16 as UDP to
      `192.168.12.255`, `255.255.255.255` and the directed IP, ports 9 and 7.

   Configured in `/opt/casa/.env`:
   `CASA_CLAUDE_WAKE=homepc:08B4D2EC4F28:192.168.12.255:<directed ip>:ct105[+other-relay…]`
   (`runner/README.md` "Waking a sleeping machine"). When nothing could be
   sent the error names every relay and why (`casa itself: …; ct105: offline;
   workpc: its runner predates wake`). A chat started or a message sent to
   homepc while it is asleep wakes it automatically (rate-limited, below).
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

## Relays: waking homepc with CT105 down (2026-12-17)

CT105 (the only relay runner) went down/OOM and homepc could not be woken.
casa now sends the packet itself as well, and falls back through the relay
runners in the entry's `+` list.

**What casa's own packet really does (tested 2026-12-17 from CT117, fake MAC
`02:CA:5A:00:00:01`, tcpdump on CT117):** `casa-api` runs in Docker on the
bridge network `casa_default` (172.18.0.0/16).

| Packet from the container | Leaves CT117's `eth0`? |
|---|---|
| `192.168.12.255:9` (subnet broadcast) | **no**: reaches the bridge only; Linux does not forward a directed broadcast |
| `255.255.255.255:9` | **no**: stays on the bridge |
| unicast `192.168.12.122:9/7` | **only if CT117 can ARP-resolve .122** (NATed as 192.168.12.151). At test time CT117 had no ARP entry for .122 and nothing left |
| (control) the same broadcast from CT117's host network namespace | **yes**, seen on `eth0` |

So casa's own packet is best-effort: casa records it as *unverified*, still
asks every relay runner, and a wake that only casa sent and that does not
come back says so ("Only casa itself sent the packet, which may not reach
the LAN from its Docker network (ct105: offline; …)"). casa's TCP probe
(is the OS up?) works fine through the NAT and is used when no relay can
probe.

**To make casa's own packet reliable (ops, Devon's call; not done):** either
- let directed broadcasts be forwarded on CT117 (Linux ≥ 5.3):
  `sysctl -w net.ipv4.conf.all.bc_forwarding=1 net.ipv4.conf.eth0.bc_forwarding=1`
  plus the same for the bridge `br-<id>` of `casa_default`, persisted in
  `/etc/sysctl.d/`; the container's `192.168.12.255` packet then leaves
  NATed. Untested here (the task allowed only read-only checks on CT117);
  verify with `tcpdump -ni eth0 udp port 9` and a fake MAC, as above;
- or a DHCP reservation + a permanent ARP entry for homepc on CT117
  (`ip neigh replace 192.168.12.122 lladdr 08:b4:d2:ec:4f:28 dev eth0 nud permanent`),
  which makes the unicast always leave;
- or run casa-api with `network_mode: host` (a bigger change: ports,
  DOCKER-USER rules).

A **Proxmox-host relay** (192.168.12.50, always on, already has
`/root/wake_pc.py`) is not built: the host runs no casa runner. A runner
there, or a tiny host-side relay casa could call, would be the robust third
path.

**Other relay runners:** only a runner ON the home LAN can relay. Work PC is
not on the home LAN, so listing it does nothing useful; add any always-on
LAN runner (`…:ct105+<runner>`). Work PC has no wake entry and is never woken.

**No wake loops:** a queued message wakes a sleeping machine at most once per
attempt: while a wake is waiting further messages ride on it, and after one
fails (`did not come back`) messages do not wake it again for
`AUTO_WAKE_GAP_MS` (3 min); the chat says so ("it did not wake N min ago, so
it is not woken again until HH:MM UTC"). The Wake button and `wake_pc` are
by hand and always try.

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

## Workers on homepc (`start_worker {machine: "homepc"}`)

A manager on any runner can start a worker on homepc for heavy jobs (ffmpeg,
renders, builds), which must not run on CT105's resources. casa wakes homepc
with the same function as the Wake button and the relays above, waits for its
runner, and refuses with the reason when it cannot. Details are in runner
README "Workers on another machine". Before the first use:
- update the homepc runner so it has `rworker1`;
- register the project there (`POST /api/v1/claude/runners/homepc/projects`).
