# Tapo DL100 locks: local control in HA (ha-tapo-dl100)

SmartThings now needs a paid plan, so HA could no longer lock the two TP-Link
Tapo DL100 locks (`lock.living_room_front_door_lock`,
`lock.living_room_back_door_lock`, then platform `smartthings`). Devon will not
pay for it or replace the locks. The community integration
[angelvals/ha-tapo-dl100](https://github.com/angelvals/ha-tapo-dl100) now drives
them locally, and since the cutover it **owns those two entity ids**. The
SmartThings integration is still installed; its dead lock entities were renamed
out of the way, not deleted.

**Cutover done 2026-12-16 ~17:50 UTC** after a passed lock test: see "Lock
test", "Cutover (done)" and "Automations (live)" at the end.

Status 2026-12-16: HA restarted 14:49 UTC (config check valid first). Both
locks added 17:35 UTC through the config flow with the vault item "Tapo Login"
(Tapo cloud and Archer admin share it), and both IPs reserved on the Archer.

| Tapo app name | MAC | IP (reserved) | HA entities | config entry |
|---|---|---|---|---|
| Front Door Lock | `58:D8:12:88:F8:56` | 192.168.12.241 | `lock.living_room_front_door_lock`, `sensor.living_room_front_door_lock_battery` (created as `lock.front_door_lock` / `sensor.front_door_lock_battery`) | `01M9ZYRV1AV6DEVYXBRZ9457PJ` |
| Back door lock | `58:D8:12:88:F7:51` | 192.168.12.121 | `lock.living_room_back_door_lock`, `sensor.living_room_back_door_lock_battery` (created as `lock.back_door_lock` / `sensor.back_door_lock_battery`) | `01M9ZYRZE1KD9Q9PC0WX0PJKBJ` |

Names and MACs come from the TP-Link cloud `getDeviceList`; the HA device
registry shows the same MACs; the Archer's DHCP leases (hostname `DL100`)
showed the same MAC-to-IP pairs before the reservations were added (table
9/64 afterwards). Firmware 1.0.17 Build 260417. Archer AX1800 v4.6, fw 1.1.3
Build 20250904, was changed with `tplinkrouterc6u` 5.46.0
(`add_ipv4_reservation`, which checks for conflicts and reads the table back).

## What is installed

| | |
|---|---|
| Source | `angelvals/ha-tapo-dl100`, tag **v0.2.1**, commit **`4a774db61e283fcda2bda100aac10ac71757d2f7`** (2026-11-23, branch `develop`) |
| Where | VM101 `/mnt/data/supervisor/homeassistant/custom_components/tapo_dl100/` (`/config/custom_components/tapo_dl100`), 13 files, md5 of every file matches the tag; plus `PINNED.txt` recording the above |
| Source tarball | `/config/.tapo_dl100-v0.2.1.tar` (md5 `662f698f2035c44115daa4964369a596`) |
| HACS | Not installed (no `custom_components/hacs`, no `hacs` entry). HA 2026.12.1 has the built-in **Marketplace** integration; it was not used, so the install stays pinned and only changes by hand |
| Existing files edited | None (a new directory only), so no backups were needed |
| Compatibility | Every module imported cleanly inside the running `homeassistant` container (throw-away copy in `/tmp`, removed): pycryptodome 3.24.1 already present (no pip install at startup), aiohttp 3.14.5 has the SSL error classes the code names, `FlowResult` still importable |

Pin note: the repository's `develop` HEAD (`303c5cf`, after v0.2.1) is **worse**:
its last commit "Remove SSL verification" drops TLS verification again and
deletes the tests. Stay on v0.2.1 and do not let Marketplace/HACS "update" it
without a review.

HA picks up a new custom integration only at startup: **a restart is needed**
before it appears under Add Integration.

## Code review (v0.2.1): what it talks to

Read in full: `api.py`, `config_flow.py`, `__init__.py`, `coordinator.py`,
`lock.py`, `logic.py`, `entity.py`, `sensor.py`, `logbook.py`, `services.yaml`,
manifest; plus tedholtz/homebridge-tapo-dl100 `PROTOCOL.md`.

Network destinations (every URL in the code; there are no others, no
telemetry, no update check, no eval/exec/subprocess, no file writes):

| Host | What goes there | TLS |
|---|---|---|
| `https://wap.tplinkcloud.com/` | `login` with the Tapo e-mail + password; `getDeviceList` with the token | verified (aiohttp default) |
| `https://use1-app-server.iot.i.tplinknbu.com/v1/things/<deviceId>/control-key` | session token + the lock's handshake secret; returns the AES control key | **not verified** (`ssl=False`): TP-Link's private CA. The password is never sent here, only the token |
| `http://<lock LAN IP>:80/app/handshake0/1/2`, `/app/request` | local DLKLAP handshake and AES-encrypted commands | plain HTTP by design (the lock has no HTTPS) |

Findings, none blocking:

- **Not fully cloud-free.** Each new local session needs one cloud round trip
  (login + control-key). Lock/unlock itself is local. If the internet or
  TP-Link's cloud is down, an established session keeps working but a new one
  (after an HA restart, a lock reboot, or the Tapo app taking over the lock)
  cannot be made.
- Unverified TLS on the control-key call: someone able to intercept HA's
  outbound HTTPS could capture the session token. Accepted upstream risk
  (PROTOCOL.md section 11); fix would be pinning TP-Link's CA.
- The region is hard-coded `use1`. AdGuard shows both locks using `use1-*`
  hosts, so it matches.
- The password is stored in HA's `.storage/core.config_entries` in plain
  text (normal for HA integrations) and the form field is a plain text field,
  so it is visible on screen while typed and pre-filled in the options form.
- Logs: at debug level it logs the Tapo e-mail and lock aliases; error
  messages include the cloud's JSON reply (never the password). Leave debug
  logging off.
- Extra service `tapo_dl100.probe_methods`: sends read-only `get*` methods to
  the lock. Harmless, do not wire into anything.
- A wrong lock name + IP pair fails safely: the control key is bound to the
  lock that produced the handshake secret, so the cloud refuses
  (`15051`/`15033`) instead of driving the other door.
- Handshake0 invalidates any other local session (PROTOCOL.md section 10). If
  the Tapo app also talks locally, HA re-handshakes on the next call (its
  retry handles it).

## Lock IPs (for DHCP reservations)

DHCP is served by the **TP-Link Archer AX1800** at `192.168.12.1` (AdGuard's
DHCP server is off). No router credentials are in casa-vault, so the router
was not touched.

| MAC | IP now | Evidence |
|---|---|---|
| `58:D8:12:88:F7:51` | **192.168.12.121** | ARP in an nmap sweep; HA nmap tracker "TP-Link Systems 88:F7:51" |
| `58:D8:12:88:F8:56` | **192.168.12.241** | ARP (`ip neigh`, REACHABLE); port 80 open / 443 closed, `Server: SHIP 2.0` (DL100 is HTTP-only) |

Why these two are the locks: they are the only TP-Link MACs on the LAN that are
not one of the 25 devices identified by Kasa/Tapo UDP discovery (plugs, bulbs,
switches, the two C121 cameras), they are near-consecutive MACs from the same
batch, neither answers UDP discovery, and AdGuard's query log shows the same
profile for both and no other client: thousands of `pool.ntp.org` lookups plus
`use1-device-cloudgateway`, `security` and `use1-cvm-api` on
`*.iot.i.tplinknbu.com`. The radios sleep, so they often miss a scan.

Front/back (established 2026-12-16 from the cloud device list): .241 is the
Front Door Lock, .121 the Back door lock. Earlier note: DNS timing could not
separate them. Devon can read it in the Tapo
app: lock → gear → Device Info shows the IP/MAC. If he guesses wrong the config
flow just fails with "Cannot connect"; swap the IPs.

Reserve both on the Archer: Advanced → Network → DHCP Server → Address
Reservation → Add, MAC as above, keep the current IP. (Devon's step: it needs
the router login.) The integration stores the IP in its config entry; if a lock
moves, change it under the entry's Configure.

## Devon's step: add the two locks (after the restart)

1. Tapo app: note each lock's exact name (lock → gear → name) and its IP
   (Device Info).
2. HA: **Settings → Devices & services → + Add integration** → search
   **Tapo DL100** → select it.
3. The form (labels may show as the raw keys `name`, `ip`, `cloud_username`,
   `cloud_password`, `poll_seconds`: the release ships `strings.json` but no
   `translations/en.json`):
   - **name**: the lock's name exactly as in the Tapo app (e.g. `Front Door Lock`)
   - **ip**: that lock's IP (`192.168.12.121` or `192.168.12.241`)
   - **cloud_username**: the Tapo / TP-Link ID e-mail
   - **cloud_password**: the Tapo password (shown in clear text while typing)
   - **poll_seconds**: leave `300` (shorter polls wake the radio more and cost battery)
4. Submit. It logs in and reads the lock (no movement). Success creates a
   device with a lock entity and a battery sensor. "Cannot connect" usually
   means the name or IP is wrong for that lock.
5. Repeat for the second lock.

Expected new entities (from the device name): `lock.front_door_lock`,
`sensor.front_door_lock_battery`, and the back-door pair. They will not
collide with the SmartThings ids. Check the device page's MAC matches the table.

## Test plan (only when Devon says a door may move)

1. Read only: both new locks show `locked`/`unlocked` matching reality,
   `connectivity: online` attribute, battery value.
2. With someone at the door: `lock.unlock` on one new entity → door unlocks;
   watch the lock auto-relock picked up within ~60 s (fast poll after unlock).
3. `lock.lock` → locks. Repeat on the other door.
4. `node /home/agent/haws.mjs '{"type":"system_log/list"}'` for
   `custom_components.tapo_dl100` warnings.

## Lock test (passed 2026-12-16)

Devon at the door. Each step called `lock.lock`/`lock.unlock` through HA's REST
API and waited for the state; the command's own success (`last_success_at`,
`lock_status` 0 = locked / 1 = unlocked) plus the post-unlock fast poll ~6 s
later confirmed each one from the lock, not just optimistically.

| UTC | Lock | Command | Result |
|---|---|---|---|
| 17:47:02 | back | lock | locked (was unlocked) |
| 17:47:14 | back | unlock | unlocked, re-read 17:47:20 `lock_status` 1 |
| 17:47:26 | back | lock | locked |
| 17:47:41 | front | unlock | unlocked, re-read 17:47:49 `lock_status` 1 |
| 17:47:51 | front | lock | locked |

Both left **locked**. Every command answered within ~1 s; no
`last_connect_error`. `system_log/list` shows nothing from `tapo_dl100` except
a harmless deprecation warning (`DeviceInfo['sw_version']` set by item, upstream
`entity.py` line 49).

## Cutover (done)

Entity-registry renames (websocket `config/entity_registry/update`), so every
consumer keeps its id with no YAML edits:

| Before | After |
|---|---|
| `lock.living_room_front_door_lock` (smartthings, dead) | `lock.smartthings_front_door_lock`, name "(SmartThings, retired)" |
| `lock.living_room_back_door_lock` (smartthings, dead) | `lock.smartthings_back_door_lock`, name "(SmartThings, retired)" |
| `lock.front_door_lock` (tapo_dl100) | `lock.living_room_front_door_lock` |
| `lock.back_door_lock` (tapo_dl100) | `lock.living_room_back_door_lock` |
| `sensor.front_door_lock_battery` / `sensor.back_door_lock_battery` | `sensor.living_room_front_door_lock_battery` / `sensor.living_room_back_door_lock_battery` |

What references the two lock ids, and how each was checked (sweep: busybox
`grep -rl` over `/config` on VM101, positive control `lock_doors_at_8` found in
`.storage/core.entity_registry`; backups ignored):

| Consumer | Where | Status |
|---|---|---|
| Automations | `automations.yaml` (8 PM, house empty, arrival unlock, late relock, unavailable push) | follow the id; rewritten anyway, see below |
| Scene `scene.lock_up` | `scenes.yaml` | follows the id |
| Dashboard | `dashboards/everything_else.yaml` tiles | follows the id |
| Alexa | `configuration.yaml` `alexa: smart_home: filter` | follows the id; discovery POST returns `lock#living_room_front_door_lock` / `back` (62 endpoints) with no restart. Same endpoint ids as before, so no Alexa re-discovery needed |
| HomeKit | 4 YAML accessory-mode instances (`Front/Back Door Lock` 21068/21069, `… LX` 21070/21071) | follow the id; the 4 entries were reloaded (config-entry reload, no restart); all 4 ports listen and every `.state` still has its `paired_clients` |
| Assist / voice | registry `options.conversation.should_expose` | false on both old and new entries: nothing to carry over. No Google Assistant config exists |
| casa | `/opt/casa/config/critical.yaml` (live) lists both ids; live `home.yaml` has no lock (only its backups do) | follows the id; no casa change needed |

The SmartThings integration and its devices are untouched apart from the two
renamed, still-unavailable lock entities. If SmartThings is ever removed, those
two go with it.

## Automations (live)

Backups on VM101: `automations.yaml.bak-20261216-tapo`,
`scripts.yaml.bak-20261216-tapo`. All written through the config REST API
(automation and script), which reloads itself.

**`script.door_lock_command`** (fields `lock_entity`, `command` lock|unlock,
`reason`; `mode: parallel`). Fires `script.door_lock_raw` with
`script.turn_on` (not awaited, because a DL100 failure raises `DlklapError`,
which is not a `HomeAssistantError` and would stop the caller), waits up to
30 s for the wanted state, **retries once**, then if the lock still is not in
that state pushes Devon through `rest_command.casa_notify` (urgent, key
`<lock>.<command>_failed`, body names the reason, the state and
`last_connect_error`). If the lock is already in the wanted state it ends at
once after sending the command. Verified: `lock` on the locked back door ran
both scripts to `finished`, `last_success_at` advanced. The push branch was
template-rendered (`/api/template`) but not fired, to avoid a fake alert.

| Automation (`id`) | Now does |
|---|---|
| `locks_nightly_8pm` (Lock Doors at 8 PM) | both locks in parallel via the script, reason "8 PM lock" |
| `locks_lock_when_house_empty` | same, reason "Everyone left" |
| `locks_unlock_on_arrival` | unlock via the script, reason "You arrived home" (the old 30 s check + push is replaced by the script) |
| `locks_relock_after_late_arrival` | 15 min delay, then lock via the script |
| `casa_push_lock_unavailable` (alias now "lock unavailable or jammed") | unavailable for 5 min **or** `to: jammed`; body now says "Check the lock's Wi-Fi/battery, or reload Tapo DL100" |
| `locks_still_unlocked_house_empty` (new) | both people `not_home` and any lock `not_to: locked` for 10 min → urgent push listing each lock and its state (`unknown`/`unavailable`/`jammed` count as not locked) |
| `locks_low_battery` (new) | either battery sensor below 20 % for 5 min → push (non-urgent), key per lock |

Caveat for unlock: if a lock's auto-relock (Tapo app setting) were shorter than
the ~6 s it takes HA to see `unlocked`, the script would count a successful
unlock as failed and push. In the test HA saw `unlocked` within 1 s and the
locks stayed unlocked until told to lock, so this is not an issue at present
settings.
