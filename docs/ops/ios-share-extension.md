# CasaHub share extension (CasaShare): share to Kitchen → Add recipe

**State (2026-12-17): 1.0.3 build 107 SUBMITTED for App Store review**
(reviewSubmission 24714224, WAITING_FOR_REVIEW, release AFTER_APPROVAL).
ios.yml run 50132364634 on main 96b0457 compiled, signed (cloud signing made
the share extension's profile with the App Group, no portal step needed) and
validated: VERIFY/UPLOAD SUCCEEDED with only the usual ITMS-90725 warning. The
ipa holds `PlugIns/CasaShare.appex` (`com.devswartz.casa.share` 1.0.3 (107)).
Runbook: `/home/agent/casa-work-jobs/asc/submit-1.0.3/RUNBOOK.md`.

## What it does

In Safari, Instagram, Photos, Messages and so on, **Share → Casa** takes one
link, some text, or one photo. It opens CasaHub on **Kitchen → Add recipe**
with that item filled in. The extension has no compose screen; the app's add
screen is where the recipe gets checked.

```
share sheet ─► CasaShare.appex
                 1. collect: web URL, text (a URL inside the text is lifted
                    out), image (downscaled to a 2048 px JPEG)
                 2. App Group  group.com.devswartz.casa/Share/
                      pending.json   the share (also the fallback)
                      <id>.jpg       the photo, kept 24 h
                 3. open  casa://share?id=<id>&url=<u>&text=<t>&image=1
            ─► Casa app: Router → ShareHandoff
                 loads  https://home.devswartz.com/#kitchen/add?url=<u>&text=<t>&image=<id>&share=<id>
            ─► web page (Kitchen add screen, worker 53af874f)
                 reads the hash query; for image=<id> it asks the shell:
                   webkit.messageHandlers.casa.postMessage({type:"sharedImage", id})
                 and gets  window.casaSharedImage = {id, type:"image/jpeg", base64}
                       or  window.casaSharedImage = {id, error:"…"}
                 plus a "casa:sharedimage" event. It then POSTs the bytes to
                 /api/v1/kitchen/import/photo with its own session.
```

### The contract for the web side

| Hash query key | Meaning |
|---|---|
| `url` | An http(s) link. Never any other scheme. |
| `text` | Shared text. It is left out when it was only the URL. Capped at 20,000 characters (2,000 on the casa:// link; the App Group copy keeps the rest). |
| `image` | The share id of a photo. Fetch it over the `sharedImage` bridge. |
| `share` | The share id. It is always present and makes each share a distinct navigation. Ignore it, or use it to de-duplicate. |

Any combination can arrive: a URL with a caption, or a photo with text. All
values are percent-encoded with RFC 3986 unreserved characters only, so
`URLSearchParams` decodes them. Because the route is a fragment, the server
needs nothing new.

**Images: done on the web side** (web/assets/kitchen-view.js `nativePhoto`).
The add screen reads `image=<id>`, posts `{type:"sharedImage", id}` to the
`casa` handler, waits up to 10 s for `casa:sharedimage` with a matching id,
and sends the bytes to `POST /api/v1/kitchen/import/photo` (with `?url=` when
a link came too, so the link is kept as the source). A missing bridge, an
`error` answer or the timeout is shown on the screen ("The shared photo could
not be read: … Pick it again below."), never an empty screen. Links and text
go through the add screen's link chain or text import (docs/kitchen.md
"Adding a recipe").

## Files

| File | What |
|---|---|
| `ios/CasaShare/ShareViewController.swift` | The extension: collects, downscales, saves and opens the app. If it fails, it says why (it never closes silently). |
| `ios/CasaShare/Info.plist` | `com.apple.share-services`. Activation: 1 web URL, text, or 1 image. Display name "Casa". |
| `ios/ShareCore/ShareLink.swift` | Pure: the payload, normalisation, the casa:// link and the web path. Compiled into the app and the extension. |
| `ios/ShareCore/ShareInbox.swift` | App Group files: pending.json (1 h), `<id>.jpg` (24 h), sweep. |
| `ios/Casa/ShareHandoff.swift` | App: link → web path. Each share is delivered once. Answers the `sharedImage` request. |
| `ios/Casa/CasaApp.swift` | `Router.handle` routes `casa://share`. On activation, any pending share is delivered. |
| `ios/Casa/WebShellView.swift` | Bridge case `sharedImage`, accepted only from the main frame on our own origin. |
| `ios/variant-share.yml` | The `CasaShare` target, embedded in Casa, with the App Group entitlement and a CFBundleVersion-matching post-build script. |
| `ios/project.yml` | `include: [variant-widgets.yml, variant-share.yml]`, `ShareCore` added to the app's sources, **MARKETING_VERSION 1.0.3** (1.0.2 is released, so its train is closed). |
| `ios/CasaTests/ShareLinkTests.swift` | 10 tests for the contract (CI runs them in the app's test target). |
| `ios/LinuxTests/share.sh` | Runs the same tests on Linux. |

To build without the extension, remove `variant-share.yml` from the
`include:` line. Nothing else references the target. `ShareCore` stays in the
app and does nothing on its own.

## Opening the app from the extension

Apple provides no supported API for a share extension to open its containing
app (`NSExtensionContext.open` works only for widgets/Today extensions).
CasaShare calls `UIApplication`'s `open(_:options:completionHandler:)` on the
responder chain, through the Objective-C runtime, because that method is
marked unavailable to extensions at compile time. Many App Store apps do this
on iOS 17/18. It is still a grey area:

- **If iOS refuses**, the completion returns false. The sheet then says
  "Saved. Open Casa to finish adding it." The next time Casa becomes active it
  picks up `pending.json` (shares older than 1 h are dropped) and opens the add
  screen. A failure is visible, never silent.
- **If App Review objects** to the open, the fallback above is already the
  whole flow. Delete the `openApp` call and keep "Saved. Open Casa…".

## Devon's steps (credentials / portal: not done by any agent)

1. **App ID** (Certificates, IDs & Profiles → Identifiers → **+** → App IDs →
   App): explicit Bundle ID **`com.devswartz.casa.share`**, description
   **"Casa Share"**. Enable **App Groups** → Configure → tick
   **`group.com.devswartz.casa`** (the group already exists; the app and
   `com.devswartz.casa.widgets` already use it). Nothing else is needed.
   - Done by Devon; checked 2026-12-17 via the ASC API: `com.devswartz.casa.share`
     (36WQDXXZ98) has IN_APP_PURCHASE and APP_GROUPS.
   - Shared team (FK8FSAQ43V, also Notivelo's): this App ID and the profile
     cloud signing mints for it are Casa's. Record them below once they exist.
     Never delete or revoke anything on the team by name.
2. **Workflow patch** (below). The repo's `gh` token has no `workflow` scope.
3. **Release**: an explicit request to Devon (see "Release steps").

### Casa-owned identifiers (shared-team record)

| Identifier | Created by | When |
|---|---|---|
| `com.devswartz.casa.share` (App ID 36WQDXXZ98, App Groups → group.com.devswartz.casa) | Devon | by 2026-12-17 |
| Its App Store profile (Xcode-managed, via cloud signing; visible only under `/v1/bundleIds/36WQDXXZ98/profiles`) | ios.yml run 50132364634 | 2026-12-17 |

## Workflow patch (Devon or someone with `workflow` scope)

The build works without this patch: the post-build script in
`variant-share.yml` copies the app's stamped CFBundleVersion into the built
extension plist, the same stop-gap `CasaWidgets` uses. The patch makes the
stamping literal and adds a check that the extension is actually in the ipa.

```diff
--- a/.github/workflows/ios.yml
+++ b/.github/workflows/ios.yml
@@ "Stamp the build number"
-          for p in Casa/Info.plist CasaNotifications/Info.plist; do
+          for p in Casa/Info.plist CasaNotifications/Info.plist CasaWidgets/Info.plist CasaShare/Info.plist; do
             /usr/libexec/PlistBuddy -c "Set :CFBundleVersion $BUILD" "$p"
@@ after "Export the ipa", new step
+      - name: The share extension is in the ipa
+        if: steps.signing.outputs.enabled == 'true'
+        run: |
+          set -euo pipefail
+          IPA=$(find "$RUNNER_TEMP/export" -name '*.ipa' -print -quit)
+          unzip -l "$IPA" | grep -q 'Payload/Casa.app/PlugIns/CasaShare.appex/Info.plist' \
+            || { echo "::error::CasaShare.appex missing from the ipa"; exit 1; }
+          echo "CasaShare.appex present"
```

## Release steps (1.0.3), only when Devon asks for the release

1. Devon: complete step 1 above (App ID). Before that, a signed archive fails
   at signing for `CasaShare`. If it has to ship earlier, drop `variant-share.yml`
   from the `include:` line.
2. Merge this branch (manager). Optionally apply the workflow patch first.
3. Check App Store state before: `bash /home/agent/casa-work-jobs/asc/with-key.sh /home/agent/casa-work-jobs/asc/state.mjs`.
4. `gh workflow run ios.yml -R devswartz/Casa -f upload=true --ref main`.
   Read the log for `CasaShare CFBundleVersion = <run>`, then read the
   validate step (altool `--validate-app` **before** `--upload-app`; altool
   exits 0 on failure, so search for FAILED).
5. Create App Store version **1.0.3** and attach the build. Use the release
   notes in "What's new" below. Screenshots can stay as they are; the share
   sheet does not need new ones.
6. Submit for review, **only on Devon's explicit go**. Check the state after:
   no extra version or submission should appear.

### Test plan on a phone (after install)

1. Safari, any recipe page → Share → Casa (it may be under "More" the first
   time; it can be pinned). Casa opens on Kitchen → Add recipe with the link.
2. Instagram post → Share → Casa (or Copy link → share from Messages): the
   link is lifted from the caption and the caption arrives as text.
3. Notes → select a recipe's text → Share → Casa: text only.
4. Photos → a recipe card photo → Share → Casa: the photo is read into a
   draft (Claude vision).
5. Kill Casa first, then share: a cold launch lands on the add screen.
6. Airplane mode: the add screen shows the web layer's own error.
   The extension needs no network.
7. Share twice in a row: each share opens once and nothing repeats on the next
   app launch.

## Verified (Linux, 2026-12-17)

- `ios/LinuxTests/share.sh`: 10 of 10 ShareLinkTests pass (Swift 6.0.3, the
  same test file the macOS CI runs).
- `swiftc -typecheck` of `ShareCore/*.swift` and `Casa/ShareHandoff.swift`.
  `swiftc -parse` of every changed Swift file. UIKit files cannot be
  type-checked here.
- YAML parses. The plist parses.
- A real `xcodegen generate` (XcodeGen 2.42.0 built from source on Linux,
  copy of `ios/`): `CasaShare.appex` is embedded in Casa ("Embed Foundation
  Extensions", next to Notifications and Widgets), `PRODUCT_BUNDLE_IDENTIFIER
  = com.devswartz.casa.share`, generated `CasaShare/CasaShare.entitlements`
  holds the App Group, the post-build "Match the app's CFBundleVersion" phase
  is present, `ShareCore` is in both the app's and the extension's Sources,
  `ShareLinkTests` is in CasaTests, `MARKETING_VERSION = 1.0.3`, and
  `CasaShare/Info.plist` is left byte-for-byte unchanged. The combination
  `[variant-nowidgets.yml, variant-share.yml]` also generates: share embedded,
  no widgets, no App Group on the app (photos then report "no App Group"; links
  and text still work).

## Not verified

The real compile (`ShareViewController` uses UIKit/ImageIO), signing, the
responder-chain open on iOS 17/18, and the extension's memory use with a large
photo (ImageIO thumbnails without decoding the whole photo, so it should stay
low).
