# myAI Build 149

One correction to recording: a microphone that is already muted when the recording starts is reported.

## Muted from the start

A phone whose microphone is switched off, or taken by a call, hands the app a track that is muted already, and no `mute` event follows. `initAudioStream` notices that and sets `AppState.trackMuted`, but `startRecording` cleared it again a few lines later, when it set up the capture watchdog. So the one case the check was written for said nothing: the waveform was flat, the recording ran on, and it was saved as complete. A microphone muted later was reported as it should be.

The flag is now cleared before the stream is opened instead of after. The warning shows at the first tick of the watchdog, and the recording is marked as missing audio.

## On the box

The box (`nix/module.nix`) now serves `/ai/`, where this app has looked for its AI server since Build 147; it still served only `/ollama/`, so on a new box replies and live translation found nothing. `/ollama/` stays for pages of older builds. Both pass on only what the app asks for (`/api/version`, `tags`, `ps`, `show`, `generate`, `/v1/models` and `/v1/chat/completions`), and only from the app's own pages: before, anyone on the network could pull and delete models. `box/tests/test_box_modules.py` reads the routes this app uses out of `src/js/ai-server.js` and fails when the box does not serve one of them.

## Tests

- `storage-paths`: the real `startRecording` over stand-ins for the browser's audio: a track muted from the start is reported while recording and the recording is marked incomplete; the next one, with the microphone on, is not.
- One new mutation guard, `MUT-CAPTURE-MUTED-AT-START-FORGOTTEN`, under `CAPTURE-HEALTH-001`.

22 suites passed (strict gate) in 12 min 35 s; slowest mutation-guards (7 min 23 s)
