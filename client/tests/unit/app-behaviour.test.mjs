// Behaviour that static-integrity used to check by reading the source text, checked here by running
// the real modules over the in-memory IndexedDB (tests/helpers/app-harness.mjs): the database
// connection's life, what the storage total counts, deletions that offer a backup first, the
// backup itself, background sweeps, and the jobs a deletion stops.
import { emitTestResult } from '../helpers/test-result.mjs';
const { page, memoryIdb, settle } = await import('../helpers/app-harness.mjs');
const { CONFIG } = await import('../../src/js/config.js');
const db = await import('../../src/js/db.js');
const { encodeMonoWav } = await import('../../src/js/audio.js');
const { retentionAckToken } = await import('../../src/js/retention-core.js');
const jobs = await import('../../src/js/jobs.js');
const settings = await import('../../src/js/settings.js');
settings.exposeSettingsGlobals();

let assertions = 0;
function ok(value, message) {
    assertions++;
    if (!value) throw new Error(`Assertion failed: ${message}`);
}
function eq(actual, expected, message) {
    ok(actual === expected, `${message} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
}

const DAY = 24 * 60 * 60 * 1000;
const wav = seconds => encodeMonoWav(new Float32Array(Math.round(seconds * 8000)).fill(0.1), 8000);

async function addRecording(fields = {}, { audio = null, live = null, fragments = [] } = {}) {
    const id = await db.dbExec(CONFIG.STORE_REC, 'add', {
        timestamp: Date.now(), durationMs: 60000, format: 'wav', sampleRate: 8000, captureState: 'ready',
        processing: false, transcripts: [], summaries: [], ...fields,
        ...(audio ? { audioBytes: audio.size } : {})
    });
    if (audio) await db.writeAudio(id, audio);
    if (live) await db.writeLiveTranscript(id, live);
    for (const fragment of fragments) {
        await db.dbExec(CONFIG.STORE_FRAGMENTS, 'add', { recId: id, sessionId: null, seq: fragment.seq ?? 0, bytes: fragment.blob.size, blob: fragment.blob });
    }
    return id;
}
const row = id => db.dbExec(CONFIG.STORE_REC, 'get', id);
const liveLines = texts => ({ lines: texts.map((text, i) => ({ startSec: i * 2, endSec: i * 2 + 1.5, text })), languages: [], coverage: [] });

async function clearAll() {
    for (const store of [CONFIG.STORE_REC, CONFIG.STORE_AUDIO, CONFIG.STORE_FRAGMENTS, CONFIG.STORE_LIVE]) {
        await db.dbExec(store, 'clear');
    }
    await db.dbExec(CONFIG.STORE_BEATS, 'clear').catch(() => {});
    page.reset();
    localStorage.clear();
}

function zipEntries(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const entries = new Map();
    let at = 0;
    while (at + 30 <= bytes.length && view.getUint32(at, true) === 0x04034b50) {
        const size = view.getUint32(at + 18, true);
        const nameLength = view.getUint16(at + 26, true);
        const extraLength = view.getUint16(at + 28, true);
        const name = new TextDecoder().decode(bytes.subarray(at + 30, at + 30 + nameLength));
        const start = at + 30 + nameLength + extraLength;
        entries.set(name, bytes.subarray(start, start + size));
        at = start + size;
    }
    return entries;
}

// The database connection, when another tab opens a newer version of the database.
{
    await clearAll();
    db.setDatabaseBusyCheck(() => false);
    const id = await addRecording({ filename: 'before the upgrade' });
    memoryIdb.versionChange();
    eq(db.databaseGuardState(), 'closed', 'connection: an idle tab gives its connection up when a newer version asks for it');
    let failure = null;
    try { await row(id); } catch (err) { failure = err; }
    ok(failure && failure.name === 'VersionError' && db.databaseGuardState() === 'stale',
       `connection: a connection that was closed is forgotten, so the next use opens a fresh one instead of throwing forever, and learns this tab is older than the database (${failure && failure.name}, ${db.databaseGuardState()})`);

    memoryIdb.reset();
    ok(!!(await addRecording({ filename: 'a fresh database' })), 'connection: with the database back at this version the tab works again');
    eq(db.databaseGuardState(), 'open', 'connection: and says so');

    db.setDatabaseBusyCheck(() => true);
    memoryIdb.versionChange();
    eq(db.databaseGuardState(), 'blocked',
       'connection: what counts as busy is whether this tab is holding a recording: a busy tab keeps its connection and says a newer version waits');
    ok(!!(await db.dbExec(CONFIG.STORE_REC, 'getAll')), 'connection: and goes on using it');
    ok(!db.noteDatabaseIdle(), 'connection: it is not given up while the tab is still busy');
    db.setDatabaseBusyCheck(() => false);
    ok(db.noteDatabaseIdle(), 'connection: once the tab is idle it is given up');
    eq(db.databaseGuardState(), 'closed', 'connection: and the tab says so');
    memoryIdb.reset();
}

// What the storage total counts, and audio that only a willing row takes.
{
    await clearAll();
    const kept = wav(2);
    await addRecording({ filename: 'kept' }, { audio: kept });
    const piece = wav(1);
    await addRecording({ filename: 'still recording', processing: true, captureState: 'recording' }, { fragments: [{ blob: piece }] });
    await db.calcTotalStorage();
    eq(db.getStorageTotal(), kept.size + piece.size,
       'storage: each stored recording is counted once, from the audio store and the pieces still being recorded, never again from the row that describes it');

    const refused = await addRecording({ filename: 'refuses' });
    const result = await db.commitAudio(refused, wav(1), () => null);
    ok(result === null && !(await db.readAudio(refused)),
       'storage: the audio is written only after the row has agreed to take it, so a row that refuses leaves no audio behind');
    const gone = await addRecording({ filename: 'deleted meanwhile' });
    await db.dbExec(CONFIG.STORE_REC, 'delete', gone);
    await db.commitAudio(gone, wav(1), rec => (rec ? { ...rec, audioBytes: 1 } : null));
    ok(!(await db.readAudio(gone)), 'storage: nor does a recording deleted while its audio was being prepared');
}

// The startup sweep of live transcripts.
{
    await clearAll();
    const owned = await addRecording({ filename: 'owned' }, { live: liveLines(['kept']) });
    await db.writeLiveTranscript(owned + 1000, liveLines(['orphan']));
    memoryIdb.ops = [];
    const removed = await db.cleanupOrphanLiveTranscripts();
    ok(removed === 1 && !(await db.readLiveTranscript(owned + 1000)) && !!(await db.readLiveTranscript(owned)),
       'sweep: a live transcript whose recording is gone is removed, and one whose recording is there is kept');
    ok(!memoryIdb.ops.some(op => op.store === CONFIG.STORE_LIVE && (op.action === 'getAll' || op.action === 'cursor')),
       `sweep: the startup sweep of live transcripts reads their keys, never every transcript (${JSON.stringify(memoryIdb.ops.filter(op => op.store === CONFIG.STORE_LIVE))})`);
}

// Deleting everything, with a backup offered first.
{
    await clearAll();
    const id = await addRecording({ filename: 'with audio', transcripts: [{ id: 1, text: 'hello', time: Date.now() }],
                                    liveTranscriptLines: 1 }, { audio: wav(1), live: liveLines(['hello']) });
    const textOnly = await addRecording({ filename: 'text only', transcripts: [{ id: 1, text: 'hi', time: Date.now() }],
                                          liveTranscriptLines: 1 }, { live: liveLines(['hi']) });
    page.answer(true, false);
    await window.deleteAllText();
    const kept = await row(id);
    ok(kept && kept.transcripts.length === 0 && !!(await db.readAudio(id)),
       'delete all text: a recording that keeps its audio loses its transcripts');
    ok(!(await db.readLiveTranscript(id)) && !(await db.readLiveTranscript(textOnly)) && kept.liveTranscriptLines === undefined,
       'delete all text: and so do the live transcripts of the rows it empties and of the rows it removes: no stored transcript outlives the dialog that deleted it');
    ok(!(await row(textOnly)), 'delete all text: a recording with nothing left is removed');

    await clearAll();
    const audioId = await addRecording({ filename: 'backup declined', transcripts: [{ id: 1, text: 'x', time: Date.now() }] }, { audio: wav(1) });
    page.answer(true, true, false, false);
    await window.deleteAllAudio();
    ok(!!(await db.readAudio(audioId)),
       'delete all audio: when the backup was not made and the person says not to go on, nothing is deleted: no destructive action runs the backup offer without reading its answer');
    ok(page.asked('confirm').some(dialog => /No backup was saved/.test(dialog.message)), 'delete all audio: and the person is told no backup was saved');

    await clearAll();
    const textId = await addRecording({ filename: 'backup made', transcripts: [{ id: 1, text: 'x', time: Date.now() }] }, { audio: wav(1) });
    page.answer(true, true, true, false);
    await window.deleteAllText();
    ok(page.downloads.length === 1, 'delete all text: the backup is downloaded first');
    ok((await row(textId)).transcripts.length === 1,
       'delete all text: and it deletes nothing until the person says the backup file was saved');
}

// The backup names only the audio it really holds.
{
    await clearAll();
    const present = await addRecording({ filename: 'present' }, { audio: wav(1) });
    const lost = await addRecording({ filename: 'lost', audioBytes: 4000 });
    page.answer(true);
    ok(await window.downloadBackup(), 'backup: a backup with a recording whose audio cannot be read is still made');
    const zip = zipEntries(new Uint8Array(await page.downloads[0].blob.arrayBuffer()));
    const listing = JSON.parse(new TextDecoder().decode(zip.get('transcripts.json')));
    const entry = listing.recordings.find(item => item.id === lost);
    ok(entry && entry.audioFile === null && entry.audioMissing === true && listing.manifest.audioMissing === 1,
       `backup: a backup names only the audio it really holds, and lists what it could not read (${JSON.stringify(entry)})`);
    ok(listing.recordings.find(item => item.id === present).audioFile, 'backup: the audio it does hold is named');
    ok(page.asked('alert').some(dialog => /could not be read/.test(dialog.message)), 'backup: and the person is told');

    let sweepDuringBackup = null;
    page.answer(() => { sweepDuringBackup = settings.runRetentionSweep({ announce: false }); return true; });
    await window.downloadBackup();
    eq((await sweepDuringBackup).skipped, 'backup', 'backup: no sweep runs while a backup is being made');
}

// Background sweeps and the jobs a deletion stops.
{
    await clearAll();
    localStorage.setItem('set-retention-audio', '1h');
    localStorage.setItem('set-retention-text', '1h');
    localStorage.setItem('retention-policy-acknowledged-v2', retentionAckToken({ audio: '1h', text: '1h' }));
    await addRecording({ filename: 'old', timestamp: Date.now() - 3 * DAY }, { audio: wav(1) });
    let releaseOtherTab = null;
    const otherTab = navigator.locks.request('myai-active-recording', () => new Promise(resolve => { releaseOtherTab = resolve; }));
    await settle();
    await settings.runRetentionSweep({ announce: false });
    ok(page.asked('alert').length === 0,
       'sweep: the background sweep never interrupts an idle tab with a message about a recording in another one');
    releaseOtherTab();
    await otherTab;

    await clearAll();
    const recId = await addRecording({ filename: 'answered', transcripts: [{ id: 1, text: 't', time: Date.now() }],
                                       summaries: [{ id: 5, text: 'reply', transcriptId: 1, time: Date.now() }] });
    const transcription = jobs.beginJob('t', recId);
    page.answer(true);
    await window.deleteSummary(recId, 5);
    ok((await row(recId)).summaries.length === 0, 'jobs: the reply is deleted');
    const reply = jobs.beginJob('r', recId);
    page.answer(true);
    await window.deleteTranscript(recId, 1);
    ok((await row(recId)).transcripts.length === 0, 'jobs: the transcript is deleted');
    ok(jobs.hasJob('t', recId) && !transcription.signal.aborted && jobs.hasJob('r', recId) && !reply.signal.aborted,
       'jobs: deleting one transcript or reply leaves the other work on that recording running');
    jobs.endJob('t', recId, transcription);
    jobs.endJob('r', recId, reply);

    const fill = jobs.beginJob('f', recId);
    page.answer(true);
    await window.deleteRec(recId);
    await settle();
    ok(fill.signal.aborted && !jobs.hasJob('f', recId),
       'jobs: the translation fill is a job like the others, so deleting the recording stops it');
}

// The translation fill after a recording waits for a reply that is running.
{
    await clearAll();
    const transcribe = await import('../../src/js/transcribe.js');
    const generated = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
        const path = String(url);
        const reply = body => ({ ok: true, status: 200, async json() { return body; }, async text() { return JSON.stringify(body); } });
        if (path.endsWith('/api/tags')) return reply({ models: [{ name: 'qwen3.8:27b' }] });
        if (path.endsWith('/api/ps')) return reply({ models: [{ name: 'qwen3.8:27b', size: 1, size_vram: 1 }] });
        if (path.endsWith('/api/generate')) {
            const body = JSON.parse(init.body || '{}');
            generated.push(Date.now());
            const numbered = String(body.prompt || '').split('\n').filter(line => /^\d+\. /.test(line))
                .map(line => line.replace(/^(\d+)\. /, '$1. NL '));
            return reply({ model: body.model, response: numbered.join('\n'), done: true });
        }
        return reply({});
    };
    const id = await addRecording({ filename: 'two languages' }, {
        live: { lines: [{ key: 'a', startSec: 0, endSec: 2, text: 'Good morning', language: 'en', translations: {} },
                        { key: 'b', startSec: 3, endSec: 5, text: 'Goedemorgen', language: 'nl', translations: {} }],
                languages: ['en', 'nl'], coverage: [] }
    });
    const reply = jobs.beginJob('r', id + 1);
    const filling = transcribe.fillTranslations(id);
    await new Promise(resolve => setTimeout(resolve, 400));
    const whileReplying = generated.length;
    jobs.endJob('r', id + 1, reply);
    const outcome = await filling;
    globalThis.fetch = realFetch;
    ok(whileReplying === 0, `fill: the translation fill waits while a reply is running (${whileReplying} sent meanwhile)`);
    ok(outcome.filled > 0 && generated.length > 0, `fill: and completes once the reply has finished (${JSON.stringify(outcome)})`);
}

// A recording stopped before its translation boxes caught up: the rest is translated after the
// reply, in sight. The recording says so and how far it is, every answer is kept as it comes and
// reaches the transcript the row shows, and stopping it stops only it and keeps what was done.
{
    await clearAll();
    const recorder = await import('../../src/js/recorder.js');
    const { liveStatusText } = await import('../../src/js/live-tabs.js');
    const until = async (test, ms = 3000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) { if (await test()) return true; await new Promise(resolve => setTimeout(resolve, 10)); }
        return false;
    };
    const generated = [];
    let releaseSecond = null;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
        const path = String(url);
        const reply = body => ({ ok: true, status: 200, async json() { return body; }, async text() { return JSON.stringify(body); } });
        if (path.endsWith('/api/tags')) return reply({ models: [{ name: 'qwen3.8:27b' }] });
        if (path.endsWith('/api/ps')) return reply({ models: [{ name: 'qwen3.8:27b', size: 1, size_vram: 1 }] });
        if (path.endsWith('/api/generate')) {
            const body = JSON.parse(init.body || '{}');
            generated.push(body.prompt);
            if (generated.length === 2) {
                await new Promise((resolve, reject) => {
                    releaseSecond = resolve;
                    if (init.signal) init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
                });
            }
            const numbered = String(body.prompt || '').split('\n').filter(line => /^\d+\. /.test(line))
                .map(line => line.replace(/^(\d+)\. /, '$1. EN '));
            return reply({ model: body.model, response: numbered.join('\n'), done: true });
        }
        return reply({});
    };
    window.cancelRecJob = jobs.cancelAllForRec;   // as main.js wires it: the ✕ of a transcription or reply
    // The status line's ✕ is tapped for real: elements made from here on keep their listeners.
    const realCreateElement = document.createElement;
    const madeButtons = [];
    document.createElement = tag => {
        const el = realCreateElement(tag);
        const listeners = {};
        el.addEventListener = (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); };
        el.fire = type => (listeners[type] || []).forEach(fn => fn({ stopPropagation() {}, preventDefault() {} }));
        if (el.tagName === 'BUTTON') madeButtons.push(el);
        return el;
    };
    const transcribe = await import('../../src/js/transcribe.js');
    const lines = Array.from({ length: 30 }, (_, i) => ({ key: `l${i}`, startSec: i * 3, endSec: i * 3 + 2,
                                                         text: `Zin nummer ${i}`, language: 'nl', translations: {} }));
    const id = await addRecording({ filename: 'stopped mid backlog', durationMs: 100000 },
        { live: { lines, languages: ['nl', 'en'], coverage: [{ fromSec: 0, toSec: 92 }] } });
    await transcribe.storeLiveTranscript(id);
    await db.dbUpdate(CONFIG.STORE_REC, id, rec => {
        rec.transcripts.unshift({ id: 's1', source: 'S', fromLive: true, text: '[00:00-00:02] Zin nummer 0',
                                  plain: 'Zin nummer 0', time: Date.now() });
        return rec;
    });

    const reply = jobs.beginJob('r', id + 1);
    const completing = recorder.completeTranscriptColumns(id);
    await new Promise(resolve => setTimeout(resolve, 300));
    const waiting = liveStatusText(id, 'translate');
    ok(generated.length === 0 && waiting === '🌐 The rest follows the reply: English 0 of 30 lines',
       `after stop: while a reply runs the recording says its translations wait for it, and how many there are (${waiting})`);
    jobs.endJob('r', id + 1, reply);
    ok(await until(() => generated.length === 2 && releaseSecond), 'after stop: once the reply is done, the translations go on');
    const kept = await until(async () => {
        const live = await db.readLiveTranscript(id);
        return live.lines.filter(line => line.translations && line.translations.en).length === 24;
    });
    const shown = (await row(id)).transcripts.find(item => item.id === 's1');
    ok(kept && /── English - Engels \(6 lines not translated\) ──/.test(shown.text) && /EN Zin nummer 23/.test(shown.text) && /^── As spoken/.test(shown.text)
       && /\[00:00-00:02\] Zin nummer 0/.test(shown.text) && shown.plain === 'Zin nummer 0',
       `after stop: each answer is kept as it comes, and reaches the transcript the row shows, whose words replies use are left alone (${shown.text.slice(0, 160)})`);
    const liveReading = (await row(id)).transcripts.find(item => item.source === 'L');
    ok(/EN Zin nummer 23/.test(liveReading.text) && /\[01:32-01:40\] \[not transcribed live\]/.test(liveReading.text),
       `after stop: and the live reading too, which still marks what the live transcript never heard (${liveReading.text.split('\n').slice(29, 32).join(' / ')})`);
    eq(liveStatusText(id, 'translate'), '🌐 Translating the rest: English 24 of 30 lines',
       'after stop: the recording says how far its translations are');

    const sameRecordingReply = jobs.beginJob('r', id);
    const cross = madeButtons.filter(button => button.className === 'live-status-cancel').pop();
    ok(cross, 'after stop: the status line has a ✕');
    cross.fire('click');
    await completing;
    document.createElement = realCreateElement;
    globalThis.fetch = realFetch;
    const live = await db.readLiveTranscript(id);
    ok(!jobs.hasJob('f', id) && jobs.hasJob('r', id) && !sameRecordingReply.signal.aborted,
       'after stop: stopping the translations stops only them, not a reply on the same recording');
    jobs.endJob('r', id, sameRecordingReply);
    ok(live.lines.filter(line => line.translations && line.translations.en).length === 24
       && /EN Zin nummer 23/.test((await row(id)).transcripts.find(item => item.id === 's1').text) && !(await row(id)).fillError,
       'after stop: and what was translated by then is kept, without a warning on the recording');
    eq(liveStatusText(id, 'translate'), '', 'after stop: the status line goes when the translations stop');
}

// A fill whose live transcript is deleted while an answer is on its way ends there, and does not
// write the live transcript back as a copy nobody can see.
{
    await clearAll();
    const transcribe = await import('../../src/js/transcribe.js');
    let release = null;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
        const path = String(url);
        const reply = body => ({ ok: true, status: 200, async json() { return body; }, async text() { return JSON.stringify(body); } });
        if (path.endsWith('/api/tags')) return reply({ models: [{ name: 'qwen3.8:27b' }] });
        if (path.endsWith('/api/ps')) return reply({ models: [{ name: 'qwen3.8:27b', size: 1, size_vram: 1 }] });
        if (path.endsWith('/api/generate')) {
            const body = JSON.parse(init.body || '{}');
            if (!release) await new Promise(resolve => { release = resolve; });
            const numbered = String(body.prompt || '').split('\n').filter(line => /^\d+\. /.test(line))
                .map(line => line.replace(/^(\d+)\. /, '$1. EN '));
            return reply({ model: body.model, response: numbered.join('\n'), done: true });
        }
        return reply({});
    };
    const lines = Array.from({ length: 30 }, (_, i) => ({ key: `d${i}`, startSec: i * 3, endSec: i * 3 + 2,
                                                         text: `Regel ${i}`, language: 'nl', translations: {} }));
    const id = await addRecording({ filename: 'deleted live' }, { live: { lines, languages: ['nl', 'en'], coverage: [] } });
    const filling = transcribe.fillTranslations(id);
    for (let i = 0; i < 300 && !release; i++) await new Promise(resolve => setTimeout(resolve, 10));
    await db.deleteLiveTranscript(id);
    release();
    const outcome = await filling;
    globalThis.fetch = realFetch;
    ok(!(await db.readLiveTranscript(id)) && outcome.cancelled,
       `fill: a live transcript deleted while an answer was on its way stays deleted, and the fill ends there (${JSON.stringify(outcome)})`);

    // The deletion is asked for at the very moment the change is being made, as when the person
    // deletes the transcript just as an answer is saved.
    const raced = await addRecording({ filename: 'raced' }, { live: { lines, languages: ['nl', 'en'], coverage: [] } });
    let deleting = null;
    await db.updateLiveTranscript(raced, current => {
        deleting = db.deleteLiveTranscript(raced);
        return current && { ...current, touched: true };
    });
    await deleting;
    ok(!(await db.readLiveTranscript(raced)), 'fill: a change to the live transcript that overlaps its deletion does not bring it back');
}

// With Auto-transcribe on, the reading the row shows is made after the recording; when the live
// transcript heard everything it is the live lines again, and it carries their translations too.
{
    await clearAll();
    const transcribe = await import('../../src/js/transcribe.js');
    const id = await addRecording({ filename: 'all heard live', durationMs: 30000 }, {
        audio: wav(30),
        live: { lines: [{ startSec: 1, endSec: 9, text: 'Goedemorgen allemaal', language: 'nl', translations: { en: 'Good morning all' } },
                        { startSec: 11, endSec: 19, text: 'Good morning to you', language: 'en', translations: { nl: 'Goedemorgen' } },
                        { startSec: 21, endSec: 29, text: 'Tot straks', language: 'nl', translations: {} }],
                languages: ['nl', 'en'], coverage: [{ fromSec: 0, toSec: 30 }] }
    });
    await transcribe.transcribeChunked(id, () => {});
    const reading = (await row(id)).transcripts[0];
    ok(reading && reading.source === 'S' && reading.fromLive && /^── As spoken/.test(reading.text)
       && /── English - Engels \(1 line not translated\) ──\n\[00:01\] Good morning all/.test(reading.text)
       && /── Nederlands ──/.test(reading.text) && !/Good morning all/.test(reading.plain),
       `reading: the reading made after the recording from the live lines carries their translations, outside the words replies use (${reading && reading.text})`);
}

// The rows of recordings that are not finished, as the list draws them.
{
    await clearAll();
    const gui = await import('../../src/js/gui.js');
    const failed = await addRecording({ processing: true, captureState: 'finalize-error', finalizationError: 'disk full' });
    const interrupted = await addRecording({ processing: true, captureState: 'recording', ownerId: 'a-tab-that-closed',
                                             heartbeatAt: Date.now() - 10 * 60 * 1000 });
    await gui.renderList({ force: true });
    await settle();
    const walk = node => [node, ...((node && node.children) || []).flatMap(walk)];
    const rowHtml = recId => (walk(document.getElementById('recordingsList')).find(node => node && node.id === `rec-${recId}`) || {}).innerHTML || '';
    const actionsOf = recId => [...rowHtml(recId).matchAll(/data-action="([^"]+)" data-rec-id="(\d+)"/g)]
        .filter(match => Number(match[2]) === recId).map(match => match[1]);
    eq(actionsOf(failed).join(' '), 'retryFinalizeRec downloadRecoverableRec deleteRec',
       'rows: the row of a recording whose save failed offers to retry, to download the audio saved so far, and to delete');
    ok(/Finalization failed: disk full/.test(rowHtml(failed)), 'rows: and says what the save met');
    eq(actionsOf(interrupted).join(' '), 'recoverNowRec deleteRec',
       'rows: the row of a recording whose tab went away before saving it offers Recover now and Delete');
}

// A pinned recording: the row offers 📌 left of its format, a tap pins it and freezes its
// countdown, and the automatic sweep leaves it whole until it is unpinned and its time runs out.
{
    await clearAll();
    const gui = await import('../../src/js/gui.js');
    localStorage.setItem('set-retention-audio', '5m');
    localStorage.setItem('set-retention-text', '5m');
    localStorage.setItem('retention-policy-acknowledged-v2', retentionAckToken({ audio: '5m', text: '5m' }));
    const MIN = 60 * 1000;
    const now = Date.now();
    const id = await addRecording({ filename: 'keep this', timestamp: now - 2 * MIN, durationMs: MIN, endedAt: now - MIN,
                                    transcripts: [{ id: 'k', source: 'S', text: 'keep', plain: 'keep', time: now - MIN }] },
                                  { audio: wav(1) });
    const saving = await addRecording({ filename: 'still saving', processing: true, captureState: 'finalize-error' });
    const walk = node => [node, ...((node && node.children) || []).flatMap(walk)];
    const rowHtml = recId => (walk(document.getElementById('recordingsList')).find(node => node && node.id === `rec-${recId}`) || {}).innerHTML || '';
    await gui.renderList({ force: true });
    await settle();
    const top = (rowHtml(id).match(/<div class="rec-top">[\s\S]*?<\/div>/) || [''])[0];
    const pinAt = top.indexOf('data-action="pinRec"');
    ok(pinAt > 0 && top.indexOf('class="fmt-badge') > pinAt && /data-pin="1"/.test(top) && /aria-pressed="false"/.test(top),
       `pin: the row offers 📌 left of the format, not yet pinned (${top})`);
    ok(/⏳ audio/.test(rowHtml(id)) && !/rec-expiry frozen/.test(rowHtml(id)), 'pin: and its countdown runs');
    ok(!/data-action="pinRec"/.test(rowHtml(saving)), 'pin: a recording that is not saved yet has no pin');

    ok(await window.pinRec(id, true) && (await row(id)).pinnedAt > 0, 'pin: a tap on 📌 pins the recording');
    const pinned = rowHtml(id);
    ok(/class="pin-btn pinned"/.test(pinned) && /data-pin="0"/.test(pinned) && /aria-pressed="true"/.test(pinned),
       'pin: the row then shows it pinned, and a second tap would unpin it');
    ok(/class="rec-expiry frozen"/.test(pinned) && /❄️ audio/.test(pinned) && /❄️ text/.test(pinned) && !/⏳|class="soon"/.test(pinned),
       'pin: with its countdown frozen');
    eq(await window.pinRec(saving, true), false, 'pin: a recording that is not saved yet cannot be pinned');

    // An hour later by the wall clock, pinned a minute after it ended: far past a five-minute window.
    await db.dbUpdate(CONFIG.STORE_REC, id, rec => {
        rec.timestamp = now - 61 * MIN; rec.endedAt = now - 60 * MIN; rec.transcripts[0].time = now - 60 * MIN;
        rec.pinnedAt = now - 59 * MIN;
        return rec;
    });
    await settings.runRetentionSweep({ announce: false });
    ok(await row(id) && await db.readAudio(id) && (await row(id)).transcripts.length === 1,
       'pin: the sweep leaves a pinned recording whole, an hour past a five-minute window');
    eq(await window.pinRec(id, true), false, 'pin: pinning it again from a tab that still shows it unpinned changes nothing');
    ok(await window.pinRec(id, false) && !(await row(id)).pinnedAt, 'pin: a tap on 📌 unpins it');
    ok(/data-pin="1"/.test(rowHtml(id)) && /⏳ audio [34]m/.test(rowHtml(id)),
       `pin: and its countdown runs on from the four minutes it had left (${(rowHtml(id).match(/⏳ audio [^<]*/) || [''])[0]})`);
    await settings.runRetentionSweep({ announce: false });
    ok(await row(id) && await db.readAudio(id), 'pin: so it is not swept the moment it is unpinned');
    await db.dbUpdate(CONFIG.STORE_REC, id, rec => {
        rec.pinnedSpans = rec.pinnedSpans.map(([from, to]) => [from, to - 5 * MIN]);
        return rec;
    });
    await settings.runRetentionSweep({ announce: false });
    ok(!(await row(id)) && !(await db.readAudio(id)), 'pin: and once the time it had left has run out, the sweep deletes it as any other');
}

// A live transcript with holes: the saved reading marks them, the compact row offers to fill just
// those, and filling sends only the audio the live view never heard.
{
    await clearAll();
    const gui = await import('../../src/js/gui.js');
    const transcribe = await import('../../src/js/transcribe.js');
    const id = await addRecording({ filename: 'with holes', durationMs: 30000 }, {
        audio: wav(30),
        live: { lines: [{ startSec: 1, endSec: 4, text: 'the first part was heard', language: 'en',
                          translations: { nl: 'het eerste deel werd gehoord' } },
                        { startSec: 13, endSec: 16, text: 'and so was this part', language: 'en',
                          translations: { nl: 'en dit deel ook' } }],
                languages: ['en', 'nl'], coverage: [{ fromSec: 0, toSec: 8 }, { fromSec: 12, toSec: 20 }] }
    });
    await transcribe.storeLiveTranscript(id);
    const live = (await row(id)).transcripts[0];
    ok(live && live.source === 'L' && live.holes === 2
       && live.text.includes('[00:08-00:12] [not transcribed live]') && live.text.includes('[00:20-00:30] [not transcribed live]'),
       `holes: the saved live transcript marks the window it skipped and the ten seconds it never sent, and counts them (${JSON.stringify(live)})`);

    await gui.renderList({ force: true });
    await settle();
    const walk = node => [node, ...((node && node.children) || []).flatMap(walk)];
    const rowNode = () => walk(document.getElementById('recordingsList')).find(node => node && node.id === `rec-${id}`);
    const html = (rowNode() || {}).innerHTML || '';
    ok(/📝 Fill gaps/.test(html) && !new RegExp(`class="btn-row is-hidden" id="scribe-btns-${id}"`).test(html),
       'holes: the compact list, which hides 📝 Scribe once a recording has text, offers 📝 Fill gaps for it');

    const sentSeconds = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
        if (!String(url).startsWith('/transcribe')) return realFetch(url, init);
        const seconds = ((await init.body.arrayBuffer()).byteLength - 44) / 32000;
        sentSeconds.push(seconds);
        return { ok: true, status: 200, async json() {
            return { text: 'filled in', language: 'en', segments: [{ start: Math.max(0, seconds - 2), end: seconds - 0.5, text: 'filled in' }] };
        } };
    };
    await rowNode().querySelector(`#btn-t-${id}`).onclick();
    globalThis.fetch = realFetch;
    ok(sentSeconds.length > 0 && Math.max(...sentSeconds) < 20 && sentSeconds.reduce((a, b) => a + b, 0) < 25,
       `holes: 📝 Fill gaps sends only the parts the live transcript never heard, not the whole recording (${sentSeconds.map(s => s.toFixed(1)).join(', ')} s sent)`);
    const filled = (await row(id)).transcripts[0];
    ok(filled && filled.source === 'S' && filled.fromLive && /the first part was heard/.test(filled.plain)
       && /filled in/.test(filled.plain) && !/not transcribed live/.test(filled.text),
       `holes: and the reading it stores keeps the live lines and fills the holes (${filled && filled.text})`);
    ok(/^── As spoken/.test(filled.text) && /── Nederlands - Dutch ──\n\[00:01\] het eerste deel werd gehoord/.test(filled.text)
       && !/eerste deel/.test(filled.plain),
       `holes: it carries the translations the boxes made, as the live reading does, outside the words replies use (${filled && filled.text})`);
    await gui.renderList({ force: true });
    await settle();
    ok(!/📝 Fill gaps/.test((rowNode() || {}).innerHTML || ''), 'holes: after which the row stops offering it');
}

// A reply: the model is made ready first, at the context replies share, and the first word is
// waited for as long as a model reloading for a larger context needs.
{
    const reply = await import('../../src/js/reply.js');
    const { AI_NUM_CTX } = await import('../../src/js/model-ready-core.js');
    const requests = [];
    let firstByteDelayMs = 0;
    const DEFAULT_GENERATE = '{"response":"The answer.","done":false}\n{"response":"","done":true}\n';
    let generateBody = DEFAULT_GENERATE;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
        const path = String(url);
        requests.push({ path, body: init.body ? JSON.parse(init.body) : null });
        const json = body => ({ ok: true, status: 200, async json() { return body; }, async text() { return JSON.stringify(body); } });
        if (path.endsWith('/api/tags')) return json({ models: [{ name: 'qwen3.8:27b' }] });
        if (path.endsWith('/api/ps')) return json({ models: [{ name: 'qwen3.8:27b', size: 1, size_vram: 1 }] });
        if (path.endsWith('/api/generate')) {
            await new Promise((resolve, reject) => {
                const timer = setTimeout(resolve, firstByteDelayMs);
                if (init.signal) init.signal.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
            });
            return new Response(generateBody, { status: 200 });
        }
        return json({});
    };
    localStorage.setItem('server-processing-consent-v1', '1');
    const askedWith = async (transcript, recName) => {
        await clearAll();
        localStorage.setItem('server-processing-consent-v1', '1');
        reply.forgetModelChoices();
        requests.length = 0;
        const id = await addRecording({ filename: recName, transcripts: [{ id: 1, text: transcript, plain: transcript, time: Date.now() }] });
        let failure = '';
        const progress = [];
        try { await reply.runSummary(id, text => progress.push(text)); } catch (err) { failure = `${err.name}: ${err.message}`; }
        return { id, failure, progress, stored: (await row(id)).summaries || [] };
    };

    const short = await askedWith('We agreed to ship on Friday.', 'short');
    const generate = requests.findIndex(request => request.path.endsWith('/api/generate'));
    ok(short.stored.length === 1 && short.stored[0].text === 'The answer.', `reply: a reply is written (${short.failure})`);
    ok(generate > 0 && requests[generate - 1].path.endsWith('/api/ps'),
       `reply: a reply makes sure the model is loaded before it asks for one (${requests.map(request => request.path).join(', ')})`);
    eq(requests[generate].body.options.num_ctx, AI_NUM_CTX,
       'reply: a short reply asks for the context all replies and translations share, so moving between them never reloads the model');

    const saved = CONFIG.REMOTE_FIRST_BYTE_TIMEOUT_MS;
    CONFIG.REMOTE_FIRST_BYTE_TIMEOUT_MS = 150;
    firstByteDelayMs = 500;
    const long = await askedWith('word '.repeat(30000), 'long');
    CONFIG.REMOTE_FIRST_BYTE_TIMEOUT_MS = saved;
    firstByteDelayMs = 0;
    const longGenerate = requests.find(request => request.path.endsWith('/api/generate'));
    ok(longGenerate && longGenerate.body.options.num_ctx > AI_NUM_CTX && long.stored.length === 1,
       `reply: a reply that needs a larger context waits for its first word according to the context it needs, since the model reloads first (${long.failure})`);
    ok(!('end' in short.stored[0]) && !short.stored[0].condensed,
       'reply end: a reply the model finished on its own is stored as whole, with no mark');

    // How a reply ended is kept with it and shown on the recording, so a reply that stopped short
    // is never taken for a whole one.
    const gui = await import('../../src/js/gui.js');
    const live = await import('../../src/js/live-tabs.js');
    const walk = node => [node, ...((node && node.children) || []).flatMap(walk)];
    const rowNodeOf = recId => walk(document.getElementById('recordingsList')).find(node => node && node.id === `rec-${recId}`);
    const rowHtml = recId => {
        const node = rowNodeOf(recId);
        return node ? `${node.innerHTML}${node.querySelector(`#sreply-wrap-${recId}`).innerHTML}` : '';
    };
    const lastDone = recId => {
        let done = null;
        live.subscribeReplyStream(recId, msg => { if (msg.type === 'done') done = msg; })();
        return done;
    };

    generateBody = '{"response":"- first point\\n- second","done":false}\n';
    const dropped = await askedWith('We agreed to ship on Friday.', 'dropped');
    const droppedReply = dropped.stored[0];
    ok(droppedReply && droppedReply.end && droppedReply.end.state === 'interrupted',
       `reply end: a stream that ends without the server's final object is stored as interrupted, not as a whole reply (${dropped.failure} ${JSON.stringify(droppedReply && droppedReply.end)})`);
    ok(droppedReply && /^- first point\n- second\n\n⚠️ Reply interrupted: the AI server stopped sending before the reply was finished/.test(droppedReply.text),
       `reply end: what arrived is kept, and the reply itself says it was interrupted (${droppedReply && droppedReply.text})`);
    eq((lastDone(dropped.id) || {}).state, 'interrupted', 'reply end: the reply view ends on interrupted, not complete');
    await gui.renderList({ force: true });
    await settle();
    ok(/class="reply-mark reply-mark-end"[^>]*>⚠️ Interrupted</.test(rowHtml(dropped.id)) && /⚠️ Interrupted - /.test(rowHtml(dropped.id)),
       'reply end: the recording marks the reply interrupted, in its preview and in the list of replies');

    generateBody = '{"response":"Half an ans","done":false}\n{"response":"","done":true,"done_reason":"length","prompt_eval_count":400,"eval_count":900}\n';
    const clipped = await askedWith('We agreed to ship on Friday.', 'clipped');
    ok(clipped.stored[0] && clipped.stored[0].end && clipped.stored[0].end.state === 'cutoff' && clipped.stored[0].end.reason === 'context'
       && /⚠️ Reply cut off: the model's context window/.test(clipped.stored[0].text),
       `reply end: a reply the context window stopped is stored as cut off, and says which limit (${JSON.stringify(clipped.stored[0] && clipped.stored[0].end)})`);
    eq((lastDone(clipped.id) || {}).state, 'cutoff', 'reply end: the reply view ends on cut off, not complete');
    await gui.renderList({ force: true });
    await settle();
    ok(/class="reply-mark reply-mark-end"[^>]*>✂️ Cut off</.test(rowHtml(clipped.id)),
       'reply end: the recording marks the reply cut off');

    generateBody = '{"thinking":"Let me","response":"","done":false}\n{"thinking":" see.","response":"","done":false}\n'
        + '{"response":"Fine.","done":false}\n{"response":"","done":true,"done_reason":"stop"}\n';
    const thought = await askedWith('We agreed to ship on Friday.', 'thought');
    const thinkingAt = thought.progress.indexOf('__thinking__');
    ok(thinkingAt >= 0 && thinkingAt < thought.progress.indexOf('__first_token__')
       && thought.progress.filter(text => text === '__thinking__').length === 1,
       `reply thinking: a model that reasons first says so once, before its first word (${thought.progress.join(' | ')})`);
    ok(thought.stored[0] && thought.stored[0].text === 'Fine.' && !thought.stored[0].end,
       'reply thinking: the reasoning is not stored as the reply, and the reply is whole');
    ok(thought.stored[0] && thought.stored[0].thinking === 'Let me see.' && thought.stored[0].thinkingTokens === 2,
       `reply thinking: the reasoning is kept with the reply it led to, with how long it was (${JSON.stringify(thought.stored[0])})`);
    let watchedThinking = null;
    live.subscribeReplyStream(thought.id, msg => { if (msg.type === 'thinking') watchedThinking = msg; })();
    ok(watchedThinking && watchedThinking.text === 'Let me see.',
       `reply thinking: the reasoning reaches the reply view to be read (${JSON.stringify(watchedThinking)})`);
    await gui.renderList({ force: true });
    await settle();
    ok(/Fine\./.test(rowHtml(thought.id)) && !/reply-mark/.test(rowHtml(thought.id)), 'reply end: a whole reply carries no mark');

    generateBody = DEFAULT_GENERATE;
    globalThis.fetch = realFetch;
}

// basalt behind /ai (Build 147): Detect finds it, Settings says so, and a reply goes over its
// OpenAI-compatible API with the server owning the context, its reasoning kept and its refusals shown.
{
    await clearAll();
    const reply = await import('../../src/js/reply.js');
    const aiServer = await import('../../src/js/ai-server.js');
    const { migrateStoredSettings } = await import('../../src/js/config.js');
    const live = await import('../../src/js/live-tabs.js');

    localStorage.setItem('set-ollama-model', 'qwen3.8');
    migrateStoredSettings();
    ok(localStorage.getItem('set-ai-model') === 'qwen3.8' && localStorage.getItem('set-ollama-model') === null,
       'migration: a model chosen under the old setting is carried over once, and the old setting removed');
    localStorage.setItem('set-ollama-model', 'gemma4:31b');
    migrateStoredSettings();
    ok(localStorage.getItem('set-ai-model') === 'qwen3.8' && localStorage.getItem('set-ollama-model') === null,
       'migration: an older tab writing the old setting later never overrides the model chosen since');
    localStorage.removeItem('set-ai-model');

    const sse = obj => `data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`;
    const chunk = (delta, finish = null) => ({ id: 'chatcmpl-9', object: 'chat.completion.chunk', created: 1765600100,
                                                 model: 'qwen4', choices: [{ index: 0, delta, finish_reason: finish }] });
    const WHOLE = sse(chunk({ role: 'assistant', content: null }))
        + sse(chunk({ reasoning_content: 'The user wants' })) + sse(chunk({ reasoning_content: ' a date.' }))
        + ': keep-alive\n\n'
        + sse(chunk({ content: 'Friday' })) + sse(chunk({ content: ' works.' })) + sse(chunk({}, 'stop'))
        + sse({ id: 'chatcmpl-9', object: 'chat.completion.chunk', model: 'qwen4', choices: [],
                usage: { prompt_tokens: 7200, completion_tokens: 12, total_tokens: 7212 } })
        + sse('[DONE]');
    const rows = () => [
        { id: 'qwen4', object: 'model', owned_by: 'basalt', status: 'loaded', context_length: contextOfQwen4,
          meta: { n_ctx: contextOfQwen4 }, reasoning: { supported_efforts: ['high', 'medium', 'low', 'none'] } },
        { id: 'qwen3.8', object: 'model', owned_by: 'basalt', status: qwen38State, context_length: 131072, meta: { n_ctx: 131072 } }
    ];
    let contextOfQwen4 = 262144;
    let qwen38State = 'unloaded';
    let engine = 'basalt';
    let chatBody = WHOLE;
    let chatRefusal = null;
    const requests = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
        const path = String(url);
        requests.push({ path, body: init.body ? JSON.parse(init.body) : null });
        const json = (body, status = 200) => ({ ok: status < 400, status, async json() { return body; }, async text() { return JSON.stringify(body); } });
        if (engine === 'ollama') {
            if (path.endsWith('/api/version')) return json({ version: '0.40.21' });
            if (path.endsWith('/api/tags')) return json({ models: [{ name: 'qwen4:latest' }, { name: 'qwen3.8:latest' }] });
            if (path.endsWith('/api/ps')) return json({ models: [{ name: 'qwen4:latest', size: 100, size_vram: 80 }] });
            if (path.endsWith('/v1/models')) return json({ object: 'list', data: [{ id: 'qwen4:latest', object: 'model', owned_by: 'library' }] });
            return json({});
        }
        if (path.endsWith('/api/version')) return { ok: false, status: 404, async json() { throw new SyntaxError('not JSON'); }, async text() { return 'Not Found'; } };
        if (path.endsWith('/v1/models')) return json({ object: 'list', data: rows() });
        if (path.endsWith('/v1/chat/completions')) {
            if (chatRefusal) return json({ error: { message: chatRefusal, type: 'invalid_request_error', code: 400 } }, 400);
            return new Response(chatBody, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        return json({ error: 'unexpected' }, 404);
    };
    aiServer.forgetAiServer();
    reply.forgetModelChoices();
    localStorage.setItem('server-processing-consent-v1', '1');
    const askedWith = async (transcript, recName) => {
        reply.forgetModelChoices();
        requests.length = 0;
        const id = await addRecording({ filename: recName, transcripts: [{ id: 1, text: transcript, plain: transcript, time: Date.now() }] });
        let failure = '';
        const progress = [];
        try { await reply.runSummary(id, text => progress.push(text)); } catch (err) { failure = `${err.name}: ${err.message}`; }
        const chat = requests.find(request => request.path.endsWith('/v1/chat/completions'));
        return { id, failure, progress, chat, stored: (await row(id)).summaries || [] };
    };

    await window.refreshAiServer();
    eq(document.getElementById('ai-server-status').textContent, 'OpenAI-compatible server at /ai (detected)',
       'settings: Detect finds basalt at /ai and says which kind of server answered');
    ok(/qwen4 · 262,144 tokens/.test(document.getElementById('set-ai-model').innerHTML)
       && /context of 262,144 tokens/.test(document.getElementById('ai-model-status').textContent),
       `settings: the model list shows the context the server reports (${document.getElementById('ai-model-status').textContent})`);
    eq(document.getElementById('ai-loaded-status').textContent, 'qwen4',
       'settings: "Loaded on the server" works for basalt too, from its model listing');

    const whole = await askedWith('We agreed to ship on Friday.', 'basalt reply');
    ok(whole.chat && whole.chat.path === '/ai/v1/chat/completions' && whole.chat.body.model === 'qwen4' && whole.chat.body.stream === true,
       `basalt reply: the default model qwen4 is asked over the chat completions route at /ai (${whole.failure})`);
    ok(whole.chat && !('max_tokens' in whole.chat.body) && !('options' in whole.chat.body) && !('keep_alive' in whole.chat.body)
       && /We agreed to ship on Friday\./.test(whole.chat.body.messages[0].content),
       `basalt reply: with the transcript, and no context size and no output limit: the server owns the context (${JSON.stringify(whole.chat && whole.chat.body).slice(0, 300)})`);
    ok(whole.stored.length === 1 && whole.stored[0].text === 'Friday works.' && whole.stored[0].thinking === 'The user wants a date.'
       && !whole.stored[0].end && whole.stored[0].model === 'qwen4',
       `basalt reply: the reply is stored whole, with its reasoning kept beside it (${JSON.stringify(whole.stored[0])})`);
    ok(whole.progress.indexOf('__thinking__') >= 0 && whole.progress.indexOf('__thinking__') < whole.progress.indexOf('__first_token__'),
       'basalt reply: the reasoning streams before the answer, for the folded view');

    contextOfQwen4 = 16384;
    const long = await askedWith('word '.repeat(30000), 'basalt long');
    const sentChars = long.chat ? long.chat.body.messages[0].content.length : 0;
    ok(long.stored[0] && long.stored[0].condensed && sentChars > 0 && sentChars < 150000
       && long.progress.includes('Context condensed to fit 16,384 tokens...'),
       `basalt reply: a transcript longer than the context the server reports is condensed to fit it first (${sentChars} chars, ${long.failure})`);
    const scales = JSON.parse(localStorage.getItem('ai-token-scale') || '{}');
    ok(Number(scales.qwen4) > 1.1, `basalt reply: the prompt count from the usage chunk teaches the token estimate (${JSON.stringify(scales)})`);
    contextOfQwen4 = 262144;

    chatRefusal = 'prompt of 300000 tokens does not fit the KV pool (262144 tokens)';
    const refused = await askedWith('We agreed to ship on Friday.', 'basalt refused');
    ok(/Reply server refused the request \(HTTP 400\): prompt of 300000 tokens does not fit the KV pool/.test(refused.failure)
       && refused.stored.length === 0,
       `basalt reply: a refusal reaches the person in the server's own words, and nothing is stored (${refused.failure})`);
    chatRefusal = null;

    chatBody = sse(chunk({ content: 'Half an' })) + sse(chunk({ content: ' answer' }));
    const dropped = await askedWith('We agreed to ship on Friday.', 'basalt dropped');
    ok(dropped.stored[0] && dropped.stored[0].end && dropped.stored[0].end.state === 'interrupted'
       && /^Half an answer\n\n⚠️ Reply interrupted/.test(dropped.stored[0].text),
       `basalt reply: a stream that stops without a finish is stored as interrupted (${JSON.stringify(dropped.stored[0] && dropped.stored[0].end)})`);
    chatBody = WHOLE;

    localStorage.setItem('set-ai-model', 'qwen3.8');
    const cold = await askedWith('We agreed to ship on Friday.', 'basalt cold');
    ok(cold.progress.includes('Loading qwen3.8 on the server...') && cold.chat && cold.chat.body.model === 'qwen3.8'
       && cold.stored.length === 1,
       `basalt reply: a model basalt has not loaded is asked for anyway, since basalt loads it for the request, and the wait says so (${cold.progress.join(' | ')})`);
    localStorage.removeItem('set-ai-model');

    engine = 'ollama';
    await window.refreshAiServer();
    eq(document.getElementById('ai-server-status').textContent, 'Ollama at /ai (detected)',
       'rollback: with basalt stopped and Ollama on the same address, Settings finds Ollama');
    ok(/qwen4:latest .*80% on GPU, the rest on CPU/.test(document.getElementById('ai-loaded-status').textContent),
       `rollback: and Ollama's GPU placement shows again (${document.getElementById('ai-loaded-status').textContent})`);

    globalThis.fetch = realFetch;
    aiServer.forgetAiServer();
    reply.forgetModelChoices();
}

// A recording that stopped on a capture failure carries a notice; ✕ dismisses it for good.
{
    await clearAll();
    const gui = await import('../../src/js/gui.js');
    const walk = node => [node, ...((node && node.children) || []).flatMap(walk)];
    const rowHtml = recId => (walk(document.getElementById('recordingsList')).find(node => node && node.id === `rec-${recId}`) || {}).innerHTML || '';
    const captureError = { kind: 'microphone', message: 'Microphone input ended unexpectedly.', occurredAt: Date.now() };
    const id = await addRecording({ filename: 'mic lost', captureError }, { audio: wav(1) });
    const lost = await addRecording({ filename: 'mic lost (incomplete)', captureError, incompleteAudio: true,
                                      unsavedFragmentCount: 2, unsavedBytes: 2048 }, { audio: wav(1) });
    const saving = await addRecording({ filename: 'still saving', captureError, processing: true, captureState: 'finalize-error' });
    await gui.renderList({ force: true });
    await settle();
    ok(/the microphone input ended unexpectedly\. Audio captured before the failure was saved successfully/.test(rowHtml(id))
       && /data-action="dismissCaptureWarning" data-rec-id="\d+"/.test(rowHtml(id)),
       'capture notice: the notice offers ✕ to dismiss it');
    ok(/data-action="dismissCaptureWarning"/.test(rowHtml(lost)), 'capture notice: so does the notice about audio that could not be stored');

    ok(await window.dismissCaptureWarning(id), 'capture notice: a tap on ✕ dismisses it');
    const after = await row(id);
    ok(!after.captureError && Number(after.audioBytes) > 0 && after.filename === 'mic lost',
       'capture notice: it is removed from the stored recording, and nothing else about the recording changes');
    ok(!/ended unexpectedly/.test(rowHtml(id)), 'capture notice: and is gone from the row');
    page.reset();
    await gui.renderList({ force: true });
    await settle();
    ok(!/ended unexpectedly/.test(rowHtml(id)) && /ended unexpectedly/.test(rowHtml(lost)),
       'capture notice: it stays gone when the app is opened again, and only the dismissed one goes');

    ok(await window.dismissCaptureWarning(lost), 'capture notice: the notice about lost audio can be dismissed too');
    const lostAfter = await row(lost);
    ok(!lostAfter.captureError && lostAfter.incompleteAudio === true && / \(incomplete\)$/.test(lostAfter.filename),
       'capture notice: the recording stays marked incomplete in its name and record');
    eq(await window.dismissCaptureWarning(saving), false, 'capture notice: a recording that is not saved yet is left as it is');
    ok(!!(await row(saving)).captureError, 'capture notice: its failure is still there for the save to use');
}

// A setting with two values is an on/off switch that stores exactly what its dropdown stored.
{
    const wavSwitch = { tagName: 'INPUT', type: 'checkbox', checked: false,
                        getAttribute: name => ({ 'data-on': 'wav', 'data-off': 'opus' })[name] ?? null };
    settings.showControlValue(wavSwitch, 'wav');
    ok(wavSwitch.checked === true && settings.controlValue(wavSwitch) === 'wav',
       'settings switch: a switch shows a stored value as on, and stores it back as that value, not as true');
    settings.showControlValue(wavSwitch, 'opus');
    ok(wavSwitch.checked === false && settings.controlValue(wavSwitch) === 'opus',
       'settings switch: and off as the other value');
    const dropdown = { tagName: 'SELECT', value: '32', getAttribute: () => null };
    settings.showControlValue(dropdown, '48');
    ok(settings.controlValue(dropdown) === '48', 'settings switch: a dropdown is read and set as before');
}

// A recording recovered after the app was closed under it says when that happened; ✕ removes the note.
{
    await clearAll();
    const gui = await import('../../src/js/gui.js');
    const walk = node => [node, ...((node && node.children) || []).flatMap(walk)];
    const rowHtml = recId => (walk(document.getElementById('recordingsList')).find(node => node && node.id === `rec-${recId}`) || {}).innerHTML || '';
    const atStop = await addRecording({ filename: 'closed at stop',
                                        interruption: { during: 'stop', step: 'releasing', lastAliveAt: Date.now() } }, { audio: wav(1) });
    const midway = await addRecording({ filename: 'closed while recording',
                                        interruption: { during: 'recording', lastAliveAt: Date.now() } }, { audio: wav(1) });
    await gui.renderList({ force: true });
    await settle();
    ok(/closed while it was stopping this recording \(letting go of the microphone and the encoder\)\. Its audio had been saved by then/.test(rowHtml(atStop))
       && /data-action="dismissInterruption" data-rec-id="\d+"/.test(rowHtml(atStop)),
       'interruption note: a recording recovered after the app was closed during Stop says at which step, and offers ✕');
    ok(/closed while it was recording, before it could save the recording itself\. .*at most the last few seconds of audio are missing/.test(rowHtml(midway)),
       'interruption note: one closed while recording says at most its last seconds are missing');
    ok(await window.dismissInterruption(atStop), 'interruption note: a tap on ✕ dismisses it');
    const after = await row(atStop);
    ok(!after.interruption && Number(after.audioBytes) > 0 && after.filename === 'closed at stop',
       'interruption note: it is removed from the stored recording, and nothing else about the recording changes');
    ok(!/closed while it was stopping/.test(rowHtml(atStop)) && /closed while it was recording/.test(rowHtml(midway)),
       'interruption note: and only that one is gone from the list');
}

// The system log: written to a database of its own, read back across page loads, and a page load
// that never said it was ending is reported once by the next one.
{
    const { createDebugLog, LOG_DB_NAME } = await import('../../src/js/debug-log.js');
    const stored = () => memoryIdb.rows('entries', LOG_DB_NAME);
    let clock = Date.now();
    const now = () => clock;
    const first = createDebugLog({ sessionId: 'first-page', now, holdSession() {}, liveSessions: async () => new Set() });
    first.add('info', 'app', 'logged before the database was open');
    await first.install({ build: '143', visibility: 'visible' });
    first.add('info', 'recorder', 'recording 7 starting');
    first.add('warn', 'stop', 'recording 7: releasing (letting go of the microphone and the encoder)');
    await settle();
    await memoryIdb.idle();
    ok(stored().some(entry => /logged before the database was open/.test(entry.m))
       && stored().some(entry => entry.l === 'warn' && /releasing/.test(entry.m)),
       `system log: what is logged before the database opens is kept, and a warning is on disk at once (${stored().length} entries)`);
    await first.flush();
    ok(stored().some(entry => /recording 7 starting/.test(entry.m)), 'system log: and flush() puts every entry on disk');

    clock += 60000;
    const second = createDebugLog({ sessionId: 'second-page', now, holdSession() {}, liveSessions: async () => new Set() });
    await second.install({ build: '143', visibility: 'visible' });
    const cutOff = (await second.read()).filter(entry => entry.s === 'second-page' && /ended without the page closing normally/.test(entry.m));
    ok(cutOff.length === 1 && cutOff[0].l === 'warn' && /\[stop\] recording 7: releasing/.test(cutOff[0].m)
       && /most likely crashed/.test(cutOff[0].m),
       `system log: the next page load says the one before was cut off while on screen, and what it was doing last (${cutOff[0] && cutOff[0].m})`);
    await second.markEnded();

    clock += 60000;
    const thirdBefore = createDebugLog({ sessionId: 'still-open', now, holdSession() {}, liveSessions: async () => new Set() });
    await thirdBefore.install({ build: '143', visibility: 'visible' });
    await thirdBefore.flush();
    const fourth = createDebugLog({ sessionId: 'fourth-page', now, holdSession() {}, liveSessions: async () => new Set(['still-open']) });
    await fourth.install({ build: '143', visibility: 'visible' });
    ok(!(await fourth.read()).some(entry => entry.s === 'fourth-page' && /ended without the page closing normally/.test(entry.m)),
       'system log: neither a page that closed normally nor one still open in another tab is reported as cut off');

    const small = createDebugLog({ sessionId: 'trimmed', now, maxEntries: 20, holdSession() {}, liveSessions: async () => new Set(['still-open', 'fourth-page']) });
    await small.install({ build: '143' });
    for (let i = 0; i < 150; i++) small.add('info', 'app', `entry ${i}`);
    await small.flush();
    ok(stored().length === 20 && stored().some(entry => entry.m === 'entry 149') && !stored().some(entry => entry.m === 'entry 0'),
       `system log: it keeps only the newest entries (${stored().length} kept)`);
    await small.clear();
    ok(stored().length === 0, 'system log: Clear empties it');
}

// Installed for the page, the log takes every console message, and ❓ → 🧾 shows it.
{
    const debugLog = await import('../../src/js/debug-log.js');
    const logsView = await import('../../src/js/logs-view.js');
    await debugLog.installSystemLog({ build: '143' });
    logsView.exposeLogsGlobals();
    console.warn('a warning only the console saw');
    await debugLog.flushSystemLog(2000);
    await window.openLogs();
    const shown = document.getElementById('logsText').textContent;
    ok(/WARN   \[console\] a warning only the console saw/.test(shown) && /\[app\] started · build 143/.test(shown),
       'system log: a console message lands in the log, and Open system logs shows it with how the app started');
    ok(document.getElementById('logsOverlay').classList.contains('open'), 'system log: the log opens over the help');
    page.answer(true);
    ok(await window.clearLogs(), 'system log: Clear asks first and then clears');
    ok(!/a warning only the console saw/.test(document.getElementById('logsText').textContent),
       'system log: and the cleared entries are gone from the view');
    window.closeLogs();
    ok(!document.getElementById('logsOverlay').classList.contains('open'), 'system log: ✕ closes it');
}

// 📑, the fourth button under a recording: a first tap asks which of three, and only the choice
// copies or downloads (Build 146).
{
    await clearAll();
    const gui = await import('../../src/js/gui.js');
    const { openRecordingExport, recordingExportOpen } = await import('../../src/js/recording-export.js');
    const { buildRecordingCopy } = await import('../../src/js/export-core.js');
    localStorage.setItem('set-ai-instructions', 'Answer briefly.');
    const id = await addRecording({
        filename: '2026-11-21 17:30 - kitchen', title: 'Kitchen plans',
        contextChain: [
            { inputText: 'last week I said', outputText: 'last week the AI said',
              text: '[User Scribe Input]: last week I said\n[AI Summary/Reply Output]: last week the AI said\n',
              label: 'Continued from: 2026-11-14 10:00 (T1 S1)', srcTimestamp: '2026-11-14 10:00', sourceRecId: 1 },
            { inputText: 'a pasted article', outputText: '', text: '[Pasted Note]: a pasted article\n',
              label: 'Pasted: 2026-11-21 17:00', pasted: true, sourceRecId: null }
        ],
        transcripts: [{ id: 't1', source: 'S', text: '[00:01] what shall we do with the kitchen', plain: 'what shall we do with the kitchen', time: Date.now() }],
        summaries: [{ id: 's1', transcriptId: 't1', text: 'Paint it green.', model: 'qwen3:8b', time: Date.now(),
                      thinking: 'they asked about the kitchen, so I will mull it over' }]
    });
    const onlyContext = await addRecording({ filename: 'only a paste',
        contextChain: [{ inputText: 'pasted alone', outputText: '', text: '[Pasted Note]: pasted alone\n', label: 'Pasted: now', pasted: true }] });
    const empty = await addRecording({ filename: 'nothing yet' });
    await gui.renderList({ force: true });
    await settle();
    const walk = node => [node, ...((node && node.children) || []).flatMap(walk)];
    const rowHtml = recId => (walk(document.getElementById('recordingsList')).find(node => node && node.id === `rec-${recId}`) || {}).innerHTML || '';
    const bottomActions = recId => [...((rowHtml(recId).match(/<div class="bottom-actions"[\s\S]*?<\/div>/) || [''])[0])
        .matchAll(/data-action="([^"]+)"/g)].map(match => match[1]);
    eq(bottomActions(id).join(' '), 'deleteRec continueConv toggleLinkRec exportRec',
       'export: a recording with text has four buttons at the bottom, 📑 the fourth');
    ok(/id="btn-export-\d+"[^>]*>📑<\/button>/.test(rowHtml(id)), 'export: and the fourth is 📑');
    eq(bottomActions(onlyContext).join(' '), 'deleteRec exportRec', 'export: a recording that only carries context can still copy it');
    eq(bottomActions(empty).join(' '), 'deleteRec', 'export: a recording with no text at all has nothing to copy');

    const copied = [];
    const realWrite = navigator.clipboard.writeText;
    navigator.clipboard.writeText = async text => { copied.push(String(text)); };
    const overlay = document.getElementById('exportOverlay');
    const rec = await row(id);
    const instructions = 'Answer briefly.';

    let asked = openRecordingExport(id, { transcriptId: 't1' });
    await settle();
    ok(overlay.classList.contains('open') && recordingExportOpen() && copied.length === 0,
       'export: the first tap opens the three choices and copies nothing yet');
    ok(/Context, transcript and the AI reply, without the AI's thinking · /.test(document.getElementById('exportCopyAllInfo').textContent)
       && /exactly what the AI was given/.test(document.getElementById('exportCopyUserInfo').textContent)
       && /structured JSON/.test(document.getElementById('exportZipInfo').textContent)
       && /Kitchen plans · 3 context items/.test(document.getElementById('exportHint').textContent),
       'export: each choice says what it takes, and the box names the recording and counts its context as the row does');
    document.getElementById('exportCopyAll').onclick();
    eq(JSON.stringify(await asked), '{"choice":"all","ok":true}', 'export: 📋 Copy everything copies');
    eq(JSON.stringify(copied), JSON.stringify([buildRecordingCopy(rec, { instructions, transcriptId: 't1' })]), 'export: context, transcript and replies, in one go');
    ok(copied[0].includes('last week the AI said') && copied[0].includes('a pasted article')
       && copied[0].includes('what shall we do with the kitchen') && copied[0].includes('Paint it green.')
       && !copied[0].includes('mull it over'),
       'export: every context item, the transcript and the reply, never the thinking');
    ok(!overlay.classList.contains('open') && !recordingExportOpen(), 'export: and the box closes');

    asked = openRecordingExport(id, { transcriptId: 't1' });
    await settle();
    document.getElementById('exportCopyUser').onclick();
    eq(JSON.stringify(await asked), '{"choice":"user","ok":true}', 'export: 🎤 Copy without AI replies copies');
    eq(copied[1], buildRecordingCopy(rec, { instructions, transcriptId: 't1', withReplies: false }),
       'export: the context and the transcript');
    ok(copied[1].includes('last week the AI said') && !copied[1].includes('Paint it green.'),
       'export: keeping the context items whole but leaving this recording\'s replies out');

    asked = openRecordingExport(id, { transcriptId: 't1' });
    await settle();
    document.getElementById('exportCancel').onclick();
    eq(await asked, null, 'export: Cancel closes the box');
    eq(copied.length, 2, 'export: having copied nothing');

    asked = openRecordingExport(id, { transcriptId: 't1' });
    await settle();
    document.getElementById('exportZip').onclick();
    eq(JSON.stringify(await asked), '{"choice":"zip","ok":true}', 'export: 📦 Download .zip downloads');
    const download = page.downloads.at(-1);
    eq(download && download.name, 'Kitchen plans.zip', 'export: a ZIP named after the recording');
    const entries = zipEntries(new Uint8Array(await download.blob.arrayBuffer()));
    eq([...entries.keys()].join(), 'recording.json', 'export: holding recording.json');
    const data = JSON.parse(new TextDecoder().decode(entries.get('recording.json')));
    ok(data.format === 'myai-recording' && data.context.length === 2 && data.transcripts.length === 1
       && data.replies.length === 1 && data.replies[0].text === 'Paint it green.' && data.aiInstructions === instructions
       && !JSON.stringify(data).includes('mull it over'),
       `export: the recording as structured JSON: its context, transcripts and replies, without the thinking (${JSON.stringify(data).slice(0, 200)})`);
    eq(copied.length, 2, 'export: and the clipboard was left alone');

    const listeners = {};
    const realAdd = document.addEventListener;
    document.addEventListener = (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); };
    gui.wireActionDelegation();
    document.addEventListener = realAdd;
    const tapped = { dataset: { action: 'exportRec', recId: String(id) }, focus() {} };
    for (const fn of listeners.click || []) fn({ target: { closest: () => tapped } });
    await settle();
    ok(recordingExportOpen() && overlay.classList.contains('open') && copied.length === 2,
       'export: a tap on the row\'s 📑 opens the choices through the app\'s own buttons, and copies nothing yet');
    document.getElementById('exportCancel').onclick();
    navigator.clipboard.writeText = realWrite;
}

await clearAll();
memoryIdb.reset();
console.log(`✓ all ${assertions} app-behaviour assertions passed`);
emitTestResult('app-behaviour', 'pass', { assertions });
process.exit(0);
