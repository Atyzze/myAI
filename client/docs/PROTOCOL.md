# Protocols

## VTS transcription

`POST /transcribe`

- request body: raw WAV bytes;
- format: 16 kHz, mono, signed 16-bit PCM;
- `Content-Type: audio/wav`;
- optional `X-Transcription-Language` header when language is explicitly selected;
- no multipart/form-data;
- no retention/backup field.

The client expects JSON containing transcript text and/or `segments`, plus optional language and diarization data. Requests are made with browser caching disabled. A segment without text (`text: null` or missing) is read as an empty one.

A server with more work than it can take may answer `503` or `429`. The transcription after a recording then sends half as many chunks at once, and a chunk turned away while another chunk of the same transcription is at the server waits for that one to come back and asks again. Any other failure is retried after 1.5 s and 5 s, a timeout after 20 s and 45 s.

VTS exposes `/healthz` for deployment verification. The browser does not use health metadata as a substitute for transcription results.

## AI server

Replies and live translation go to one AI server through the same-origin route in Settings › AI server, `/ai` by default (`CONFIG.AI_URL`). Settings selects one AI model, and that same model handles both replies and live translation; translation uses its own prompt and output budget, but not a separate model choice. `src/js/ai-server.js` is the only code that talks to the server, through one of two adapters: an OpenAI-compatible one (basalt, llama.cpp, vLLM, LM Studio) and one for Ollama's own API.

### Which server

Settings › AI server is **Detect** (the default), **OpenAI-compatible** or **Ollama**. Detect asks `GET /api/version`, which only Ollama serves (`{"version": "..."}`), then `GET /v1/models`, which Ollama also serves and so is asked second. A detected kind holds for ten minutes and is asked again whenever Settings opens, so an engine swapped on the same address is found without a reload. When neither answers, the kind last detected in this browser (`localStorage` key `ai-server-detected`) is used, else Ollama, and the address is asked again after 30 seconds.

### OpenAI-compatible (basalt)

- Models: `GET /v1/models`, read once a minute at most. Each row's `id` is the model name; its context is `context_length` (basalt, OpenRouter), `max_model_len` (vLLM), `meta.n_ctx` (llama.cpp) or `max_context_length` (LM Studio); its load state is `status` (`loaded`, `loading`, `unloaded`, `failed`, `starting`; llama.cpp's router writes `status.value`); its reasoning tiers are `reasoning.supported_efforts`. "Loaded on the server" lists the rows whose state is loaded or loading; such a server reports no GPU placement.
- Replies: `POST /v1/chat/completions` with `{model, messages: [{role: "user", content}], stream: true, stream_options: {include_usage: true}}`. The server owns the context: the prompt is fitted into the model's `context_length`, keeping 10,240 tokens for the reply as with Ollama, and no context size and no output limit are sent. The stream is read as server-sent events: comment lines (basalt's `: keep-alive` while it swaps models) are skipped; reasoning arrives in `delta.reasoning_content` (basalt, llama.cpp), `delta.reasoning`, or as leading `<think>…</think>` in `delta.content`, and is kept as the reply's thinking, never as its text; `finish_reason` and the usage chunk after it (`choices: []`, `usage.prompt_tokens`, `usage.completion_tokens`) end the reply, and so does `data: [DONE]`. A stream that stops with neither a finish reason nor `[DONE]` is stored as interrupted. `finish_reason: "length"` with no output limit sent means the server's context ran out. A model the server lists but has not loaded is asked for anyway, since basalt loads it for the request; its first byte gets the long wait (3 minutes).
- Translation: the same route, not streamed, with `temperature: 0`, `max_tokens` of 160 per line plus 128 (at most 4,096), and thinking off said both ways servers read it: `reasoning_effort: "none"` and `chat_template_kwargs: {enable_thinking: false}`. A 400 answer to that is asked once more without the two fields. Its speed is read from the server's `timings` (`prompt_ms` with basalt's `decode_ms` or llama.cpp's `predicted_ms`), else from the round trip.
- Warm-up before translation boxes: nothing when the server reports the model loaded, else a one-token request for it.

### Ollama

The same route is used for model discovery (`/api/tags`), loaded-model state and GPU placement (`/api/ps`), the model's own maximum context (`/api/show`) and generation (`/api/generate`). Every generate request, including the empty preload, sends the same `num_ctx` (16,384), because Ollama reloads a model when the requested context differs from the one it was loaded with. A reply whose prompt does not fit asks for more, up to a ceiling: the model's own maximum (`context_length` from `/api/show`), and the box's `maxContext` from `/capabilities` when the box chose that model, otherwise 32,768. A reply keeps 10,240 tokens for its output (`num_predict`), thinking included. A thinking model streams its reasoning in `thinking` before any `response`. Translation sends `think: false` (and is asked again without it on a 400) and reads `load_duration`, `prompt_eval_duration` and `eval_duration` from the non-streamed response to tell a model load apart from translation time.

### Both

The prompt is budgeted with a per-model correction learned from the server's real prompt count (`prompt_eval_count`, or `usage.prompt_tokens`), kept in `localStorage` under `ai-token-scale`. The reply's context size is estimated by counting Latin letters at about 3.3 per token, spaces as free, and digits, symbols and long letter-and-digit runs at one token each. When a reply stops because its context or its output limit was reached, a notice says which. A stream that ends without the server saying it finished keeps what arrived, with a notice that it was interrupted. The reply stores how it ended (`end: { state, reason }`, absent for a whole reply), and the view and the recording show it. A server that refuses a request is quoted: its `{"error": {"message"}}`, `{"error": "..."}` or `{"detail"}`, or a plain-text body, follows the status in the error the person sees. A translation request is given 20 seconds plus 3 seconds per line; running out of that time is reported as a timeout, not as a cancel.

## Box capabilities

A myAI box (the Nix image in the repository) measures its hardware at boot and serves the result at the same-origin `/capabilities` as JSON: `tier`, `summary`, `whisper`, `llm` (the AI model it pulled, or null), `diarization`, `maxPanels`, `translateInFlight`, `transcribeConcurrency`, and plain-language `warnings` and `notes`. The page fetches it once at startup and never waits for it. The limits only ever lower the app's own: translation boxes (fewer than 2 means none), translations in flight (never below one) and transcription sections in parallel. The warnings are shown in Settings under "This box". Every field is read defensively; a missing or malformed field is no limit, and a server without the route (anything other than a box) changes nothing.

## Same-origin deployment

Production deployments normally reverse-proxy `/transcribe` and `/ai` (and on a box, `/capabilities`) from the same origin that serves this static application. `sw.js` explicitly excludes these routes from shell caching.
