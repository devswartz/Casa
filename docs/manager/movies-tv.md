# Task: Movies & TV (Jellyfin + Jellyseerr inside casa)

Goal (Devon, 2026-12-02): replace the Jellyfin and Jellyseerr apps on Devon's
phone with a Movies & TV section in casa (home.devswartz.com, CasaHub).
- Browse: Continue Watching, Next Up, libraries, search, posters.
- Play on the phone; progress syncs to Jellyfin so resume works across devices.
- "Play on TV": start a title on the living-room TV box's Jellyfin client
  (Sessions remote-control API).
- Discover and request via Jellyseerr; per-title status Available / Downloading N% /
  Requested / Not available yet; push a notification when a request lands.
- Offline downloads: not in scope unless Devon asks.

## Plan and status
1. Read-only library survey (direct-play vs remux vs audio transcode vs PGS burn-in): **done**.
2. Browse + request + status, web `<video>` player, shipped as a casa deploy: **done**.
3. Native AVPlayer in the iOS shell, "Play on TV", "it's ready" push: **partial**.
   Native audio and Play on TV are done (`src/tv-play.ts`, `docs/movies-tv-api.md`
   "Play on TV"); the "it's ready" push is NOT built.
4. Offline downloads: **not asked**.

## Hard rules
- Never sacrifice home quality for compatibility.
- Never change a file's default tracks. Never re-encode the library.
- Allowed: remux (MKV to HLS, lossless) and per-stream audio-only transcode.
  Give Jellyfin an accurate iPhone DeviceProfile so it direct-plays what it can.
- Map each casa person to their own Jellyfin and Jellyseerr user (Devon, Vida).
- Fail visibly: unreachable Jellyfin is an error with the reason, not an empty library.
- Report playback to Jellyfin (Playing/Progress/Stopped): the host drive watchdog
  treats /Sessions as legitimate activity so DAS drives are not flagged.

## Access (no secrets here; keys stay on the box)
- Jellyfin: CT102 192.168.12.150:8096 (Docker, host network; custom image
  `jellyfin-qsv`, Intel QSV, HEVC 10-bit hardware encode). Public at
  media.puravidahome.net via the Cloudflare tunnel on CT102.
  Shell: `ssh root@192.168.12.50 'pct exec 102 -- …'`.
- Jellyseerr: CT102 :5055. API key at `main.apiKey` in
  `/opt/jellyseerr/config/settings.json` inside CT102; header `X-Api-Key`.
  Verify the user-impersonation header works on this version before relying on it.
- Radarr :7878, Sonarr :8989 on CT102 (queue = download progress). qBittorrent
  on CT103 :8080.
- TV box (Jellyfin client): `ssh claude@192.168.12.115` (the TV box project owns it).
- Shared passwords: `bw` CLI. Credential steps and new API keys are Devon's.
- DAS media drives spin down; avoid needless wakes.

## Network
Upload ~20-29 Mbps, plan ~14-15 Mbps sustained; 4K remuxes will not stream
remotely without a transcode. Prefer the LAN Jellyfin URL at home, the tunnel only away.

## Where results live
- Survey: `/home/agent/movies-tv/survey` (`report.md`, `survey.py`, `hevc-encode.md`,
  `audiobooks.md`, `screens/`).
- Original brief: `/home/agent/movies-tv/CLAUDE.md` (its "send casa branches to
  agent-c6" line is superseded: the Casa manager merges and deploys).
