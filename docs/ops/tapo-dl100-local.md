# Tapo DL100 locks: local control in HA (ha-tapo-dl100)

SmartThings now needs a paid plan, so HA can no longer lock the two TP-Link
Tapo DL100 locks (`lock.living_room_front_door_lock`,
`lock.living_room_back_door_lock`, both platform `smartthings`). Devon will not
pay for it or replace the locks. This sets up the community integration
[angelvals/ha-tapo-dl100](https://github.com/angelvals/ha-tapo-dl100) next to
SmartThings; nothing of SmartThings is removed yet.

Status 2026-12-16: HA restarted 14:49 UTC (config check valid first). Both
locks added 17:35 UTC through the config flow with the vault item "Tapo Login"
(Tapo cloud and Archer admin share it), and both IPs reserved on the Archer.
No lock/unlock command sent; SmartThings untouched.

| Tapo app name | MAC | IP (reserved) | HA entities | config entry |
|---|---|---|---|---|
| Front Door Lock | `58:D8:12:88:F8:56` | 192.168.12.241 | `lock.front_door_lock`, `sensor.front_door_lock_battery` | `01M9ZYRV1AV6DEVYXBRZ9457PJ` |
| Back door lock | `58:D8:12:88:F7:51` | 192.168.12.121 | `lock.back_door_lock`, `sensor.back_door_lock_battery` | `01M9ZYRZE1KD9Q9PC0WX0PJKBJ` |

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

## Proposed automation changes (not implemented)

Current lock automations (all target the two SmartThings ids):
`locks_nightly_8pm`, `locks_lock_when_house_empty`, `locks_unlock_on_arrival`
(already pushes on failure), `locks_relock_after_late_arrival`,
`casa_push_lock_unavailable`. Push goes through `rest_command.casa_notify`
(`docs/ha-notify.md`).

### Cutover by entity id rename (preferred)

Once the new entities work: rename the SmartThings entities to e.g.
`lock.smartthings_front_door_lock` (or disable them), then rename the new ones
to `lock.living_room_front_door_lock` / `lock.living_room_back_door_lock`.
Every automation, the casa app and the voice/HomeKit exposure lists keep their
ids. Run skill `ha-entity-exposure` afterwards anyway: exposure settings are
stored per entity and four lists must each be checked.

### 1. One script for every lock command: retry, verify, push

A failing DL100 command raises a plain `DlklapError`, which is **not** a
`HomeAssistantError`, so `continue_on_error: true` does not catch it and the
calling automation would stop before any notification. So the command is
fired through a tiny helper script started with `script.turn_on` (not awaited)
and the outcome is judged from the entity state.

`scripts.yaml` (back up first; scripts have no API here):

```yaml
door_lock_raw:
  alias: Door lock raw command
  mode: parallel
  fields:
    lock_entity: {}
    command: {}
  sequence:
    - action: "lock.{{ command }}"
      target:
        entity_id: "{{ lock_entity }}"

door_lock_command:
  alias: Door lock command (retry + push)
  mode: parallel
  max: 10
  fields:
    lock_entity: {description: "lock.* entity"}
    command: {description: "lock or unlock"}
    reason: {description: "why, shown in the push"}
  sequence:
    - variables:
        want: "{{ 'locked' if command == 'lock' else 'unlocked' }}"
    - repeat:
        sequence:
          - action: script.turn_on
            target: {entity_id: script.door_lock_raw}
            data:
              variables: {lock_entity: "{{ lock_entity }}", command: "{{ command }}"}
          - wait_template: "{{ is_state(lock_entity, want) }}"
            timeout: "00:00:30"
            continue_on_timeout: true
        until: "{{ is_state(lock_entity, want) or repeat.index >= 3 }}"
    - if:
        - condition: template
          value_template: "{{ not is_state(lock_entity, want) }}"
      then:
        - action: rest_command.casa_notify
          data:
            title: "{{ state_attr(lock_entity, 'friendly_name') }} didn't {{ command }}"
            body: >-
              {{ reason }}: tried 3 times, it is {{ states(lock_entity) }}
              {%- if state_attr(lock_entity, 'last_connect_error') %}
              ({{ state_attr(lock_entity, 'last_connect_error')[:120] }}){% endif %}.
            key: "{{ lock_entity }}.{{ command }}_failed"
            urgent: true
```

Then each automation calls it per lock, in parallel, e.g. the 8 PM one:

```yaml
actions:
  - parallel:
      - action: script.door_lock_command
        data: {lock_entity: lock.living_room_front_door_lock, command: lock, reason: "8 PM lock"}
      - action: script.door_lock_command
        data: {lock_entity: lock.living_room_back_door_lock, command: lock, reason: "8 PM lock"}
```

Same for "house empty" (`reason: "Everyone left"`), "late arrival relock" and
"arrival unlock" (its current 30 s check + push becomes redundant). Caveat for
unlock: if a lock's auto-relock is shorter than the wait it may relock before
being seen `unlocked`; the integration polls every 5 s after an HA unlock, so
an auto-relock of 30 s or more is safe. Check the auto-relock setting in the
Tapo app.

### 2. Still unlocked N minutes after the house empties (N = 10)

```yaml
id: locks_still_unlocked_house_empty
alias: Casa push - door still unlocked with nobody home
mode: queued
triggers:
  - trigger: state
    entity_id: [person.devon_swartzentruber, person.vida_wolff]
    to: not_home
    for: {minutes: 10}
  - trigger: state
    entity_id: [lock.living_room_front_door_lock, lock.living_room_back_door_lock]
    not_to: locked
    for: {minutes: 10}
conditions:
  - condition: state
    entity_id: person.devon_swartzentruber
    state: not_home
  - condition: state
    entity_id: person.vida_wolff
    state: not_home
  - condition: template
    value_template: >-
      {{ ['lock.living_room_front_door_lock','lock.living_room_back_door_lock']
         | reject('is_state', 'locked') | list | count > 0 }}
actions:
  - variables:
      open: >-
        {{ ['lock.living_room_front_door_lock','lock.living_room_back_door_lock']
           | reject('is_state', 'locked') | list }}
  - action: rest_command.casa_notify
    data:
      title: "Nobody home, door not locked"
      body: >-
        {% for e in open %}{{ state_attr(e,'friendly_name') }} is {{ states(e) }}{{ '; ' if not loop.last }}{% endfor %}
        (10 min after the house emptied).
      key: locks.still_unlocked_away
      urgent: true
```

`not_to: locked` deliberately covers `unlocked`, `jammed`, `unavailable` and
`unknown`: a lock HA cannot confirm as locked is a visible fault, not silence.
The second trigger also catches a door unlocked by keypad/app while everyone is
away. casa_notify's default 10 min `cooldown_s` on the key stops repeats.

### 3. Small ones

- `casa_push_lock_unavailable`: change the body "Usually fixed by reloading
  SmartThings" to "Check the lock's Wi-Fi/battery, or reload Tapo DL100".
- Jammed: add `to: jammed` as a trigger on the same lock-unavailable push (the
  integration reports DL100 status 3/4 as `jammed`).
- Battery: a push when `sensor.*_battery` drops below 20 % (key per lock).
