# Messages (iMessage via BlueBubbles)

**Messages** (`#imessage`) lets Devon read and send iMessage/SMS from
casa's web UI. It is a **desktop-only sidebar item**, directly below Claude
(2026-12-10): shown only at the desktop layout (window >= 1024 px, the same
breakpoint as `desktop.css`/`DESKTOP`; iPad follows it too), only for the admin
(`/me.imessage`). It is **not** on the phone tab bar or under More, and a phone
that opens `#imessage` is sent home. **No push to the phone** (Devon,
2026-12-10: the iPhone already notifies him); notifications come from the desktop
browser, see "Notifications" below. It
goes through a **BlueBubbles server on Devon's Mac**, with the **Private API**
enabled.

**Sidebar badge** (`web/assets/imessage-badge.js`): the number of unread,
unmuted chats (hidden at 0; 9+ above nine). It reads `/api/v1/imessage/chats`
and then follows the page socket (`/api/v1/imessage/stream`: message, read,
refresh frames re-read the list; 2-minute poll as a safety net), so it is right
before the page was ever opened. A **red dot** replaces the number when the Mac
cannot be used (status `unreachable`, `auth_failed`, `not_configured`) or the
list cannot be read; warnings (Private API off, reconnecting) stay on the
page's banner. It only runs while the item is on screen.

```
browser ──(casa session)──> casa-api (CT117) ──(LAN/Tailscale, ?password=)──> BlueBubbles on the Mac
                                   ▲ socket.io (new-message, typing, …)
```

- **Devon only**: the same admin gate as the Library (`maintSurface()`), 404 for
  anyone else; `/api/v1/me` carries `imessage: true` only for him.
- The **browser never talks to the Mac** and never sees the BlueBubbles URL or
  password. Attachments come through casa's proxy.
- Message bodies are **never logged or stored by casa**; only BlueBubbles holds
  them. The audit log records the act ("POST /api/v1/imessage/send"), not the
  recipient or the text. The password is scrubbed from every error and log line.

Code: `src/imessage-bb.ts` (REST client + a minimal socket.io/Engine.IO v4
client over `ws`, no new dependency), `src/imessage.ts` (status, normalising,
realtime, catch-up, push, prefs), `src/imessage-routes.ts` (HTTP, attachment
proxy/cache, the page's socket), `web/assets/imessage-view.js` + `imessage.css`.
Tests: `test/imessage.test.mjs` against the mock server `test/imessage-mock.mjs`.

## Configure casa (CT117)

Put the server URL and password in **`/opt/casa/secrets/bluebubbles.json`**
(mounted read-only at `/secrets` in the container; gitignored):

```json
{ "url": "http://<mac-tailscale-name-or-lan-ip>:1234", "password": "<BlueBubbles server password>" }
```

`chmod 600` it. Alternatives (env in `/opt/casa/.env`): `CASA_BB_URL` +
`CASA_BB_PASSWORD` or `CASA_BB_PASSWORD_FILE`; `CASA_BB_CONFIG_FILE` moves the
JSON. The file is re-read on each call, so **no restart is needed** after
creating or changing it (press "Check again" on the banner, or wait ≤ 60 s).

Other knobs: `CASA_IMESSAGE_PUSH_TO` (default `devon`), `CASA_IMESSAGE_CACHE_MB`
(attachment cache cap, default 512).

## Mac setup (Devon's steps)

1. **Install** BlueBubbles Server from <https://bluebubbles.app/install>
   (the `.dmg` from GitHub releases), drag to Applications, open it. Sign in to
   Messages on the Mac with Devon's Apple ID first and check iMessage works there.
2. **Permissions** (System Settings → Privacy & Security), add *BlueBubbles*:
   - **Full Disk Access** (reads `~/Library/Messages/chat.db`),
   - **Accessibility** (AppleScript fallback sending),
   - Contacts (so names show; casa reads them through `GET /api/v1/contact`).
3. **Server password**: in BlueBubbles → Settings, set a long random password.
   That is what goes in `secrets/bluebubbles.json`.
4. **Private API** (reactions, replies, edit, unsend, typing, read receipts,
   effects, reliable sending):
   - Follow <https://docs.bluebubbles.app/private-api/installation> for the
     Mac's macOS version. It requires **disabling SIP** (Recovery mode →
     Terminal → `csrutil disable`, reboot); on Apple Silicon also
     **Reduced Security** with "Allow user management of kernel extensions…"
     as that guide says, and on macOS 13+ the library-validation steps it lists.
   - In BlueBubbles → Settings → Private API: turn it **on**; BlueBubbles
     injects its helper bundle into Messages. "Private API Status" must read
     **Connected**. casa shows a yellow banner "Private API off" or "Private API
     helper not connected" otherwise.
5. **Reachability from CT117**: the simplest is **Tailscale** on the Mac (the
   tailnet already reaches the LAN); use `http://<mac>.<tailnet>.ts.net:1234`
   or the Mac's LAN IP with a DHCP reservation. In BlueBubbles' Connection
   settings choose **"Manual / Dynamic DNS"** (or LAN URL) rather than the
   Cloudflare/ngrok proxy — casa talks to it directly; no public exposure is
   needed. Keep the default port (1234) or note the one you pick.
6. **Keep it awake**: BlueBubbles → Settings → "Keep macOS awake" on;
   System Settings → Energy: prevent automatic sleep, "Start up automatically
   after a power failure"; set BlueBubbles to **start at login**. Stay logged
   in (Messages must be running in a user session).
7. **Auto-update off**: BlueBubbles → Settings → disable auto install of
   updates (a server update can break the Private API helper until it is
   re-checked); macOS automatic major upgrades off too (a macOS upgrade
   re-enables SIP checks and may need a newer helper).
8. **Socket / webhooks**: nothing to add. casa uses BlueBubbles' built-in
   socket.io endpoint (`/socket.io/`, Engine.IO v4) with the same password.
   No webhook needs to be configured. Leave "Encrypt communications" off (that
   is for the Android client's proxy; casa's link is on the tailnet/LAN).
9. Optional: in BlueBubbles settings turn on **HEIC → JPEG conversion** for
   attachments, so photos show in desktop Chrome/Firefox (Safari shows HEIC).

## What the page does

- **List**: pinned first, then newest; unread dot; group names (or the
  members' first names), initials avatars; last message preview; "typing…".
  Search filters names locally and, from 2 characters, searches message text
  (BlueBubbles `message/query` LIKE). ⚙︎ = notification settings.
- **Thread**: pages back 50 at a time as you scroll up, day separators,
  bubbles (blue iMessage / green SMS / grey received), sender names in groups,
  Delivered / Read time / Not delivered on the last sent, typing dots,
  tapbacks shown on bubbles and sent from ♡, reply quotes (↩) and replying,
  Edited / unsent states, link cards, images (thumbnail, tap for full), video,
  audio, files. Hover (desktop) or tap (phone) a bubble for its actions:
  tapback, reply, copy, edit (own, 15 min), undo send (own, 2 min).
  **Tapbacks** (love, like, dislike, laugh, emphasize, question; Private API,
  `message/react`) can be sent three ways: the ☺+ on the hover toolbar (shows your current tapback; the toolbar sits flush against the bubble and stays while the pointer travels to it or its tapback row; reply, copy, edit, undo send are there too) or on tap, **right-click**
  a bubble (desktop), or **press and hold** it (touch). Tapping your current
  tapback again removes it. A refusal (Private API off, Mac error) shows as a
  toast with the reason, never silently.
- **Compose**: Enter sends, Shift+Enter newline (phones: the send button),
  placeholder and send colour say iMessage vs Text Message.
- **Emoji** (`web/assets/imessage-emoji.js` + `imessage-emoji-data.js`, ~37 KB,
  built in: no network, no CDN; generated from the Unicode emoji code points and
  names, plus a hand-kept list of ZWJ sequences, keycaps and ~100 flags).
  - 🙂 beside the input (thread and New message) opens a popover (a bottom sheet
    on a phone): search by name or keyword ("thumbsup", "heart eyes"), tabs for
    smileys, people, animals, food, activities, travel, objects, symbols, flags,
    a **Recently used** row (24, `localStorage` `casa.imessage.emoji.recent`),
    and a skin-tone choice (`casa.imessage.emoji.tone`; applies to people emoji).
    A pick inserts **at the caret** (over a selection), keeps the input focused
    and closes the popover; Esc or a tap outside closes it too.
  - **`:shortcode`**: typing `:smi` (two letters or more, at the start of a word,
    so "12:30" and "http://" are left alone) lists up to 8 matches above the
    input; ↑/↓ move, **Tab or Enter** inserts (Enter does not send while the list
    is open), a tap inserts, Esc dismisses. Names are the Unicode names
    (`:thumbs_up_sign:`) plus common aliases (`:thumbsup:`, `:+1:`, `:fire:`, `:joy:`).
  - **`/query`** (keyboard, desktop): typing `/` at the start of the text or after
    whitespace opens a list at the caret; what you type after it (`/smi`) stays in the
    input as the search (a space may be part of it: `/heart eyes`). Emoji + name per row,
    about 8 visible, the rest scrolls; the first row is highlighted. **Tab / ↓** next,
    **Shift+Tab / ↑** previous (wraps), **Enter** replaces `/query` with the highlighted
    emoji (does not send), **Esc** closes and leaves the text (and stays closed for that
    `/word`), no match or Backspace past the `/` closes it. A bare `/` lists recents.
    `http://x/y`, `1/2`, `and/or` never trigger it, and with no list open Enter still
    sends. Off on touch-only devices (`pointer: fine` only: Enter is a newline there and
    there is no Tab); `:shortcode` and 🙂 work everywhere. `:shortcode` shares the engine
    (`slashAt`/`shortcodeAt` + `popupKey` in `imessage-emoji.js`); there Tab still inserts.
  - **The menu opens instantly**: when the Messages view first renders, an idle callback
    parses the data, precomputes the search words and builds the category grid once as
    real DOM (per skin tone); opening only re-parents it. Sections use
    `content-visibility:auto`. The files are versioned (`?v=`) and the service worker
    serves them cache-first, so nothing is fetched on open. Test: `emojiStats.builds`.
  - **1-3 emoji only** messages are drawn large with no bubble, like iMessage.
  - **Text is never cut inside an emoji.** Server: `clipText()` in
    `src/imessage.ts` (push body, send subject, error detail) and the view's
    `clip()` (reply/quote previews) cut on grapheme boundaries, so a surrogate
    pair, ZWJ family, flag, skin tone or variation selector stays whole. Sent
    text goes to BlueBubbles as UTF-8 JSON untouched (the test sends a family,
    flag, tone, heart, rainbow flag, keycap and astral letters and checks the
    bytes that arrive). List previews are cut by CSS, not by code.
- **Attachments are staged, never sent on paste.** ＋ (pick), paste and
  drag-drop (≤ 100 MB each, several at once) put files in a tray above the
  input: thumbnails for images, name + size chips for other files, each with
  ✕ (Esc removes the newest). Pasting an image with text on the clipboard
  stages the image. Send (button or Enter) uploads the attachments in order,
  then sends the typed text as a **separate text message right after**:
  iMessage through BlueBubbles has no true captions. The send button is on
  when there is text or at least one attachment. A file leaves the tray only
  after its upload succeeds; on failure it stays with the reason and a Retry
  (the caption stays in the box; the later files and the text wait). An
  over-limit file is staged with a plain error and no Retry. Progress is a
  moving "Sending…" bar (fetch has no upload progress). Staged files are per
  chat and live only in the open page. Pin and mute in the thread header.
- **New** (✎, `#imessage/new`): contact search, chips, raw number/email,
  "Will send as iMessage/SMS" from BlueBubbles' availability check.
- **Shortcuts**: ⌘/Ctrl+K or `/` search, ⌘/Ctrl+N new, Alt+↑/↓ previous/next
  conversation, Esc cancels a reply/edit or clears search.
- Effects/subject lines are supported by the API route (`effect`, `subject`)
  but have no UI yet.

### Status banner (never empty-as-success)

| state | banner | what works |
|---|---|---|
| `not_configured` | BlueBubbles is not set up | nothing; list is a 503 with the reason |
| `unreachable` | Mac unreachable (reason) | nothing; calls are 502 with the reason |
| `auth_failed` | BlueBubbles refused casa | nothing (wrong password) |
| `private_api_off` | Private API off | read, send via AppleScript |
| `helper_down` | Private API helper not connected | as above |
| `ok`, link down | Live updates reconnecting | everything; live updates resume after reconnect |
| `ok` | (none) | everything |

The status is probed every 60 s (`ping` + `server/info`) and on "Check again".

### Realtime, reconnect and catch-up

casa-api keeps one socket.io link to the Mac (reconnect with backoff 1 s → 60 s,
jitter, and a watchdog that drops a link that stops pinging). After **every**
(re)connect it asks `message/query {after: lastSeen}` and runs each missed
message through the same path as a live one (de-duplicated by guid), then tells
open pages to refresh. Pages get frames over `WS /api/v1/imessage/stream` and
reconnect themselves too.

### Notifications (2026-12-10)

**Phone push is OFF by default** and stays off: it would duplicate the iPhone's
own iMessage notifications. The code path remains (`pushDecision` in
`src/imessage.ts`, sent through `src/push.ts` as `casa://imessage/<chat>`) behind
the setting **"Push new messages to my phone"** (⚙︎ in Messages; stored as
`phonePush` in `data/imessage.json`; an older saved `push: true` is deliberately
ignored). When on: not own messages, group events, muted chats, not while
Messages is open and visible, nothing older than 15 min; "Hide message text in
phone push" sends "New message".

**Desktop notifications** (`web/assets/imessage-notify.js`) arrive on Devon's
Windows desktop browser/PWA ("at work" = that machine; no location logic). They
run only at desktop width (>= 1024 px, the sidebar badge's gate) and never on a
phone/iPad-width/iOS shell. They ride the badge's socket
(`/api/v1/imessage/stream`), so they work while casa is open in any tab,
including a background tab. Title = sender (+ group), body = text; one
notification per chat (`tag`), so a new message replaces the last. Not shown for
own messages, group events, tapbacks, muted chats, messages older than 5 min
(catch-up), or while the Messages view is open **and** the window is focused.
Clicking one focuses the window and opens that chat.

**To enable (once per browser):** open casa, Messages → ⚙︎ → **Enable desktop
notifications**, then **Allow** in the browser's prompt. Then optionally "Hide
message text on this computer" and "Play a sound". Settings are per browser
(localStorage). If the browser blocked it, the panel says so: allow notifications
for home.devswartz.com in the site settings (lock icon), reload.

**With the tab closed nothing arrives.** That needs Web Push (a push-capable
service worker + VAPID keys + subscriptions stored server-side). casa's
`web/sw.js` only caches the shell and there is no web-push infrastructure, so it
was not built: possible follow-up if Devon wants alerts with casa closed.

### Marking read (clears the iPhone's notification)

Opening a chat (visible and focused) marks it read in casa at once, and, debounced
(0.6 s per chat), calls BlueBubbles `POST /api/v1/chat/:guid/read`, which marks
it read on the Mac so the iPhone's notification clears. **That needs the Private
API.** When it is off (or the Mac refuses) the endpoint answers
`{remote:false, why:'private_api_off'|'mac_refused'}` and the thread shows
*"Marked read in Casa only: turn on Private API to clear iPhone notifications"*.
Casa's own unread state works either way. Research: BlueBubbles' REST API has no
Private-API-free way to mark a chat read (the read endpoint is Private API only;
`message/query`/`chat/query` only read state). The only other route is
UI-scripting Messages on the Mac, which is deliberately not done.

Pins, mutes, read marks and these settings live in `data/imessage.json`
(read marks: "unread" = the last message is incoming and newer than when casa
or the Mac last marked the chat read).

### Attachments

`GET /api/v1/imessage/attachments/<guid>[?thumb=1][&dl=1]`: session required;
inline only for images (not SVG), video and audio; anything else is
`application/octet-stream` as a download; `nosniff`, `CSP sandbox`. Cached on
disk in `data/imessage-cache/` (LRU, cap `CASA_IMESSAGE_CACHE_MB`, files over
100 MB served but not kept, over 400 MB refused), with HTTP Range so iOS can
play video.

## Verification checklist (once the Mac is up)

1. On CT117: `curl -s "http://<mac>:1234/api/v1/ping?password=…"` → `pong`
   (proves reachability; do not paste the password anywhere else).
2. Create `secrets/bluebubbles.json`; open Messages (desktop sidebar): no banner (or a
   clear one). Lab audit shows no password.
3. `GET /api/v1/imessage/status` → `state: ok`, `private_api: true`,
   `helper: true`, `live: true`.
4. Conversation list matches the Mac's Messages (names from Contacts, groups,
   SMS chats green).
5. Open a long thread, scroll up: earlier pages load; day separators right.
6. Send a text to yourself / a test contact; it shows Delivered, then Read.
7. Tapback, reply in thread, edit within 15 min, undo send within 2 min:
   each shows on the iPhone.
8. Typing on the iPhone shows dots in casa; typing in casa shows dots there.
9. Send a photo from desktop (drag-drop and paste) and from the phone (＋).
   Receive a photo, a video (plays on iPhone/iPad), a voice note, a PDF.
10. New conversation to a number with no iMessage: "Will send as SMS"; sends.
11. Phone push is off: lock the phone, have someone message: casa sends no push.
    On the Windows desktop (casa open, another tab): Enable desktop notifications;
    a message shows sender + text, replacing the chat's previous one; click opens
    the chat. Mute the chat / open and focus Messages / "Hide text": none / "New
    message". At phone width nothing shows. With Private API on, reading a chat
    in casa clears the iPhone notification; off, the thread says it is casa-only.
12. Sleep the Mac/stop BlueBubbles: banner "Mac unreachable" within 60 s;
    bring it back, send a message meanwhile from another device: it appears
    (catch-up) without reload.
13. Turn the Private API off: yellow banner, sending still works (AppleScript),
    tapback/reply buttons disappear.
14. As Vida (or any non-admin): `/api/v1/imessage/chats` → 404, no Messages in the sidebar. On a phone width: no Messages item anywhere, `#imessage` goes home.

## Unverified against a real server

Built against BlueBubbles' REST v1 docs and a mock. To confirm on the real Mac:
field names in `server/info` (`private_api`, `helper_connected`), whether
`chat/query` returns `hasUnreadMessage` (casa uses its own read marks
otherwise), tapback `associatedMessageType` as number vs string (both handled),
the `message/query` `where` syntax for search, the multipart field names for
`message/attachment`, the socket.io Engine.IO version (v4 assumed; EIO 3 is
supported: set `CASA_BB_EIO=3`), `chat-read-status-changed`/`typing-indicator`
payload shapes, HEIC/CAF playback in browsers, and link-preview payloads (casa
shows a plain link card from the URL, no rich title/image yet). Contact photos
and group icons are not fetched (initials instead).

## Verified on the real server (2026-12-10)

BlueBubbles 1.9.12 on macOS 15.8.3, Private API deliberately off (no SIP change).
Confirmed: `server/info` fields `private_api`/`helper_connected`/`os_version`/`server_version`;
`chat/query` has no `hasUnreadMessage` (casa's own read marks are used); Engine.IO v4 socket
connects (status `live: true`); banner "Private API off", sends use `method: apple-script`;
tapback/reply/edit/unsend buttons are hidden and the API says why. **Search:** on macOS 13+
`message.text` is NULL for most messages (body is in `attributedBody`, which where-clauses
cannot query), so SQL LIKE alone missed them; casa now also scans the newest 1000 messages
and matches decoded text locally. Not exercised (no sends): attachment upload field names,
typing/read event shapes, HEIC/CAF.

## New message: finding people

`GET /api/v1/imessage/contacts?q=` returns one entry per **person** (`{name, addresses:[{address,label,kind}], rank, recent}`), merged by name, labels cleaned (`mobile`, `home`).
BlueBubbles' `GET /contact` returns the whole address book in one call (no paging); casa caches it 10 minutes (`&fresh=1` reloads; the sheet's Retry uses it).
People already texted (1:1 chats) who are not in the address book are included, and an empty query returns **recents** (last-message order).
Ranking: name prefix, then word-start of every typed word, then substring, then phone digits / email; ties: recent first, then A-Z.
The sheet (`#imessage/new`): To: chip input (several recipients make a group chat via `chat/new` with all addresses), keyboard up/down/Enter/Tab/comma/Backspace/Esc, a multi-address contact expands into a picker, a typed number or email gets a "Send to …" row, iMessage (blue) / SMS (green) pill from `handle/availability/imessage`; SMS only when every recipient is SMS-only.
**The result list can only be as complete as the Mac's address book**: casa shows what BlueBubbles returns. If contacts are missing, check that the Mac's Contacts are signed in to iCloud (System Settings → Apple ID → iCloud → Contacts) and that BlueBubbles has the Contacts permission.

## Texting Android / non-iMessage numbers (SMS) and send errors

**It works only if the Mac can send text messages.** On the iPhone: Settings →
Messages → **Text Message Forwarding** → turn on this Mac. Messages on the Mac
must be signed in. Without that, casa gets an error from the Mac and says so.

How a new message picks the service (server, `IMessage.newChat`): casa asks
the Mac `handle/availability/imessage` for every recipient. One recipient who is
not on iMessage → `chat/new` with `service: "SMS"` (chat guid `SMS;-;+1…`),
same send method as everything else (AppleScript while the Private API is off).
Availability unknown → iMessage, unless the page asked for SMS. Several
recipients with any SMS-only member → refused (`sms_group`, 409) with no send:
group text (MMS) is not supported from casa. An email that is not on iMessage →
`not_imessage` (an email cannot get an SMS). The green SMS pill/chip and send
button show before sending; the bubble footer says "Sent as SMS" (or "Not
delivered · check Text Message Forwarding").

Send errors (`IMessage.sendFailure`) are plain sentences naming the cause and
the next step; BlueBubbles' own text is only the bracketed detail. Codes:
`unreachable` (Mac off / BlueBubbles down), `timeout` (not known whether it
went; look before retrying), `mac_permission` (-1743: allow BlueBubbles under
Automation → Messages), `sms_failed` (Text Message Forwarding), `invalid_address`,
`not_imessage`, `sms_group`, `send_failed`, `private_api_off` (replies, effects,
tapbacks, edit, unsend need the Private API; plain texts do not). The New
message sheet shows the reason inline with **Retry** and keeps the text; the
thread composer keeps the text and shows the reason in a long toast.

Not verified on the real Mac: the exact BlueBubbles error text when forwarding
is off (the mapping treats any BlueBubbles failure on an SMS send as that
cause, with the raw detail attached, so the real text is never hidden).


**`/` search mid-message**: a `/` at the start, after whitespace or after a newline, anywhere in the text at the caret, opens the emoji search; Enter replaces just the `/query` (text after the caret is kept), Esc leaves it as typed. `a/b`, `https://x`, `path/to` never trigger it.
