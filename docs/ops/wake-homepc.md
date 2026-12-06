# Waking homepc (Devon's Home PC)

homepc is woken with **Wi-Fi Wake-on-LAN from S3 sleep**. This is already
built into casa and was live-tested on 2026-12-01; nothing new is needed.

| | |
|---|---|
| NIC | Intel AX211 Wi-Fi, MAC `08:B4:D2:EC:4F:28` (the two wired NICs may wake it but are unplugged) |
| Address | DHCP. Seen at `192.168.12.179` (2026-12-01) and **`192.168.12.122` (2026-12-06)**; Tailscale `100.95.55.91` (down while asleep) |
| Wakes from | SLEEP (S3) only: not hibernate, not shutdown |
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
2. **The image generator**: `wake: true` on `generate_image` / `comfy_run` /
   the HTTP routes uses path 1, then waits up to 90 s (docs/image-gen.md).
3. **From CT105**: `scripts/wake-homepc [--wait 90]` (path 1 with Devon's
   unattended sign-in, then waits for the runner; exit 1 with the reason if it
   does not come back).
4. **Without casa**, from any LAN host: `ssh root@192.168.12.50 python3 /root/wake_pc.py`,
   or a UDP broadcast of `b"\xff"*6 + bytes.fromhex("08B4D2EC4F28")*16` to
   `192.168.12.255:9`. The packet must come from the LAN (Tailscale is down
   while the PC sleeps).

## Known drift (2026-12-06)

homepc's Wi-Fi address changed from .179 to **.122** (DHCP). The directed
packet in `CASA_CLAUDE_WAKE` still names .179; the two broadcasts still reach
the PC, so waking works, but the entry should be updated to `.122` (or a DHCP
reservation made for `08:B4:D2:EC:4F:28` on the router) — a `.env` change on
CT117, the deploy role's job.

## If wake stops working

- After an Intel Wi-Fi driver update: check the AX211's `PnPCapabilities` is
  not 16 (the NDIS "disable wake-up" bit) and that `powercfg /devicequerywake_armed`
  lists the Wi-Fi adapter; re-arm with `powercfg /deviceenablewake "<adapter name>"`.
  Devon's step on the PC (it needs his session; some of it needs elevation).
- The PC hibernated or was shut down: only a physical power-on brings it back.
