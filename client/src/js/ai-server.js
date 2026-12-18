// The only code that talks to the AI server (Build 147). Two adapters stand behind one interface:
// one for any OpenAI-compatible server (basalt, llama.cpp, vLLM, LM Studio) and one for Ollama's own
// API, which alone reports GPU placement and takes a context size per request. Settings names the
// address and the kind, or leaves the kind on Detect: then /api/version, which only Ollama serves,
// is asked first, and /v1/models after it.
//
// The interface: models, loaded, replyCeiling, planReply, createStreamReader, ensureReady, warm,
// translate, refusal and forget. reply.js chooses the model and builds the prompt; what goes over
// the wire, and every route, is decided here.

import { CONFIG, getSetting, readStored, writeStored } from './config.js';
import { OPENAI, OLLAMA, normalizeServerKind, knownServerKind, normalizeAiAddress, isOllamaVersion,
         isModelListing, modelRows, describeListedModel, buildChatRequest, createChatStreamReader,
         readChatCompletion, chatGenerationTiming, serverErrorText, describeRefusal } from './ai-server-core.js';
import { createReplyStreamReader, contextLengthFromShow, describeLoadedModel, estimateNumCtx,
         replyContextCeiling } from './reply-core.js';
import { loadedModelNames, isModelResident, nextModelStep, describeModelLoad, describeModelFailure,
         sameModel, MODEL_KEEP_ALIVE, AI_NUM_CTX, AI_MAX_NUM_CTX, firstByteTimeoutMs,
         FIRST_BYTE_WAIT_WHEN_MODEL_RELOADS_MS } from './model-ready-core.js';
import { generationTiming, translationOutputLimit } from './translate-core.js';
import { boxCapabilities } from './capabilities.js';
import { abortError } from './jobs.js';

const LOOKUP_TIMEOUT_MS = 5000;
const MODELS_TTL_MS = 60000;
const READY_TTL_MS = 30000;
// Ollama only: the reply's output limit, thinking included. An OpenAI-compatible server gets none.
const REPLY_NUM_PREDICT = 10240;

// A detected kind holds for ten minutes, so a server swapped on the same address (basalt stopped,
// Ollama started) is found again without a reload; Settings asks again whenever it opens. When
// nothing answers, the kind last seen is used and the address is asked again after half a minute.
const DETECT_TTL_MS = 10 * 60 * 1000;
const DETECT_RETRY_MS = 30 * 1000;
export const LAST_DETECTED_KEY = 'ai-server-detected';

function linked(signal) {
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    if (signal) {
        if (signal.aborted) ctrl.abort();
        else signal.addEventListener('abort', onAbort, { once: true });
    }
    return { ctrl, release: () => { if (signal) signal.removeEventListener('abort', onAbort); } };
}

async function lookup(url, signal = null, timeoutMs = LOOKUP_TIMEOUT_MS) {
    const { ctrl, release } = linked(signal);
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetch(url, { method: 'GET', signal: ctrl.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
    } finally {
        clearTimeout(timer);
        release();
    }
}

function postJson(url, body, signal) {
    return fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal
    });
}

function sleep(ms, signal) {
    return new Promise(resolve => {
        const timer = setTimeout(resolve, ms);
        if (signal) signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
}

async function readRefusal(res) {
    try { return serverErrorText(await res.text()); } catch (_) { return ''; }
}

function emptyTranslation(model, { thinking, truncated }) {
    const error = new Error(thinking
        ? `${model} returned reasoning and no translation`
          + `${truncated ? ' (it ran out of output budget while thinking)' : ''}`
        : `${model} returned an empty response${truncated ? ' (it ran out of output budget)' : ''}`);
    error.name = 'EmptyTranslation';
    return error;
}

async function translationRefused(res) {
    const message = await readRefusal(res);
    return new Error(`Translation failed (HTTP ${res.status})${message ? `: ${message}` : ''}`);
}

// ─── OpenAI-compatible: basalt, llama.cpp, vLLM, LM Studio ──────────────────────────────────────

function openAiAdapter(base) {
    const url = path => `${base}${path}`;
    let listing = { at: 0, rows: null };
    let ready = { model: null, at: 0 };

    async function rows({ fresh = false, signal = null } = {}) {
        if (!fresh && listing.rows && (Date.now() - listing.at) < MODELS_TTL_MS) return listing.rows;
        const list = modelRows(await lookup(url('/v1/models'), signal));
        listing = { at: Date.now(), rows: list };
        return list;
    }
    const rowOf = (list, model) => list.find(row => sameModel(row.name, model)) || null;

    async function sendTranslation(model, prompt, expectedLines, signal, { thinking = false, onTiming = null } = {}) {
        const started = Date.now();
        const res = await postJson(url('/v1/chat/completions'), buildChatRequest({
            model, prompt, stream: false, thinking, temperature: 0,
            maxTokens: translationOutputLimit(expectedLines)
        }), signal);
        if (!res.ok) {
            // A server that knows no way to switch thinking off may refuse the fields that ask for it.
            if (res.status === 400 && thinking === false) {
                return sendTranslation(model, prompt, expectedLines, signal, { thinking: null, onTiming });
            }
            throw await translationRefused(res);
        }
        const data = await res.json();
        if (typeof onTiming === 'function') {
            try { onTiming(chatGenerationTiming(data, Date.now() - started)); } catch (_) {}
        }
        const read = readChatCompletion(data);
        if (read.text) return read.text;
        throw emptyTranslation(model, { thinking: !!read.reasoning, truncated: read.finishReason === 'length' });
    }

    return {
        kind: OPENAI,
        base,
        // A model that is not loaded is loaded by the request for it; the server holds the request
        // (basalt sends keep-alive comments meanwhile) instead of refusing it.
        loadsWithRequest: true,

        async models() {
            return (await rows()).map(row => ({ name: row.name, contextLength: row.contextLength }));
        },

        async loaded() {
            const list = await rows({ fresh: true });
            const stated = list.some(row => row.state !== null);
            return (stated ? list.filter(row => row.state === 'loaded' || row.state === 'loading') : list)
                .map(describeListedModel);
        },

        // The server owns the context: the prompt is fitted into what /v1/models reports for the model.
        async replyCeiling(model) {
            try {
                const row = rowOf(await rows(), model);
                if (row && row.contextLength) return row.contextLength;
            } catch (_) {}
            return AI_MAX_NUM_CTX;
        },

        planReply({ model, prompt, ceiling, tokenScale = 1, outputReserve = 0 }) {
            const needed = estimateNumCtx(prompt, {
                headroomTokens: outputReserve, minCtx: AI_NUM_CTX, maxCtx: Math.max(AI_NUM_CTX, ceiling), tokenScale
            });
            const firstByteMs = firstByteTimeoutMs(needed, CONFIG.REMOTE_FIRST_BYTE_TIMEOUT_MS);
            return {
                url: url('/v1/chat/completions'),
                body: buildChatRequest({ model, prompt, stream: true }),
                limits: { numCtx: ceiling, numPredict: 0 },
                contextTokens: ceiling,
                readyLimits: {},
                firstByteMs,
                coldFirstByteMs: Math.max(firstByteMs, FIRST_BYTE_WAIT_WHEN_MODEL_RELOADS_MS)
            };
        },

        createStreamReader: createChatStreamReader,

        // true when the server says the model is loaded; 'loading' when it will load it for the
        // request; false when it cannot tell (the listing did not answer, or does not name the model).
        async ensureReady(model, onProgress = () => {}, signal = null) {
            if (!model) return false;
            if (ready.model && sameModel(ready.model, model) && (Date.now() - ready.at) < READY_TTL_MS) return true;
            let row;
            try {
                row = rowOf(await rows({ fresh: true, signal }), model);
            } catch (_) {
                if (signal && signal.aborted) throw abortError();
                return false;
            }
            if (!row) return false;
            if (row.state === 'failed') {
                throw new Error(`${model} could not be loaded on the server${row.reason ? `: ${row.reason}` : ''}.`);
            }
            if (row.state === 'loaded' || row.state === null) {
                ready = { model, at: Date.now() };
                return true;
            }
            onProgress(`Loading ${model} on the server...`);
            return 'loading';
        },

        async warm(model, signal) {
            if (await this.ensureReady(model, () => {}, signal) === true) return true;
            const res = await postJson(url('/v1/chat/completions'), buildChatRequest({
                model, prompt: 'ok', stream: false, thinking: false, temperature: 0, maxTokens: 1
            }), signal);
            if (!res.ok) throw new Error(describeRefusal({ who: 'The AI server', status: res.status, message: await readRefusal(res) }));
            ready = { model, at: Date.now() };
            return true;
        },

        translate(model, prompt, expectedLines, signal, { onTiming = null } = {}) {
            return sendTranslation(model, prompt, expectedLines, signal, { thinking: false, onTiming });
        },

        async refusal(res, who = 'Reply server') {
            return describeRefusal({ who, status: res.status, message: await readRefusal(res) });
        },

        forgetReady() { ready = { model: null, at: 0 }; },
        forget() {
            listing = { at: 0, rows: null };
            ready = { model: null, at: 0 };
        }
    };
}

// ─── Ollama ─────────────────────────────────────────────────────────────────────────────────────

function ollamaAdapter(base) {
    const url = path => `${base}${path}`;
    let tags = { at: 0, models: null };
    let ready = { model: null, at: 0 };
    // The largest context each model supports, as /api/show reports it. Asked once per model; a
    // server that does not answer leaves the app's own ceiling in place.
    const contexts = new Map();

    async function contextLength(model) {
        if (contexts.has(model)) return contexts.get(model);
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), LOOKUP_TIMEOUT_MS);
        let length = null;
        try {
            const res = await postJson(url('/api/show'), { model }, ctrl.signal);
            if (res.ok) length = contextLengthFromShow(await res.json());
        } catch (_) {
            length = null;
        } finally {
            clearTimeout(timer);
        }
        if (length != null) contexts.set(model, length);
        return length;
    }

    async function readLoadedNames(signal) {
        return loadedModelNames(await lookup(url('/api/ps'), signal));
    }

    function requestModelLoad(model, signal, numCtx = AI_NUM_CTX) {
        return postJson(url('/api/generate'),
            { model, prompt: '', keep_alive: MODEL_KEEP_ALIVE, options: { num_ctx: numCtx } }, signal);
    }

    function releaseModel(model) {
        return postJson(url('/api/generate'), { model, prompt: '', keep_alive: 0 }).catch(() => null);
    }

    async function ensureReady(model, onProgress = () => {}, signal = null, limits = {}) {
        const budgetMs = Number(limits.budgetMs) || CONFIG.MODEL_LOAD_BUDGET_MS;
        const graceMs = Number(limits.graceMs) || CONFIG.MODEL_SWAP_GRACE_MS;
        const numCtx = Number(limits.numCtx) || AI_NUM_CTX;
        if (!model) return false;
        if (ready.model && sameModel(ready.model, model) && (Date.now() - ready.at) < READY_TTL_MS) return true;

        let loaded = [];
        try {
            loaded = await readLoadedNames(signal);
        } catch (_) {
            return false;
        }
        if (isModelResident(loaded, model)) {
            ready = { model, at: Date.now() };
            return true;
        }

        const started = Date.now();
        const loadCtrl = new AbortController();
        const onAbort = () => loadCtrl.abort();
        if (signal) {
            if (signal.aborted) throw abortError();
            signal.addEventListener('abort', onAbort, { once: true });
        }

        let settled = false;
        let loadError = null;
        const load = requestModelLoad(model, loadCtrl.signal, numCtx)
            .then(res => { settled = true; if (!res.ok) loadError = new Error(`HTTP ${res.status}`); })
            .catch(err => { settled = true; loadError = err; });

        let released = false;
        let probeFailures = 0;
        try {
            for (;;) {
                onProgress(describeModelLoad({
                    model, waitedMs: Date.now() - started, released, loaded
                }));
                await Promise.race([load, sleep(CONFIG.MODEL_PROBE_MS, signal)]);
                if (signal && signal.aborted) throw abortError();

                try {
                    loaded = await readLoadedNames(signal);
                    probeFailures = 0;
                } catch (_) {
                    probeFailures++;
                }

                const step = nextModelStep(
                    { wanted: model, loaded, waitedMs: Date.now() - started, released, probeFailures },
                    { budgetMs, graceMs }
                );
                if (step.action === 'ready') {
                    ready = { model, at: Date.now() };
                    return true;
                }
                if (settled) {
                    if (loadError) throw loadError;
                    ready = { model, at: Date.now() };
                    return true;
                }
                if (step.action === 'release') {
                    released = true;
                    for (const other of step.release) await releaseModel(other);
                    continue;
                }
                if (step.action === 'unreachable' || step.action === 'too-slow') {
                    loadCtrl.abort();
                    throw new Error(describeModelFailure(step.action, { model, waitedMs: Date.now() - started }));
                }
            }
        } finally {
            if (signal) signal.removeEventListener('abort', onAbort);
        }
    }

    async function sendTranslation(model, prompt, expectedLines, signal, { think = false, onTiming = null } = {}) {
        const body = {
            model,
            prompt,
            stream: false,
            keep_alive: MODEL_KEEP_ALIVE,
            ...(think === false ? { think: false } : {}),
            options: {
                temperature: 0,
                num_ctx: AI_NUM_CTX,
                num_predict: translationOutputLimit(expectedLines)
            }
        };
        const started = Date.now();
        const res = await postJson(url('/api/generate'), body, signal);
        if (!res.ok) {
            if (res.status === 400 && think === false) {
                return sendTranslation(model, prompt, expectedLines, signal, { think: null, onTiming });
            }
            throw await translationRefused(res);
        }
        const data = await res.json();
        const text = String(data.response || '').trim();
        if (typeof onTiming === 'function') {
            try { onTiming(generationTiming(data, Date.now() - started)); } catch (_) {}
        }
        if (text) return text;
        throw emptyTranslation(model, {
            thinking: !!String(data.thinking || '').trim(), truncated: data.done_reason === 'length'
        });
    }

    return {
        kind: OLLAMA,
        base,
        loadsWithRequest: false,

        async models() {
            if (!tags.models || (Date.now() - tags.at) >= MODELS_TTL_MS) {
                const data = await lookup(url('/api/tags'));
                tags = { at: Date.now(), models: (data.models || []).map(item => item && item.name).filter(Boolean) };
            }
            return tags.models.map(name => ({ name, contextLength: contexts.get(name) ?? null }));
        },

        async loaded() {
            const data = await lookup(url('/api/ps'));
            return (data.models || []).map(describeLoadedModel).filter(Boolean);
        },

        // Never more than the model supports, nor than the box has memory for when the box chose it.
        async replyCeiling(model) {
            const caps = boxCapabilities();
            return replyContextCeiling({
                model,
                modelMax: model ? await contextLength(model) : null,
                boxModel: caps.llm,
                boxMax: caps.maxContext,
                fallback: AI_MAX_NUM_CTX,
                sameModelFn: sameModel
            });
        },

        // Every request asks for the same context (AI_NUM_CTX) unless the prompt needs more, because
        // Ollama reloads a model whenever the context it is asked for changes.
        planReply({ model, prompt, ceiling, tokenScale = 1, outputReserve = 0 }) {
            const numCtx = estimateNumCtx(prompt, {
                headroomTokens: outputReserve, minCtx: AI_NUM_CTX, maxCtx: ceiling, tokenScale
            });
            const firstByteMs = firstByteTimeoutMs(numCtx, CONFIG.REMOTE_FIRST_BYTE_TIMEOUT_MS);
            return {
                url: url('/api/generate'),
                body: {
                    model,
                    prompt,
                    options: { num_ctx: numCtx, num_predict: REPLY_NUM_PREDICT },
                    keep_alive: MODEL_KEEP_ALIVE,
                    stream: true
                },
                limits: { numCtx, numPredict: REPLY_NUM_PREDICT },
                contextTokens: numCtx,
                readyLimits: { numCtx },
                firstByteMs,
                coldFirstByteMs: firstByteMs
            };
        },

        createStreamReader: createReplyStreamReader,
        ensureReady,

        async warm(model, signal) {
            const res = await requestModelLoad(model, signal, AI_NUM_CTX);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            ready = { model, at: Date.now() };
            return true;
        },

        translate(model, prompt, expectedLines, signal, { onTiming = null } = {}) {
            return sendTranslation(model, prompt, expectedLines, signal, { onTiming });
        },

        async refusal(res, who = 'Reply server') {
            return describeRefusal({ who, status: res.status, message: await readRefusal(res) });
        },

        forgetReady() { ready = { model: null, at: 0 }; },
        forget() {
            tags = { at: 0, models: null };
            ready = { model: null, at: 0 };
        }
    };
}

// ─── Which server ───────────────────────────────────────────────────────────────────────────────

const adapters = new Map();

function adapterFor(kind, base) {
    const key = `${kind}|${base}`;
    if (!adapters.has(key)) adapters.set(key, kind === OLLAMA ? ollamaAdapter(base) : openAiAdapter(base));
    return adapters.get(key);
}

export function aiAddress() {
    const origin = typeof location !== 'undefined' && location ? location.origin : '';
    return normalizeAiAddress(getSetting('set-ai-url'), { origin, fallback: CONFIG.AI_URL }).address;
}

export function aiServerSetting() {
    return normalizeServerKind(getSetting('set-ai-server'));
}

// Ollama answers /api/version; an OpenAI-compatible server lists its models at /v1/models (Ollama
// does too, which is why the version is asked first). null when neither answers.
export async function detectServerKind(base, signal = null) {
    try {
        if (isOllamaVersion(await lookup(`${base}/api/version`, signal))) return OLLAMA;
    } catch (_) {}
    try {
        if (isModelListing(await lookup(`${base}/v1/models`, signal))) return OPENAI;
    } catch (_) {}
    return null;
}

let current = null;
let pending = null;

export async function aiServer({ fresh = false } = {}) {
    const base = aiAddress();
    const setting = aiServerSetting();
    const key = `${setting}|${base}`;
    if (!fresh && current && current.key === key && (Date.now() - current.at) < current.ttlMs) return current.adapter;
    if (setting !== 'detect') {
        current = { key, at: Date.now(), ttlMs: Infinity, adapter: adapterFor(setting, base), detected: false };
        return current.adapter;
    }
    if (pending && pending.key === key) return pending.promise;
    const promise = (async () => {
        const kind = await detectServerKind(base);
        if (kind) writeStored(LAST_DETECTED_KEY, kind);
        const use = kind || knownServerKind(readStored(LAST_DETECTED_KEY)) || OLLAMA;
        current = { key, at: Date.now(), ttlMs: kind ? DETECT_TTL_MS : DETECT_RETRY_MS, adapter: adapterFor(use, base), detected: !!kind };
        return current.adapter;
    })().finally(() => { if (pending && pending.promise === promise) pending = null; });
    pending = { key, promise };
    return promise;
}

// What Settings shows: the kind in use, at which address, and whether it was detected or chosen.
export async function aiServerState({ fresh = false } = {}) {
    const adapter = await aiServer({ fresh });
    return {
        kind: adapter.kind,
        address: adapter.base,
        setting: aiServerSetting(),
        detected: !!(current && current.adapter === adapter && current.detected)
    };
}

export function forgetAiServer() {
    current = null;
}

export function forgetServerCaches() {
    for (const adapter of adapters.values()) adapter.forget();
}

// Ollama's load supervision, by address, for the code and tests that drive it directly.
export function ensureModelReady(base, model, onProgress = () => {}, signal = null, limits = {}) {
    return adapterFor(OLLAMA, String(base || '').replace(/\/+$/, '')).ensureReady(model, onProgress, signal, limits);
}
