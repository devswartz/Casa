# Stage 1 push: point HA's notifications at the app

**Not applied.** Applying this before the shell is installed on the phone would
make notification taps do nothing — the `casa://` scheme has no handler until
then. Apply it in the same sitting as the first TestFlight install.

The companion app's `url:` field already opens other apps by custom scheme
(`spotify://`, `waze://`). That is the whole trick: HA keeps delivering a
full-fidelity notification — snapshot intact — and the tap lands in Casa on the
right screen. No push server, no certificates, nothing to own yet.

## The change

In `automations.yaml`, on the Frigate person automation, add `url` to `data`:

```yaml
    - service: notify.mobile_app_<your_phone>
      data:
        title: Person at the front door
        message: "{{ trigger.payload_json['after']['label'] }} detected"
        data:
          image: >-
            /api/frigate/notifications/{{ trigger.payload_json['after']['id'] }}/snapshot.jpg
          tag: "frigate-{{ trigger.payload_json['after']['camera'] }}"
          group: frigate
          # ↓ the only new line
          url: >-
            casa://camera/{{ trigger.payload_json['after']['camera'] }}?event={{ trigger.payload_json['after']['id'] }}
```

`Router.handle` in `CasaApp.swift` turns that into `/camera/front_door?event=…`
and the web UI routes itself from there.

## How to know it worked

Tapping the notification must do two things at once:

1. the snapshot is still on the lock screen (proves HA's push path is intact), and
2. the tap opens **Casa**, not Safari and not the HA app.

If the snapshot survives but the tap opens Safari, the scheme is not registered —
check `CFBundleURLSchemes` in `Casa/Info.plist` and that the build on the phone
is the one containing it.

## Stage 2, for later

Once the aggregator owns APNs (`/api/v1/devices` already collects the token),
notifications come from the homelab directly and carry
`casa_image` — a signed, expiring `/api/v1/snapshot/:id` URL the Notification
Service Extension can fetch with no session — plus `casa_url` for the tap
target. At that point HA stops being in the notification path at all, and the
third-party relay through the HA project's push proxy goes away.
