import { CONFIG, getSetting, uid, confirmServerProcessing, SETTINGS_DEFAULTS,
         readStored, writeStored } from './config.js';
import { dbExec, dbUpdate } from './db.js';
import { buildBudgetedPrompt, chooseReplyModel, isFallbackChoice, replyOutcome,
         nextTokenScale, DEFAULT_TOKEN_SCALE } from './reply-core.js';
import { shouldRetryGenerate, describeFirstByteTimeout, MODEL_GENERATE_ATTEMPTS } from './model-ready-core.js';
import { aiServer, forgetServerCaches } from './ai-server.js';
import { translationTimeoutMs, translationTimeoutError } from './translate-core.js';
import { beginJob, endJob, abortError } from './jobs.js';
import { replyStreamInit, replyStreamModel, replyStreamAppend, replyStreamDone,
         replyStreamStats, replyStreamThinking } from './live-tabs.js';

// Room kept for the reply when the prompt is fitted into the model's context, thinking included.
const OUTPUT_RESERVE = 10240;

const TRANSLATE_LOAD_BUDGET_MS = 60000;
const TRANSLATE_LOAD_GRACE_MS = 20000;

// How much the model's real prompt count runs over the app's estimate, per model, kept between
// visits so the next long prompt is budgeted with it from the start.
const TOKEN_SCALE_KEY = 'ai-token-scale';

function readTokenScales() {
    try {
        const parsed = JSON.parse(readStored(TOKEN_SCALE_KEY) || '{}');
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
        return {};
    }
}

function tokenScaleFor(model) {
    const value = Number(readTokenScales()[model]);
    return Number.isFinite(value) && value > 0 ? nextTokenScale(value, 0, 0) : DEFAULT_TOKEN_SCALE;
}

function learnTokenScale(model, estimatedTokens, actualTokens) {
    const scales = readTokenScales();
    scales[model] = nextTokenScale(tokenScaleFor(model), estimatedTokens, actualTokens);
    writeStored(TOKEN_SCALE_KEY, JSON.stringify(scales));
}

let _replyChoice = { stored: null, model: null, server: null };

// The model replies and translation use: the one chosen in Settings when the server has it, else the
// default, else the nearest one it has. The server is asked once a minute at most.
async function resolveReplyModel(server) {
    const stored = getSetting('set-ai-model');
    if (_replyChoice.model && _replyChoice.stored === stored && _replyChoice.server === server) return _replyChoice.model;

    try {
        const installed = (await server.models()).map(item => item.name);
        const chosen = chooseReplyModel(installed, stored, SETTINGS_DEFAULTS['set-ai-model']);
        const replacingDefault = stored === SETTINGS_DEFAULTS['set-ai-model'];
        if (chosen && chosen !== stored && (replacingDefault || !isFallbackChoice(chosen, stored, installed))) {
            writeStored('set-ai-model', chosen);
        }
        _replyChoice = { stored, model: chosen || stored, server };
        return _replyChoice.model;
    } catch (_) {
        return stored;
    }
}

export async function loadedModels() {
    const server = await aiServer();
    return server.loaded();
}

export async function warmAiModel(signal) {
    const server = await aiServer();
    const model = await resolveReplyModel(server);
    if (!model) return false;
    return server.warm(model, signal);
}

export function forgetModelChoices() {
    _replyChoice = { stored: null, model: null, server: null };
    forgetServerCaches();
}

export async function translateLines(prompt, expectedLines, signal, { onTiming = null } = {}) {
    const server = await aiServer();
    const model = await resolveReplyModel(server);
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    if (signal) {
        if (signal.aborted) ctrl.abort();
        else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
        await server.ensureReady(model, () => {}, ctrl.signal,
                                 { budgetMs: TRANSLATE_LOAD_BUDGET_MS, graceMs: TRANSLATE_LOAD_GRACE_MS });
    } catch (_) {}
    const timeoutMs = translationTimeoutMs(expectedLines);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
    try {
        return await server.translate(model, prompt, expectedLines, ctrl.signal, { onTiming });
    } catch (err) {
        if (timedOut && !(signal && signal.aborted)) throw translationTimeoutError(timeoutMs);
        throw err;
    } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
    }
}

function getTargetTranscript(rec, dropTId) {
    if (!rec || !rec.transcripts || rec.transcripts.length === 0) return null;
    return rec.transcripts.find(item => item.id == dropTId) || rec.transcripts[0];
}

function getChain(rec) {
    return rec.contextChain ? rec.contextChain : (rec.context ? [rec.context] : []);
}

function fetchWithTimeout(url, options, timeoutMs, ctrl, jobSignal, timeoutMessage = '') {
    return new Promise((resolve, reject) => {
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            ctrl.abort();
        }, timeoutMs);
        fetch(url, options).then(resolve, error => {
            if (timedOut && !(jobSignal && jobSignal.aborted)) {
                const failure = new Error(timeoutMessage
                    || `Reply server did not respond within ${Math.round(timeoutMs / 1000)} seconds.`);
                failure.name = 'ReplyFirstByteTimeout';
                reject(failure);
            } else reject(error);
        }).finally(() => clearTimeout(timer));
    });
}

function readWithIdleTimeout(reader, timeoutMs, ctrl) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            ctrl.abort();
            reject(new Error(`Reply stream was idle for ${Math.round(timeoutMs / 1000)} seconds.`));
        }, timeoutMs);
        reader.read().then(resolve, reject).finally(() => clearTimeout(timer));
    });
}

export async function runSummary(recId, progressCallback, dropTId) {
    if (!confirmServerProcessing()) throw abortError('Server processing cancelled.');
    const ctrl = beginJob('r', recId);
    let rec, targetT, budget, model, ceiling, tokenScale, server;
    try {
        server = await aiServer();
        rec = await dbExec(CONFIG.STORE_REC, 'get', recId);
        targetT = getTargetTranscript(rec, dropTId);
        if (!targetT) throw new Error('Need a transcript first.');
        model = await resolveReplyModel(server);
        if (ctrl.signal.aborted) throw abortError();
        ceiling = await server.replyCeiling(model);
        tokenScale = tokenScaleFor(model);
        // The budget is in estimated tokens; the scale turns the room the model really has into
        // the estimate's units, so the reply keeps its OUTPUT_RESERVE once the real count is in.
        const promptRoom = Math.max(1, ceiling - OUTPUT_RESERVE);
        budget = buildBudgetedPrompt({
            instructions: getSetting('set-ai-instructions'),
            chain: getChain(rec),
            transcript: targetT.plain || targetT.text || ''
        }, { maxCtx: OUTPUT_RESERVE + Math.floor(promptRoom / tokenScale), reserveTokens: OUTPUT_RESERVE });
    } catch (err) {
        endJob('r', recId, ctrl);
        throw err;
    }
    const resultGeneration = rec.resultGeneration || 0;
    const promptText = budget.prompt;
    // What goes over the wire, and how long to wait for its first byte, is the server's to say.
    const plan = server.planReply({ model, prompt: promptText, ceiling, tokenScale, outputReserve: OUTPUT_RESERVE });

    const streamGen = replyStreamInit(recId);
    replyStreamModel(recId, model, streamGen);

    let netCtrl = new AbortController();
    const onJobAbort = () => netCtrl.abort();
    ctrl.signal.addEventListener('abort', onJobAbort, { once: true });
    let reader = null;

    const condensed = !!(budget.droppedContext || budget.condensedContext || budget.truncatedTranscript || budget.truncatedInstructions);
    const askingMessage = condensed
        ? `Context condensed to fit ${plan.contextTokens.toLocaleString()} tokens...`
        : 'Asking server...';

    try {
        let readiness = await server.ensureReady(model, progressCallback, ctrl.signal, plan.readyLimits);
        let preflighted = readiness === true;
        // A server that loads the model with the request itself has said so on the progress line.
        if (readiness !== 'loading') progressCallback(askingMessage);
        const firstByteMs = readiness === 'loading' ? plan.coldFirstByteMs : plan.firstByteMs;
        const body = JSON.stringify(plan.body);

        let res = null;
        for (let attempt = 1; ; attempt++) {
            netCtrl = new AbortController();
            if (ctrl.signal.aborted) netCtrl.abort();
            try {
                res = await fetchWithTimeout(plan.url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body,
                    signal: netCtrl.signal
                }, firstByteMs, netCtrl, ctrl.signal,
                   describeFirstByteTimeout({
                       model, timeoutMs: firstByteMs, preflightSucceeded: preflighted
                   }));
                break;
            } catch (err) {
                if (!shouldRetryGenerate({
                    attempt, maxAttempts: MODEL_GENERATE_ATTEMPTS,
                    preflightSucceeded: preflighted, aborted: ctrl.signal.aborted
                })) throw err;
                server.forgetReady();
                readiness = await server.ensureReady(model, progressCallback, ctrl.signal, plan.readyLimits);
                preflighted = readiness === true;
                progressCallback(askingMessage);
            }
        }

        // A refusal (a prompt the server has no room for, a model it does not serve) is shown in the
        // server's own words.
        if (!res.ok) throw new Error(await server.refusal(res, 'Reply server'));
        if (!res.body) throw new Error('Reply server returned no response stream.');

        reader = res.body.getReader();
        const decoder = new TextDecoder();
        const parser = server.createStreamReader();
        let finish = null;
        let thinkingSeen = false;
        // A thinking model's reasoning is kept with the reply it led to (Build 144), so the reply
        // opened later shows it too, folded. It stays out of the reply's text.
        let thinkingText = '';
        let thinkingTokens = 0;

        const applyEvents = events => {
            for (const event of events) {
                if (event.type === 'error') throw new Error(`Reply server: ${event.message}`);
                if (event.type === 'thinking') {
                    thinkingText += String(event.text || '');
                    thinkingTokens = Math.max(thinkingTokens, Number(event.count) || 0);
                    replyStreamThinking(recId, event.count, streamGen, event.text);
                    if (!thinkingSeen) { thinkingSeen = true; progressCallback('__thinking__'); }
                }
                else if (event.type === 'first-token') progressCallback('__first_token__');
                else if (event.type === 'token') replyStreamAppend(recId, event.token, streamGen);
                else if (event.type === 'done') { finish = event; progressCallback('Done'); }
            }
        };

        while (true) {
            const { done, value } = await readWithIdleTimeout(
                reader, CONFIG.REMOTE_IDLE_TIMEOUT_MS, netCtrl
            );
            if (done) break;
            applyEvents(parser.push(decoder.decode(value, { stream: true })));
        }
        applyEvents(parser.push(decoder.decode()));
        applyEvents(parser.flush());

        const fullText = parser.text;
        if (!fullText.trim()) throw new Error('Reply server completed without returning text.');

        const measured = replyStreamStats(recId);
        // A stream that ended without the server's final object never said it was done: it is kept,
        // but marked interrupted, never saved as if it were a whole reply.
        const outcome = replyOutcome(finish, plan.limits);
        if (outcome.notice) replyStreamAppend(recId, `\n\n${outcome.notice}`, streamGen);
        if (finish && model) learnTokenScale(model, budget.estimatedTokens, finish.promptTokens);
        replyStreamDone(recId, streamGen, outcome);
        const storedText = outcome.notice ? `${fullText}\n\n${outcome.notice}` : fullText;
        const storedThinking = thinkingText.trim();

        const stored = await dbUpdate(CONFIG.STORE_REC, recId, (current) => {
            if (!current || (current.resultGeneration || 0) !== resultGeneration) return null;
            if (!(current.transcripts || []).some(item => item.id == targetT.id)) return null;
            current.summaries = current.summaries || [];
            current.summaries.unshift({
                id: uid(), transcriptId: targetT.id,
                text: storedText, source: 'S', time: Date.now(),
                model,
                tokenCount: measured ? measured.count : 0,
                elapsedMs:  measured ? measured.elapsedMs : 0,
                ...(outcome.state !== 'complete' ? { end: { state: outcome.state, reason: outcome.reason } } : {}),
                ...(condensed ? { condensed: true } : {}),
                ...(storedThinking ? { thinking: storedThinking, thinkingTokens } : {})
            });
            delete current.pipelineError;
            delete current.pipelineErrorAt;
            return current;
        });
        if (!stored) throw abortError('Result discarded because its transcript changed or was deleted.');
    } catch (err) {
        try { if (reader) await reader.cancel(); } catch (_) {}
        if (err && err.name === 'AbortError') {
            replyStreamDone(recId, streamGen, { state: 'stopped' });
        } else {
            replyStreamAppend(recId, `\n\n⚠️ ${err.message}`, streamGen);
            replyStreamDone(recId, streamGen, { state: 'error' });
            progressCallback('Error');
        }
        throw err;
    } finally {
        ctrl.signal.removeEventListener('abort', onJobAbort);
        endJob('r', recId, ctrl);
    }
}
