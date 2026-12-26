# Thermostat "Away" (found 2026-12-24, patched in Home Assistant the same day)

**Status:** Away on and off now reach the thermostat. **Turning Away off does not
bring back a manual temperature**; see "Known gap".

## Cause (confirmed)

casa sends the right call (`climate.set_preset_mode`, `preset_mode: away`) and
Home Assistant answers 200. The `myicomfort` 0.7.0 library then PUT
`SetAwayModeNew` with only `gatewaysn` and `awaymode`. The AirEase cloud answers:

```
HTTP 400 {"errors":{"zonenumber":["The zonenumber field is required."],
"coolsetpoint":["The coolsetpoint field is required."],
"heatsetpoint":["The heatsetpoint field is required."]}, ...}
```

The library logged that as `Thermostat cloud service not responding.` and
swallowed it, so the preset never changed and nobody saw an error.

## Patch (on VM101, not in this repo)

`/config/custom_components/myicomfort/climate.py` only; the library is untouched.
Both `_turn_away_mode_*` methods call a new `_set_away()`, which also sends the
zone, set points, fan mode and temperature scale. It sends the set points from
before Away when turning Away off. A refusal or network failure is logged with
the HTTP status and body, and raised, so the service call fails visibly.

- Original: `/config/backups_manual/myicomfort.20261224-174544/`.
- Undo: copy its `climate.py` back, then restart HA Core
  (`homeassistant.restart`; under a minute of downtime).
- Reinstalling or updating the integration overwrites the patch.

## Test (2026-12-24, one toggle, CST)

| When | Preset | Low / high | Fan |
|---|---|---|---|
| Before | none | 62 / 85 | auto |
| 17:47:53 Away on | away | 67 / 85 | auto |
| 17:47:53 Away off | none | 69 / 85 | auto |
| 17:48:28, no further call | none | 67 / 77 | on |
| 17:49:37 after setting it back by hand | none | 62 / 85 | auto |

Off followed on within a second, so the thermostat was probably still catching
up. The heat came on briefly before the settings were put back.

## Follow-up 2026-12-26: "Away does not work, it's holding heat"

Read from the thermostat's cloud (`GetTStatInfoList`), HA history and casa's audit log, CST:

- Away was **off** from the end of the 12-24 test until Devon tapped it at 09:49:18
  on 12-26. That tap was accepted. Nothing in HA or casa had overridden anything:
  the thermostat's own "winter" program did. It replaced Devon's manual 62 with
  67 at 21:30 on 12-24, then ran 69 by day and 67 by night.
- With Away on, the thermostat reports **67 / 85, fan on**. Away was sent with 62
  on 12-24 and 69 on 12-26 and went to 67 both times, so 67 is most likely stored
  on the thermostat (the manual's default is 62 / 85). `heatsetpoint` in
  `SetAwayModeNew` does not appear to change it.
- While Away is on, `myicomfort` drops temperature, fan and mode changes without
  an error. casa now refuses those with the reason (`awayRefusal`), and the
  thermostat page starts its status line with "Away".

## Getting a low temperature while away

- On the thermostat: change the Away heat number (homeowner's manual, page 15).
- Remotely (NOT tested here): program off, i.e. `Program_Schedule_Mode` 0 through
  `SetProgramInfoNew`, then a manual temperature. The manual says that stays until
  changed. The program must be turned on again afterwards (it was selection 1,
  mode 1). Devon decides; it changes the schedule.

## Known gap

- A manual temperature is an override of the running program and lasts until the
  program's next step. Away off returned to the program (69) although the request
  carried 62.

## Open (2026-12-26)

Waiting for Devon's choice: leave Away at 67, or program off with a fixed low
temperature (and which). Nothing on the thermostat was changed by the follow-up.
If program off is chosen: send it, read it back at once, after 15 minutes and
after the next program step (seen at 07:15-07:31, 15:15-15:30 and 21:30); if it
did not take, put back program selection 1 / mode 1 and Away. When Devon is home,
turn the "winter" program on again.
