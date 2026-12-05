# CasaHub dictation (iOS)

The mic button in the Claude chat composer. The composer is **native**
(`ios/Casa/ComposerBar.swift`, `ComposerModel.swift`), drawn below the
WKWebView. The page only says whether a chat is open (`casaComposer` messages,
see `web/assets/app.js` `NATIVE_BRIDGE`). Dictation never goes through the
web view, and no page uses the Web Speech API. Every other text field in the
app is a web input and uses the system keyboard's own dictation key, which
Casa does not touch.

Code: `ios/Casa/Dictation.swift` (engine, session, recogniser),
`ios/Casa/ComposerCore.swift` (`DictationInsert`, `DictationTranscript`,
`DictationWatchdog`, `DictationProblem`, all pure and covered by tests),
`ios/Casa/DictationAudio.swift` (the session settings and the remote-play
quiet window). Tests: `ios/CasaTests/ComposerTests.swift`,
`DictationAudioTests.swift`, `DictationReliabilityTests.swift`.

## States

| State | Button | Meaning |
|---|---|---|
| idle | `mic` outline | not dictating |
| pending | `mic` outline | waiting on the Speech / Microphone permission alerts (first use) |
| recording | filled, pulsing with the level | an attempt is listening |
| draining | outline | stop was tapped; the last words and punctuation (the final result) may still land, for up to 5 s |
| denied | dimmed to 35% | a permission is refused or restricted. A tap says why |

One dictation is made of one or more **attempts**, each with a fresh
`AVAudioEngine`, request and recognition task. A new attempt starts when:

- on-device recognition errors or stays mute before any words: Apple's
  server is tried once, and the bar says "Trying Apple's speech service…"
- the audio route changes (AirPods, a car, the web view's audio): the engine
  is rebuilt. At most 3 rebuilds per dictation.
- audio stops arriving, the engine stops, or something changes the session
  category (the watchdog checks every 4 s, **with or without words**)
- a task that placed words ends on its own, for example at the ~1 minute
  server limit or with a final result after a pause: dictation carries on
  until stop is tapped

Each new attempt re-anchors the insert after the words already placed, so
earlier text is never replaced. `DictationTranscript` also spots a new
transcript starting inside one task after a pause (the build 89 fix).

## Failure modes, and what the bar says

Every one of these ends the dictation with a line above the bar for about
5 s, and an `NSLog` line starting `[Dictation]`.

| Cause | Line |
|---|---|
| Speech Recognition or Microphone refused | "Dictation needs Microphone and Speech Recognition for Casa in Settings." |
| restricted (Screen Time, a profile) | "Dictation is blocked on this phone …" |
| recogniser unavailable (offline with no on-device model, Siri & Dictation off) | "Dictation unavailable: speech recognition is not available right now …" |
| session or engine would not start, no input | "Dictation unavailable: the audio session / microphone would not start (…)" |
| no buffers, or only digital silence, after one engine restart | "… no audio is reaching it from the microphone" / "… sending only silence" |
| audio stalled more than 3 times | "… the microphone stopped sending audio" |
| quiet with no words for about 8 s, on-device and then on the server | "… it heard no speech. Is the right microphone in use? …" |
| speech heard but no words, after the server retry | "… it heard you but recognised no words" |
| a long pause (about 32 s) after words | "Dictation stopped after a long pause." |
| call, Siri or alarm interruption | "Dictation stopped: a call, Siri or another app took the microphone." |
| media services reset | "Dictation stopped: the phone's audio system restarted. Tap the mic again." |
| any other task error | the system's description plus domain and code, e.g. `(kAFAssistantErrorDomain 1700)` |

**Build 91 symptom: "the icon changes colour and nothing else".** The
no-words watchdog answered `wait` whenever the audio was live but quieter
than its "speaking" bar (-32 dBFS). It did that for ever, with no message.
It also never noticed audio that stopped arriving after the first few
buffers, and an empty partial result switched it off. All three are fixed:
quiet is capped, stalls are checked on every tick, and only results that
contain words count.

## Audio session

The app's category is `.playback` from launch (7975aab: audiobooks keep
playing when the phone locks), but it is not activated at launch. Dictation
switches to `.playAndRecord` with `[.duckOthers, .defaultToSpeaker,
.allowBluetooth]`. It activates, and on stop it deactivates **without**
`.notifyOthersOnDeactivation`, then puts the previous category back. That
means it never resumes another app's audio (7821d64). Deactivation is
skipped while Casa's own audiobook is playing, because deactivating would
stop it. The audiobook ignores remote "play" commands while the mic is live
and for 2 s after. Live Activities and the OBD bridge (CoreBluetooth) do not
use the audio session.

## Verify on a device

Devon's script, about 5 minutes. If anything fails, note the exact line the
bar showed. A Mac with Console.app filtered on `[Dictation]` shows the full
story.

1. Open a Claude chat. Tap the mic and say a sentence. Words should appear
   within about 2 s. Tap stop: the punctuation settles and the mic goes back
   to an outline.
2. Tap the mic, say a sentence, wait 5 s, then say another. Both sentences
   stay.
3. Tap the mic and keep talking (or read something aloud) for about 90 s.
   Dictation should not stop by itself at around 60 s, and all the text
   should stay.
4. Tap the mic and say nothing. Within about 20 s a line should appear
   ("heard no speech"), and the mic should reset. It must never stay lit
   with no line.
5. Tap stop, then tap the mic again at once. It should start listening
   again.
6. With AirPods connected, repeat step 1. Then take one AirPod out while
   dictating: dictation should either carry on or show a line.
7. Play music in Apple Music, open Casa, dictate, then stop. The music
   should dip while dictating and come back to its normal level. It must not
   start if it was paused.
8. Start an audiobook in Casa, dictate a sentence, then stop. The book
   should keep playing.
9. Turn Speech Recognition for Casa off in Settings, then tap the mic. The
   mic should be dimmed and the bar should show the Settings line.
10. Turn on Airplane Mode and dictate. Either words appear (on-device) or a
    line says why.
