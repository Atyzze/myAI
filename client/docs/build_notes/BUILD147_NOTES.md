# myAI Build 147

Replies and live translation could only go to Ollama. They now go to an AI server that can be basalt, Ollama, or any server with an OpenAI-compatible API (llama.cpp, vLLM, LM Studio), and the default model is `qwen4`. basalt takes over Ollama's port, so going back to Ollama is stopping one service and starting the other: the app notices by itself. Database version stays at 13; nothing stored changes.

## What the person sees

- Settings › Server has a new **AI server** row: an address, `/ai` by default, and the kind of server: **Detect** (the default), **OpenAI-compatible** or **Ollama**. The address is a path on the app's own site, because the page may contact nothing else; a full address on another site is not taken, and the row says why.
- The row says which server answered, for example "OpenAI-compatible server at /ai (detected)" or "Ollama at /ai (detected)". Detect asks again whenever Settings opens and every ten minutes, so stopping basalt and starting Ollama on the same port needs no change in the app.
- The model list shows the context the server reports for each model ("qwen4 · 262,144 tokens"), and the line under it says the selected model's context. "Loaded on the server" works for both engines; only Ollama reports how much of a model is on the GPU.
- The default model is `qwen4`, the name basalt's alias and Ollama's tag share, so the model chosen in a browser works on either engine. A model chosen before this build is carried over once from its old setting; a browser that chose another model keeps it until `qwen4` is picked in Settings.
- With basalt, a reply streams with its thinking folded above it, as with Ollama. A model basalt has not loaded yet is asked for anyway, since basalt loads it for the request, and the reply's progress line says it is loading.
- A server that refuses a request, such as a prompt with no room in its context or a model it does not serve, is quoted in the error: "Reply server refused the request (HTTP 400): …".

## How

- `ai-server.js` (new) holds the only code that talks to the AI server: an OpenAI-compatible adapter and an Ollama adapter behind one interface (`models`, `loaded`, `replyCeiling`, `planReply`, `createStreamReader`, `ensureReady`, `warm`, `translate`, `refusal`, `forget`). On Detect it asks `GET /api/version` (only Ollama serves it), then `GET /v1/models`. A detected kind holds for ten minutes; when nothing answers, the kind last detected in this browser is used and the address is asked again after 30 seconds.
- `ai-server-core.js` (new, no I/O) reads OpenAI-style server-sent events into the same events as Ollama's stream: reasoning in `reasoning_content`, `reasoning` or leading `<think>` tags (also split across chunks), keep-alive comments skipped, the usage chunk after the finish, and `[DONE]`. A stream that stops with neither a finish reason nor `[DONE]` is interrupted. It also reads model rows (`context_length`, `max_model_len`, `meta.n_ctx`, load state, reasoning tiers), builds request bodies and extracts a server's error text.
- On the OpenAI path the server owns the context: the app reads `context_length` from `/v1/models` and fits the prompt into it, and sends no context size and no output limit with a reply. Translation sends `temperature: 0`, a bounded `max_tokens` and thinking off (`reasoning_effort: "none"` and `chat_template_kwargs.enable_thinking: false`, asked again without them on a 400), and reads its speed from the server's `timings`.
- `reply.js` names no API, route, `num_ctx` or `keep_alive` any more; it chooses the model, builds the prompt and reads the events. `chooseReplyModel` treats `qwen4` and `qwen4:latest` as one model and sends the server's own spelling.
- `set-ollama-model` becomes `set-ai-model` (migrated once at start-up, `migrateStoredSettings`), with `set-ai-url` and `set-ai-server` beside it. `CONFIG.OLLAMA_URL` becomes `CONFIG.AI_URL` (`/ai`); `sw.js` leaves `/ai` to the network instead of `/ollama` and caches the two new modules.
- Docs: `PROTOCOL.md` (the AI server, both adapters), `OPERATIONS.md` (an nginx example for basalt, with the `Host` and `Origin` it needs), `README.md`, `ARCHITECTURE.md`, `PRIVACY.md`.
- The NixOS module is unchanged and still serves only `/ollama/`; a box needs Settings › AI server set to `/ollama` until it serves `/ai/`.

## Tests

`pure`: basalt's stream (reasoning, answer, finish, usage chunk, `[DONE]`), keep-alive comments and events split anywhere, a finish without `[DONE]`, a stream with neither (interrupted), `<think>` tags split across chunks, an answer that only contains the tag later, CRLF, a mid-stream error; model rows as basalt, llama.cpp and vLLM write them; request bodies for a reply and a translation; finished completions and their timings; refusal texts from OpenAI, Ollama, FastAPI, HTML and plain text; addresses on and off the site; model names with and without `:latest`.

`translate-request`: Detect finds Ollama by `/api/version`, and basalt where it is not served; a translation to basalt goes to `/ai/v1/chat/completions` with the selected model, no sampling noise, thinking off, room for every line and none of Ollama's fields; its speed comes from basalt's timings; a server that refuses the thinking-off fields is asked again without them; a refusal is quoted; warming a loaded model sends nothing and an unloaded one gets a one-token request; "loaded" lists what basalt says is loaded.

`app-behaviour`: the old model setting is carried over once and never overrides a newer choice; Settings shows "OpenAI-compatible server at /ai (detected)", the context of each model and what is loaded; a basalt reply goes to the chat completions route with no context size and no output limit and is stored with its reasoning; a transcript longer than the server's context is condensed to it; the usage count teaches the token estimate; a refusal is quoted and nothing stored; a stream without a finish is interrupted; an unloaded model is asked for with the wait said; with basalt stopped and Ollama on the same address, Settings finds Ollama and its GPU placement.

`service-worker`: `/ai` and Detect's question are left to the network.

`browser-lifecycle`, `user-journeys`, `shell-update`: their stand-in servers answer at `/ai`. The browser-lifecycle check "reply tokens render in the popup even when the stream is re-initialised after opening" waited a fixed 300 ms; under the test browser both pages are hidden, so the pop-up gets no frames and the page's timers run about once a second, and the tokens arrived about 2.6 s later. It now waits for them. It failed the same way on Build 146.

Nine mutation guards follow code that moved (MUT-TRANSLATE-SPLITS-MODEL, MUT-MODEL-PREFLIGHT-UNWIRED, MUT-TRANSLATE-OWN-CONTEXT, MUT-WARMUP-DEFAULT-CONTEXT, MUT-REPLY-OWN-CONTEXT, MUT-SETTINGS-WRITE-ALL, MUT-REPLY-EARLY-CANCEL-IGNORED, MUT-FIRST-BYTE-FIXED, MUT-DEFAULT-MODEL-UNDOCUMENTED), and MUT-SW-API-CACHE now names the `/ai` route. Nine new guards, under the new contract AI-SERVER-001, cover reasoning read as the reply, a stream taken as finished without a finish, the usage chunk ignored, `<think>` tags left in the reply, an output limit sent to basalt, the server's context ignored, Detect skipping `/api/version`, a refusal's words dropped, and the old model setting not carried over.

22 suites passed (strict gate) in 12 min 55 s; slowest mutation-guards (7 min 46 s)
