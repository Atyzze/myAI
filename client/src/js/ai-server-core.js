// What an AI server says, read the same way whichever engine said it (Build 147). No I/O: ai-server.js
// does the talking and hands the answers here. An OpenAI-compatible server (basalt, llama.cpp, vLLM,
// LM Studio) streams server-sent events; they are read into the same events as Ollama's own stream
// (createReplyStreamReader in reply-core.js), so the reply view and what is stored never depend on
// which engine wrote the reply.

export const AI_SERVER_KINDS = Object.freeze(['detect', 'openai', 'ollama']);
export const OPENAI = 'openai';
export const OLLAMA = 'ollama';

export function normalizeServerKind(value) {
    const kind = String(value ?? '').trim().toLowerCase();
    return AI_SERVER_KINDS.includes(kind) ? kind : 'detect';
}

// A server kind that was actually seen (never 'detect'), or null.
export function knownServerKind(value) {
    const kind = normalizeServerKind(value);
    return kind === OPENAI || kind === OLLAMA ? kind : null;
}

export function serverKindLabel(kind) {
    return kind === OLLAMA ? 'Ollama' : 'OpenAI-compatible server';
}

// The page may contact only its own origin (connect-src 'self'), so the AI server is a path on the
// app's own site that the web server passes on. A full address on the same origin is kept as its
// path; anything else falls back, and says so.
export function normalizeAiAddress(value, { origin = '', fallback = '/ai' } = {}) {
    const raw = String(value ?? '').trim();
    const clean = path => (path.replace(/\/+$/, '') || '/');
    if (!raw) return { address: clean(fallback), valid: true };
    if (raw.startsWith('/') && !raw.startsWith('//')) {
        return { address: clean(raw.split(/[?#]/, 1)[0]), valid: true };
    }
    if (/^https?:\/\//i.test(raw) && origin) {
        try {
            const url = new URL(raw);
            if (url.origin === origin) return { address: clean(url.pathname), valid: true };
        } catch (_) {}
    }
    return { address: clean(fallback), valid: false };
}

export function describeAiServer({ kind = null, address = '', setting = 'detect', detected = false } = {}) {
    const where = String(address || '');
    if (setting === 'detect' && !detected) {
        return `No AI server answered at ${where} yet${kind ? `; using ${serverKindLabel(kind)} requests until one does` : ''}.`;
    }
    return `${serverKindLabel(kind)} at ${where} (${setting === 'detect' ? 'detected' : 'chosen here'})`;
}

// Only Ollama serves /api/version, as {"version": "0.40.21"}.
export function isOllamaVersion(payload) {
    return !!payload && typeof payload === 'object' && typeof payload.version === 'string' && payload.version.trim() !== '';
}

function rowsOf(payload) {
    if (Array.isArray(payload)) return payload;
    if (!payload || typeof payload !== 'object') return null;
    if (Array.isArray(payload.data)) return payload.data;
    if (Array.isArray(payload.models)) return payload.models;
    return null;
}

export function isModelListing(payload) {
    return rowsOf(payload) !== null;
}

const positiveInt = value => {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) && n > 0 ? n : null;
};

// The context a model serves, as each engine names it: basalt and OpenRouter `context_length`,
// vLLM `max_model_len`, llama.cpp `meta.n_ctx`, LM Studio `max_context_length`.
export function contextLengthFromModelRow(row) {
    if (!row || typeof row !== 'object') return null;
    return positiveInt(row.context_length)
        ?? positiveInt(row.max_model_len)
        ?? positiveInt(row.meta && row.meta.n_ctx)
        ?? positiveInt(row.loaded_context_length)
        ?? positiveInt(row.max_context_length)
        ?? positiveInt(row.top_provider && row.top_provider.context_length);
}

const ROW_STATES = new Map([
    ['loaded', 'loaded'], ['ready', 'loaded'], ['running', 'loaded'], ['awake', 'loaded'],
    ['loading', 'loading'], ['starting', 'loading'], ['waking', 'loading'],
    ['unloaded', 'unloaded'], ['not-loaded', 'unloaded'], ['not_loaded', 'unloaded'], ['asleep', 'unloaded'],
    ['sleeping', 'unloaded'], ['parked', 'unloaded'], ['idle', 'unloaded'],
    ['failed', 'failed'], ['error', 'failed']
]);

// Whether a listed model is loaded, as the server says it (basalt `status`, llama.cpp's router
// `status.value`, LM Studio `state`): loaded, loading, unloaded or failed; null when it does not say.
export function modelRowState(row) {
    if (!row || typeof row !== 'object') return null;
    if (typeof row.loaded === 'boolean') return row.loaded ? 'loaded' : 'unloaded';
    const raw = row.status && typeof row.status === 'object' ? row.status.value ?? row.status.state : row.status ?? row.state;
    if (typeof raw !== 'string') return null;
    return ROW_STATES.get(raw.trim().toLowerCase()) || null;
}

// The reasoning effort tiers a model takes, highest first with `none` (thinking off) last, as basalt
// lists them in OpenRouter's shape (`reasoning.supported_efforts`).
export function reasoningEfforts(row) {
    if (!row || typeof row !== 'object') return [];
    const list = (row.reasoning && row.reasoning.supported_efforts) || row.supported_reasoning_efforts
        || row.reasoning_efforts || [];
    return Array.isArray(list) ? list.map(item => String(item || '').trim().toLowerCase()).filter(Boolean) : [];
}

export function modelRows(payload) {
    const rows = rowsOf(payload) || [];
    const out = [];
    for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const name = String(row.id || row.name || row.model || '').trim();
        if (!name || out.some(item => item.name === name)) continue;
        const reason = row.reason || (row.status && typeof row.status === 'object' ? row.status.reason : '') || '';
        out.push({
            name,
            contextLength: contextLengthFromModelRow(row),
            state: modelRowState(row),
            reason: typeof reason === 'string' ? reason : '',
            efforts: reasoningEfforts(row)
        });
    }
    return out;
}

// One row of "Loaded on the server". An OpenAI-compatible server says nothing about GPU placement.
export function describeListedModel(row) {
    return {
        name: String(row && row.name || ''),
        sizeBytes: null,
        gpuPercent: null,
        onCpu: false,
        state: (row && row.state) || 'unknown',
        contextLength: (row && row.contextLength) || null
    };
}

// A request for a reply or a translation. A reply sends no output limit and no context size: the
// server owns its context and refuses a prompt that does not fit, and the reply may use the rest.
// Thinking off is said both ways servers read it: `reasoning_effort: "none"` (basalt, OpenRouter)
// and the chat template's `enable_thinking` (Qwen templates on basalt, llama.cpp, vLLM).
export function buildChatRequest({ model, prompt, stream = true, thinking = null, temperature = null, maxTokens = null } = {}) {
    const body = {
        model,
        messages: [{ role: 'user', content: String(prompt ?? '') }],
        stream: !!stream
    };
    if (stream) body.stream_options = { include_usage: true };
    if (temperature !== null && temperature !== undefined) body.temperature = temperature;
    if (Number(maxTokens) > 0) body.max_tokens = Math.floor(Number(maxTokens));
    if (thinking === false) {
        body.reasoning_effort = 'none';
        body.chat_template_kwargs = { enable_thinking: false };
    }
    return body;
}

const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

// A model whose server does not separate its reasoning writes it into the answer between <think>
// tags, at the very start. This splits such text as it arrives: everything inside the leading tags is
// reasoning, the rest is the answer. Text that does not begin with the tag is the answer from the
// first character.
function createThinkSplitter() {
    let mode = 'start';
    let pending = '';
    return {
        push(text) {
            const out = { thinking: '', answer: '' };
            pending += String(text ?? '');
            for (;;) {
                if (mode === 'start') {
                    const lead = pending.replace(/^\s+/, '');
                    if (!lead) return out;
                    if (lead.startsWith(THINK_OPEN)) { mode = 'think'; pending = lead.slice(THINK_OPEN.length); continue; }
                    if (THINK_OPEN.startsWith(lead)) return out;
                    mode = 'answer';
                    continue;
                }
                if (mode === 'think') {
                    const close = pending.indexOf(THINK_CLOSE);
                    if (close >= 0) {
                        out.thinking += pending.slice(0, close);
                        pending = pending.slice(close + THINK_CLOSE.length);
                        mode = 'after';
                        continue;
                    }
                    let keep = 0;
                    for (let n = Math.min(THINK_CLOSE.length - 1, pending.length); n > 0; n--) {
                        if (THINK_CLOSE.startsWith(pending.slice(pending.length - n))) { keep = n; break; }
                    }
                    out.thinking += pending.slice(0, pending.length - keep);
                    pending = pending.slice(pending.length - keep);
                    return out;
                }
                if (mode === 'after') {
                    pending = pending.replace(/^\s+/, '');
                    if (!pending) return out;
                    mode = 'answer';
                    continue;
                }
                out.answer += pending;
                pending = '';
                return out;
            }
        },
        flush() {
            const out = { thinking: '', answer: '' };
            if (mode === 'think') out.thinking = pending;
            else if (mode !== 'after') out.answer = pending;
            pending = '';
            mode = 'answer';
            return out;
        }
    };
}

export function stripLeadingThink(text) {
    const splitter = createThinkSplitter();
    const first = splitter.push(text);
    const last = splitter.flush();
    return { answer: first.answer + last.answer, thinking: first.thinking + last.thinking };
}

function errorMessageOf(value) {
    if (!value) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'object') return String(value.message || value.error || value.reason || value.type || '');
    return String(value);
}

function finishOf(reason) {
    const value = String(reason || '');
    return value === 'max_tokens' ? 'length' : value;
}

// Reads an OpenAI-style stream of server-sent events: `data: {chunk}` lines, a usage chunk after the
// finish (`choices: []`), `data: [DONE]`, and comment lines (`: keep-alive`) that a server sends while
// it swaps models. Emits what createReplyStreamReader emits: thinking (with its text), first-token,
// token, done (with the server's token counts) and error. `done` comes only once the server said the
// reply finished, with a finish_reason or [DONE]; a stream that just stops is left without it, so it
// is read as interrupted.
export function createChatStreamReader() {
    let buffer = '';
    let data = [];
    let text = '';
    let firstTokenSeen = false;
    let thinkingCount = 0;
    let finishReason = null;
    let usage = null;
    let doneSent = false;
    const splitter = createThinkSplitter();

    function thinking(piece, events) {
        if (!piece || firstTokenSeen) return;
        thinkingCount += 1;
        events.push({ type: 'thinking', count: thinkingCount, text: piece });
    }

    function answer(piece, events) {
        if (!piece) return;
        if (!firstTokenSeen) {
            firstTokenSeen = true;
            events.push({ type: 'first-token' });
        }
        text += piece;
        events.push({ type: 'token', token: piece });
    }

    function done(events) {
        if (doneSent) return;
        doneSent = true;
        const tail = splitter.flush();
        thinking(tail.thinking, events);
        answer(tail.answer, events);
        events.push({
            type: 'done',
            doneReason: finishOf(finishReason),
            promptTokens: Math.max(0, Number(usage && usage.prompt_tokens) || 0),
            outputTokens: Math.max(0, Number(usage && usage.completion_tokens) || 0)
        });
    }

    function consume(payload, events) {
        if (payload === '[DONE]') { done(events); return; }
        let obj;
        try { obj = JSON.parse(payload); } catch (_) { return; }
        if (!obj || typeof obj !== 'object') return;
        if (obj.error) {
            events.push({ type: 'error', message: errorMessageOf(obj.error) || 'unknown error' });
            return;
        }
        if (obj.usage && typeof obj.usage === 'object') usage = obj.usage;
        const choice = Array.isArray(obj.choices) ? obj.choices[0] : null;
        if (!choice) return;
        const delta = choice.delta || choice.message || {};
        const reasoning = delta.reasoning_content ?? delta.reasoning ?? delta.thinking ?? null;
        if (typeof reasoning === 'string') thinking(reasoning, events);
        if (typeof delta.content === 'string' && delta.content) {
            const split = splitter.push(delta.content);
            thinking(split.thinking, events);
            answer(split.answer, events);
        }
        if (choice.finish_reason) {
            if (choice.finish_reason === 'error') {
                events.push({ type: 'error', message: 'the server ended the reply with an error' });
                return;
            }
            finishReason = choice.finish_reason;
        }
    }

    function dispatch(events) {
        if (!data.length) return;
        const payload = data.join('\n');
        data = [];
        consume(payload.trim(), events);
    }

    function consumeLine(rawLine, events) {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (line === '') { dispatch(events); return; }
        if (line.startsWith(':')) return;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        let value = colon < 0 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field !== 'data') return;
        data.push(value);
        const joined = data.join('\n').trim();
        if (joined === '[DONE]') { dispatch(events); return; }
        try { JSON.parse(joined); dispatch(events); } catch (_) {}
    }

    return {
        push(chunkText) {
            const events = [];
            buffer += String(chunkText ?? '');
            let newline;
            while ((newline = buffer.indexOf('\n')) >= 0) {
                consumeLine(buffer.slice(0, newline), events);
                buffer = buffer.slice(newline + 1);
            }
            return events;
        },
        flush() {
            const events = [];
            if (buffer) consumeLine(buffer, events);
            buffer = '';
            dispatch(events);
            if (finishReason && !doneSent) done(events);
            return events;
        },
        get text() { return text; }
    };
}

// A finished, non-streamed chat completion: its answer without leading <think> reasoning, the
// reasoning however the server sent it, and how it ended.
export function readChatCompletion(payload) {
    const choice = payload && Array.isArray(payload.choices) ? payload.choices[0] : null;
    const message = (choice && (choice.message || choice.delta)) || {};
    const content = typeof message.content === 'string' ? message.content
        : (choice && typeof choice.text === 'string' ? choice.text : '');
    const split = stripLeadingThink(content);
    const separate = message.reasoning_content ?? message.reasoning ?? '';
    const usage = (payload && payload.usage) || {};
    return {
        text: split.answer.trim(),
        reasoning: `${typeof separate === 'string' ? separate : ''}${split.thinking}`.trim(),
        finishReason: finishOf(choice && choice.finish_reason),
        promptTokens: Math.max(0, Number(usage.prompt_tokens) || 0),
        outputTokens: Math.max(0, Number(usage.completion_tokens) || 0)
    };
}

// The same shape as generationTiming (translate-core.js) reads from Ollama: how long the model spent
// reading and writing, from the server's own `timings` (llama.cpp's `prompt_ms` and `predicted_ms`,
// basalt's `prompt_ms` and `decode_ms`), else the round trip. Such a server does not report a load.
export function chatGenerationTiming(payload, wallMs) {
    const wall = Math.max(0, Math.round(Number(wallMs) || 0));
    const timings = payload && typeof payload.timings === 'object' && payload.timings ? payload.timings : null;
    const number = value => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null);
    const prompt = timings ? number(timings.prompt_ms) : null;
    const decode = timings ? number(timings.decode_ms ?? timings.predicted_ms) : null;
    const reported = prompt !== null || decode !== null;
    return {
        wallMs: wall,
        loadMs: null,
        generateMs: reported ? Math.round((prompt || 0) + (decode || 0)) : wall,
        reported,
        reloaded: false
    };
}

// What a server said when it refused, in its own words: OpenAI's {"error": {"message"}}, Ollama's
// {"error": "..."}, FastAPI's {"detail"}, or a plain-text body. An HTML error page says nothing useful.
export function serverErrorText(bodyText) {
    const raw = String(bodyText ?? '').trim();
    if (!raw) return '';
    let message = '';
    try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
            message = errorMessageOf(parsed.error) || errorMessageOf(parsed.detail)
                || String(parsed.message || parsed.reason || '');
        } else if (typeof parsed === 'string') {
            message = parsed;
        }
    } catch (_) {
        message = raw.startsWith('<') ? '' : raw;
    }
    message = message.replace(/\s+/g, ' ').trim();
    return message.length > 400 ? `${message.slice(0, 399)}…` : message;
}

export function describeRefusal({ who = 'The AI server', status = 0, message = '' } = {}) {
    const code = status ? ` (HTTP ${status})` : '';
    return message ? `${who} refused the request${code}: ${message}` : `${who} request failed${code}`;
}
