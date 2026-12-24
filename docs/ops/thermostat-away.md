# Thermostat "Away" does nothing (found 2026-12-24)

**Where it breaks:** casa sends the right call (`climate.set_preset_mode`,
`preset_mode: away`) and Home Assistant answers 200. The `myicomfort`
integration then PUTs `SetAwayModeNew` to the thermostat's cloud, gets something
other than 200, writes `Thermostat cloud service not responding.` to HA's log and
swallows it. The entity's `preset_mode` never changes. HA's log has that error
at each of the two Away taps on 2026-12-24; temperature changes through the same
cloud minutes apart logged none.

**What casa does now:** a preset call waits up to 10 s for the entity to report
the preset (`src/climate-confirm.ts`), and otherwise fails with what the
integration logged. The banner survives the repaint that puts the chip back.

**Likely reason for the refusal (NOT verified):** `myicomfort` 0.7.0 sends only
`gatewaysn` and `awaymode`. The service's published signature, and other clients
of it, also send `zonenumber`, `heatsetpoint`, `coolsetpoint` and `tempscale`.

**Candidate fix, in Home Assistant, not casa** (untested; needs an HA restart and
one real Away/None toggle to prove): in
`/config/custom_components/myicomfort/climate.py` replace the two
`_turn_away_mode_*` bodies with a call to

```python
def _set_away(self, on):
    import requests
    from homeassistant.exceptions import HomeAssistantError
    api = self._api
    heat, cool = api.set_points
    resp = requests.put(
        api._service_url + "SetAwayModeNew", auth=api._credentials, timeout=10,
        params={"gatewaysn": api.serial_number, "zonenumber": api.zone,
                "awaymode": on, "heatsetpoint": heat, "coolsetpoint": cool,
                "fanmode": api.fan_mode, "tempscale": api.temperature_units})
    if resp.status_code != 200:
        raise HomeAssistantError(f"Thermostat cloud refused Away ({resp.status_code})")
```
