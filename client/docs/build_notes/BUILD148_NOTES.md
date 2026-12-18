# myAI Build 148

Two builds were both numbered 147. The one released and running is basalt: replies and live translation through an AI server that can be basalt, Ollama or any OpenAI-compatible server (its notes are BUILD147_NOTES.md). The other was merged on GitHub as 147 but never released: a fullscreen live transcript, and fullscreen views that turn with the phone. Build 148 is the two together, on top of basalt. Nothing of basalt changes; the fullscreen part is described below as it was written for GitHub's 147. Database version stays at 13; nothing stored changes.

## Bringing the two together

- basalt was imported from its release archive (`myAI147.tar.zst`, the `client` folder) as one commit on top of Build 146, and merged with GitHub's main. They overlapped in six files.
- `ARCHITECTURE.md` lists both new module sets; `CHANGELOG.md` keeps basalt's wording for 146 and gains a line for 147.
- `pure.test.mjs` and `baseline-contract.json` keep both builds' new tests and both new contracts, `AI-SERVER-001` and `LIVE-FULLSCREEN-001`.
- Both builds had fixed the same browser-lifecycle check, which waited a fixed 300 ms for a reply to stream into its pop-up. basalt's fix is kept: it waits up to 8 s for both pop-ups, where GitHub's waited 3 s for the reply alone.
- `MUT-FULLSCREEN-TRAP` runs against `pure` instead of reading source, so the ceiling of guards checked only by reading source is 100, one below basalt's 101.
- The fullscreen views were called Build 147 in GitHub's docs; `ARCHITECTURE.md` and `PRIVACY.md` now say 148, the build they first ship in.
- The NixOS module is unchanged, as in basalt: it still serves only `/ollama/`, so a box run from it needs Settings › AI server set to `/ollama` until it serves `/ai/`.

## What the person sees: fullscreen that turns with the phone

- ⛶ sits in the live panel's header, between 📋 and ✕. A tap shows the live transcript and its translation boxes over the whole screen; ⛶ again, now drawn pointing inwards, leaves.
- Tapping the waveform still shows it fullscreen, with the live transcript above it when the live panel is open. ⛶ there switches to the transcript fullscreen.
- Held sideways, either fullscreen view turns to landscape, its top at the edge that is now on top, and the translation boxes spread across the wider screen. Held upright again, it turns back. The rest of the app stays in portrait.
- A tilt has to last a moment (0.3 s) before the view turns, a phone lying flat or caught halfway between upright and sideways keeps the view as it is, and where the system turns the screen by itself (a browser tab with auto-rotate on), the page does not turn it a second time.
- Hiding the live panel (✕ or 📝) leaves the transcript's fullscreen; Stop, a capture failure or the browser leaving fullscreen (Back, Escape) leaves either view. Nothing turns once fullscreen is left.
- On an iPhone, the first fullscreen view asks for access to motion and orientation. Refusing only means the view does not turn.

## How

- `fullscreen-core.js` (new, pure) holds the decisions. `fullscreenAfterTap` and `fullscreenAfterHidden` say what a tap, or a hidden waveform or live panel, leads to. `phoneTurn` works out from the `deviceorientation` angles which way gravity points across the screen, and so whether the phone is upright or which edge is down; `followTilt` waits `TILT_SETTLE_MS` for a new position to hold; `viewTurn` subtracts the screen's own angle, so only what the system has not already turned is turned.
- `main.js` owns the one fullscreen state for both views. While a view is fullscreen, `createPhoneTilt` listens to the tilt sensor and puts the turn on the root element as `data-turn="90"` or `"-90"`. It stops listening, and removes the attribute, as soon as fullscreen is left. Where the browser grants fullscreen, the screen is held as it is (`screen.orientation.lock` with its current type), so the system does not also turn the page. `screen.orientation.unlock()` is no longer used.
- The CSS lays a turned view out landscape (100vh wide, 100vw high) and turns it a quarter about the middle of the screen. In the waveform's split view the transcript takes the half that is now the top and the waveform the other. The waveform's canvas measures its laid-out size as before, so it is drawn landscape at full resolution.
- `live-scribe.js` sends `myai-live-scribe-hidden` whenever the live panel is hidden, and `setLiveScribeFullscreen` marks the page and the button.

## Tests for the fullscreen views

`pure`: what each tap leads to, including a second tap where the browser refused fullscreen and ⛶ in the waveform's split view; a hidden waveform leaving either view and a hidden live panel leaving only its own; the turn for a phone upright, sideways either way, leaning back, upside down, flat, halfway and without a sensor; a tilt that must hold, a wobble that restarts the wait, and a screen already turned by the system.

`live-scribe-unit`: pausing and closing the live panel tell the page it was hidden.

`static-integrity`: the toggle, the hidden-view listeners and the turned layouts are wired as described, and `unlock()` is gone.

`user-journeys`: in Chromium on a 393 × 850 phone, with the tilt sensor set through DevTools: ⛶ sits between 📋 and ✕; it fills the screen; held sideways each way, the transcript is laid out landscape with its header on the side that is now the top; upright again it is portrait; a second tap leaves; nothing turns afterwards; the fullscreen waveform turns with the transcript above it; ⛶ there switches to the transcript, still turned; and Stop leaves fullscreen and turns the page back.

Eight new mutation guards: the transcript's fullscreen outliving the panel or a Stop, ⛶ leaving instead of switching, the panel hiding silently, the turn the wrong way, a turn without waiting, a flat phone turning the view, and a screen turned twice. `MUT-FULLSCREEN-TRAP` now runs against `pure` instead of reading the source, so the ceiling of guards checked only by reading source goes down to 100; `MUT-ROTATION-LEFT-ON` and `MUT-FULLSCREEN-HIDDEN-IGNORED` follow the code they guard to its new place. Contract `LIVE-FULLSCREEN-001` is new, and `UI-ROTATION-001` and `FULLSCREEN-ENDS-WITH-WAVEFORM-001` now cover both views.

22 suites passed (strict gate) in 13 min 26 s; slowest mutation-guards (8 min 10 s)
