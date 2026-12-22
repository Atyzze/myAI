# VTS Build 24

Build 24 stops working for clients that have gone away, and fetches its models
at an exact version.

- a request whose client closed the connection (a timeout, a closed tab, a
  recording that was stopped) was transcribed to the end all the same, and every
  request after it waited. The model now stops after the segment it is on, does
  not begin at all when the client left while it waited, and speaker embeddings
  are skipped. The log line is `event=transcribe_abandoned status=499`. Audio is
  wiped as for any other request;
- at most `MAX_REQUESTS` (32) requests are worked on or wait at one time; one
  more is answered `503` with `Retry-After: 2`. The app halves how much it sends
  at once on a 503, and the folder pipeline tries again later;
- the no-store headers are set by a plain ASGI wrapper instead of
  `@app.middleware("http")`: behind that kind a handler cannot see that its
  client has disconnected. The headers are the same, on every answer;
- `install.py` fetched whatever the model repositories had as newest. A speaker
  model carries code (the classes its `hyperparams.yaml` names, pickled `.ckpt`
  files), so whoever could change the repository could run code here. Both
  models are now fetched at the commit in `PINNED_REVISIONS`.
  `WHISPER_MODEL_REVISION` and `EMBED_MODEL_REVISION` still choose another, and
  a repository of your own without one still means its newest version. Installed
  models are left alone.

On the box, `myai-models` fetches the same commits (`box/myai_probe.py`), once
more for a speaker model whose version was not noted, and the service can reach
nothing but this machine (`IPAddressDeny`).

Tests: `test_abandoned_requests.py` covers the stop between segments, a request
abandoned while it waited, and the wiped audio with the standard library alone;
where FastAPI and Uvicorn are installed it also runs the server itself, with
only the model stood in for, and leaves in the middle of a request and sends
more than it takes. The installer's pins are held against the box's in
`box/tests/test_box_modules.py`.

108 tests passed
