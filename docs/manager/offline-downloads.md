# Offline downloads for Movies & TV: scope

Status: **built, not released** (2026-12-24). Phases 1 to 3 are done; 3b (home-speed
downloads) is not. Devon chose no device test, 1080p by default, and cellular allowed.
**Nothing has run on a real iPhone or been compiled by Xcode yet.** The section "As built"
is current; the sections after it are the original scope, kept for the evidence, and "As
built" wins where they differ. Evidence labels: **[measured]** = run against the live
server that day, **[code]** = read in this repo, **[docs]** = vendor documentation or
developer forums, **[assumed]** = not proven.

## As built

| Part | Where |
|---|---|
| Routes | `docs/movies-tv-api.md`, "Offline downloads" |
| Server rules (sizes, tickets, slots, newest wins) | `src/movies-offline.ts` |
| Download button, sheet, season and next 3 | `web/assets/movies-downloads.js` |
| Phone rules and records, tested on Linux | `ios/Casa/DownloadCore.swift`, `ios/LinuxTests/downloads.sh` |
| Transfers | `ios/Casa/DownloadManager.swift` |
| Player, Downloads screen, "Casa could not be loaded" | `DownloadPlayer.swift`, `DownloadsView.swift` |

**What changed from the scope**

- **H.264, not HEVC**, for converted copies: the HEVC playlist mislabels its bit depth.
- **1080p needs about 4.85 Mbit/s**, not 4: below that Jellyfin drops the picture to 720p by
  itself. A 2h07 film is about **5.2 GB**, not 3.8. Small (720p) is about 2.4 Mbit/s. **[measured]**
- **Cellular is on by default.** A setting turns it off. From 300 MB the app asks first, with
  the size: Download Now, Wait for Wi-Fi or Cancel. A download begun on Wi-Fi goes on over
  cellular while the setting is on.
- **Tickets.** The page gets a signed ticket, and the app trades it for a fresh URL when the
  download really starts. Queued items therefore hold no server key and survive a key change.
- Pause, resume, delete and play are on the native screen, not in the bridge.
- **AV1 with HDR is refused**, with the reason: Jellyfin here converts it with wrong colours.
  Today that is one title. Streaming it to a device without AV1 has the same fault.

**Behaviour to know**

- One title at a time. A paused one holds the queue, also when it belongs to the other person
  on the same phone, who is not told why.
- On cellular, a title that waits for Wi-Fi lets a later one that need not go first. Its
  "Download now" button takes the wait back.
- Woken before the phone's first unlock, the app cannot read the list. It leaves the file
  alone, saves nothing, and tries again when opened.
- A failed transfer starts again from the beginning. Force-quitting Casa stops it.
- "Wait for Wi-Fi" starts when Casa is next open on Wi-Fi, not by itself in the background.
  The same goes for a retry after "someone is already downloading".
- A finished file counts as Ready only if iOS says it plays offline and it has at least 97% of the
  running time. Files iOS removed show "Removed by iOS".
- Watched means 90%, as in Jellyfin. "Delete after watching" is off by default and acts when
  the player closes at or past 90%; closing a rewatch early keeps the file.
- Positions go from the phone to casa. The phone does not fetch a newer position from casa.
- Signing out hides a person's downloads and keeps the files.
- Streaming fix made on the way: Jellyfin ignored the chosen audio and subtitle track unless
  `MediaSourceId` was sent, so `play()` now sends it.

**To check on the first real iPhone build**

1. Xcode builds it and the unit tests pass.
2. A copied episode and a converted film finish with the phone locked.
3. Both play in airplane mode, with the chosen subtitles, and turn to landscape.
4. The cellular question appears, and Wait for Wi-Fi waits.
5. Force-quit shows the stopped message; Download again works.
6. Opening Casa with no network shows "Casa could not be loaded" with Downloads.
7. A position watched offline appears in Jellyfin afterwards, for the right person.
8. Closing the player with its X and with a swipe both save the position, and another title
   plays afterwards. The code relies on `willEndFullScreenPresentation` being called for a
   player presented this way, which Apple does not document.
9. Pause, wait a few minutes, resume: Apple does not document `suspend()` for these transfers.
10. On iOS 17 a finished file is found (`didFinishDownloadingTo`); iOS 18 and later also use
    `willDownloadTo`.
11. With several titles queued and the phone locked, see when the next one starts: Apple says
    a transfer started in the background may be put off by iOS.

## Recommendation

Build it **natively in CasaHub**, with the web UI as the front door.

1. The Movies & TV page gets a Download button and quality choice.
2. casa asks Jellyfin for a phone-sized **HLS** stream and gives the URL to the app.
3. The app downloads it with Apple's offline-HLS API (`AVAssetDownloadURLSession`), which
   continues in the background, and plays it with `AVPlayer`.
4. A small **native** Downloads screen lists, plays and deletes files, and works with no
   network at all.
5. Watched position is queued on the phone and sent to that person's Jellyfin user later.

It needs **an App Store release**. A casa deploy alone cannot give Devon a usable version.
Nothing is stored on CT117, and video never passes through it.

**Decide first:** the download API needs a real iPhone to test, and TestFlight is retired.
See "Decisions for Devon".

## 1. How playback works today

- `POST /api/v1/movies/items/:id/play` (`src/movies.ts` `play()`) sends Jellyfin an iPhone
  profile (`src/media-profile.ts`) and returns a URL. MP4 plays directly, MKV becomes fMP4
  HLS with the video copied, and unsupported audio is converted. **[code]**
- Bytes go phone to Jellyfin directly. The player is a web `<video>`
  (`web/assets/movies-player.js`), including inside CasaHub. Only audiobooks are native. **[code]**
- Each casa person maps to their own Jellyfin user. The credential is one server API key
  with no user, so casa writes each person's resume point itself. **[code, measured]**
- Stream URLs **contain that server key**. A queued download would keep it on the phone
  until it finishes, and changing the key would break queued downloads. **[code]**
- `home.devswartz.com` resolves to Cloudflare even on home DNS, so casa sees a public
  address. All 7 phone plays in the audit log were classed "away". Assume downloads use the
  tunnel (plan 14-15 Mbit/s) even at home, unless Phase 3 adds a LAN path. **[measured]**

## 2. Can Jellyfin make a phone-sized file?

Yes, through HLS. Jellyfin is 10.11.11. Both people already have download, transcode and
remux permission. **[measured]**

| Route | Result | Verdict |
|---|---|---|
| `/Items/{id}/Download` | Original file only, resumable **[docs: source]** | No: mostly MKV, which iPhones do not play; 4K films average 29 GB |
| `/Videos/{id}/stream.mp4` transcode | Right size, but `Accept-Ranges: none`, no length, fragmented MP4, HEVC tagged `hev1` **[measured]** | No: cannot resume or show true progress, and Apple players need `hvc1` |
| **HLS (`main.m3u8`)** | Complete VOD playlist, `hvc1`, each segment has a length; jumping to segment 100 and back to 6 worked **[measured]** | **Use this** |

Conversion speed on CT102's Intel GPU, with the host already busy (load 18-22) **[measured]**:

| Source | Output | Speed | 2h07 film |
|---|---|---|---|
| 4K Dolby Vision, 54 GB | H.264, 5 Mbit/s asked | ~11x real time | ~11 min |
| same | HEVC, 3 Mbit/s asked | ~7x | ~18 min |

HDR was converted to SDR in these files. Each speed is one sample.

Details the implementation must handle:

- **Set the maximum width explicitly.** Jellyfin picks its own size from the bitrate: the
  5 Mbit/s H.264 test came out 720p, and an 8 Mbit/s HEVC HLS request came out 1440p.
- **Ask for subtitles explicitly.** With a text subtitle selected, the playlist had no
  subtitle track until `SubtitleMethod=Hls&SubtitleStreamIndex=N` was added to the URL.
  **Today's streaming player probably has the same fault; check it separately.**
- The converted HEVC playlist says 10-bit while the video is 8-bit. Confirm AVPlayer
  accepts it; H.264 is the fallback.
- Image subtitles (PGS) would need burning in. 277 of 601 items also have a text track;
  4 have only image subtitles. Offer text tracks only at first.

### Quality choices

| Choice | How | Film 2h07 | Episode 46 min |
|---|---|---|---|
| **Standard (default)** | 1080p HEVC, 4 Mbit/s total | ~3.8 GB | ~1.4 GB |
| Small | 720p HEVC, 2 Mbit/s total | ~1.9 GB | ~0.7 GB |
| Original video | copied untouched, only if the source is 6 GB or less | source size | ~0.9 GB average at 1080p |

If the source is already smaller than the chosen size, copy it: it is faster and loses
nothing. That covers most TV: all 322 1080p episodes are under 4 GB and 8 Mbit/s. This
converts only the phone's copy and never the library file.

At 14 Mbit/s a Standard film takes about 36 min and an average 1080p episode about 9 min.

## 3. Web or native?

| | Web only | Native |
|---|---|---|
| Open the app with no network | **No.** The shell loads the remote site, and service workers do not run in this web view (`web/assets/shell.js` notes it) | Yes |
| Continue when locked or closed | No, the page is suspended | Yes, iOS runs the transfer; force-quitting cancels it |
| Storage | About 15% of disk per site in non-browser apps; iOS may delete it **[docs: WebKit]** | Free space; iOS may delete it only when critically low |
| Offline HLS | Would need custom segment storage and playback | Built in |
| Release | casa deploy | App Store |

App-Bound Domains could enable service workers, but needs an app release anyway, restricts
navigation, and still gives no background download. Rejected.

A plain background `URLSession` file download was the native alternative. It needs a
finished MP4, so CT102 would need a conversion queue, storage and cleanup. Keep it as the
**fallback** if offline HLS fails Phase 0.

## 4. Design

### Server (casa)

- `POST /api/v1/movies/items/:id/download` `{quality, audio_index?, subtitle_index?}`
  returns `{download_id, url, item, estimated_bytes, method}`. Same `media` gate, person
  mapping and audit as `/play`. Each download gets its own Jellyfin device ID so it cannot
  stop that person's streaming session.
- `POST /api/v1/movies/offline/progress` takes `{event_id, item_id, position_sec, played,
  occurred_at}` in batches and is safe to repeat.
- casa keeps no video and no list of what is on a phone.

### App

- A `casaDownloads` bridge, following `casaAudio`: `start`, `pause`, `resume`, `delete`,
  `list`, `play`, plus state events. Old app versions lack it, so the web shows no button.
- `DownloadStore`: a small index file, posters and iOS-managed media. Do not move the media
  files; Apple forbids it. Recheck `isPlayableOffline` before showing "Ready".
- One download at a time. Extend the existing background-session handler in
  `CasaApp.swift`, which the location collector already uses, routing by session ID.
- `AVPlayerViewController` for playback. The iPhone app is portrait-only (`Info.plist`), so
  the player needs its own landscape rule.
- If the page cannot load, show the native Downloads screen instead of a dead page.

### Downloads screen

- Rows: poster, title, size, quality, watched position, and a state: Waiting for Wi-Fi,
  Downloading N%, Ready, or Failed with the reason.
- Total used and phone space free. Swipe to delete, Delete watched, Delete all.
- Settings: default quality and **Wi-Fi only (on by default)**.
- Refuse to start unless the estimate plus 2 GB is free, and say why.
- TV: single episodes first, then "Download next 3" and "Download season".

### Devon and Vida

Every download, position and queued update carries the casa person who started it. Lists
show only the signed-in person's items. Offline, the app uses the last person confirmed
online. Signing out hides downloads but does not delete them. If both download the same
film on one phone, it is stored twice; that keeps deletion simple.

### Expiry and watched state

- **No time expiry.** These are Devon's own files. Offer "Delete after watching", off by
  default.
- On reconnect, send queued positions **before** refreshing from the server.
- Newest wins: apply an offline position only if `occurred_at` is later than Jellyfin's
  `LastPlayedDate`. `writeResume` always stamps the current time today, so it needs an
  `occurred_at` argument.
- Never turn "watched" back to "unwatched" from an offline event.
- If a title leaves the library, the phone copy stays playable and its sync is dropped
  with a visible note.

## 5. Server load

- **CT117:** two small JSON routes, no video. 8.8 GB was free; this adds nothing material.
- **CT102 disk:** Jellyfin keeps the whole conversion in its transcode folder until the
  session ends (segment deletion is off). It is on the root disk, with 29 GB free. Allow
  **one active download per person, two in total**, and refuse if free space is short.
- **Never copy a large original this way.** Copying a 54 GB film would exceed that disk,
  hence the 6 GB cap. **Ordinary home streaming of a large MKV may already carry this risk;
  check it separately.**
- **CT102 GPU:** tested one conversion at a time, or one plus a short HLS request. The effect
  on someone streaming at the same time is unmeasured.
- **Upload:** a download can fill the uplink and hurt an away stream or cameras. Offer
  "Download overnight" later if it does.
- **DAS drives:** a download reads the file once, then the phone plays locally. Check that
  the drive watchdog treats a download as legitimate use, because no playback is reported.

## 6. Phases and effort

Times are for a Casa worker agent, including tests. They are estimates, and exclude
waiting for Devon, Apple or a free Mac runner. An iOS CI run takes 12-20 min (last 8 runs).

| Phase | Contents | Ships by | Worker time |
|---|---|---|---|
| **0. Device proof** | Minimal app build: download one copied episode and one converted film; lock the phone, drop Wi-Fi, play in airplane mode with subtitles | Test build on Devon's iPhone | ~1 h |
| **1. Server and web** | Both routes, size limits, web buttons hidden without the bridge | casa deploy (invisible until Phase 2) | ~30-45 min |
| **2. Native MVP** | Bridge, downloads, player, offline screen, per-person store, position sync, films and single episodes | **App Store release** | ~2-4 h, mostly CI rounds |
| **3. Extras** | Season download, delete after watching | Mostly casa deploy, if Phase 2's bridge accepts queues | ~1 h |
| **3b. Home-speed downloads** | Use Jellyfin's LAN address at home; needs the local-network prompt and an HTTP exception | App Store release | ~1 h |

Go or no-go after Phase 0. If offline HLS fails, use the prepared-MP4 fallback; add about
2 h and a storage decision on CT102.

Batch Phase 2 with other native changes. **Submission is not authorised** and needs Devon's
explicit request. App Review also needs something to try: the demo library serves a
20-second MP4, so it needs a small HLS sample or the feature must be hidden there.

## 7. Risks

| Risk | Effect | Response |
|---|---|---|
| Offline HLS misbehaves with Jellyfin's live-made playlist **[assumed]** | Main design fails | Phase 0 before anything else |
| Jellyfin stops an idle conversion while iOS pauses a long download **[assumed]** | Stall or retry | Segment jumps already restart correctly; test a long pause |
| Server key inside the download URL | Key change breaks queued items; key sits on the phone | Request a fresh URL on retry; per-person tokens are supported but are Devon's credential step |
| App Review questions downloading video | Delay or rejection | Describe it as the household's own media server; provide a demo sample |
| iOS removes files when storage is critically low | Missing film on a trip | Recheck on launch and show "Removed by iOS" |
| Force-quitting the app cancels downloads | Surprise | Say so once in the UI; offer Resume |

## Decisions for Devon

1. **How to test on a real iPhone?** Recommended: allow one TestFlight or development build
   for Phase 0. Without it, the first real test is the App Store release itself.
2. **Is Standard (1080p, about 4 GB a film) the right default?** Recommended: yes.
3. **Wi-Fi only by default?** Recommended: yes.

## Sources

- Tests: `/stream.mp4` and HLS requests to CT102 on 2026-12-24, 15-45 s each, sessions
  stopped and the transcode folder confirmed empty afterwards.
- [Apple: offline HLS guide](https://developer.apple.com/library/archive/documentation/AudioVideo/Conceptual/MediaPlaybackGuide/Contents/Resources/en.lproj/HTTPLiveStreaming/HTTPLiveStreaming.html)
- [WebKit: storage policy](https://webkit.org/blog/14403/updates-to-storage-policy/)
- [Apple forum: service workers in WKWebView](https://developer.apple.com/forums/thread/781744)
- [Jellyfin 10.11 source](https://github.com/jellyfin/jellyfin/tree/release-10.11.z)
  (`LibraryController.cs`, `FileStreamResponseHelpers.cs`, `EncodingHelper.cs`)
