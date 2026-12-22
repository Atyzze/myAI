// The sync engine against a calendar server double that answers the way other CalDAV servers do
// where Radicale does not: a PUT to a deleted event answered with 404 rather than 412, no
// sync-collection (only a full listing), a create whose answer gets lost, an error on one event, a
// calendar removed elsewhere, an answer that breaks off. The engine must keep the person's changes in
// each case.
import { suite } from '../helpers/check.mjs';

const { DavError, DavClient } = await import('../../src/js/caldav.js');
const { SyncEngine } = await import('../../src/js/sync.js');
const { MemoryStore } = await import('../../src/js/store.js');
const { splitCalendarFile } = await import('../../src/js/transfer.js');
const model = await import('../../src/js/event-model.js');
const tz = await import('../../src/js/tz.js');

const { ok, eq, finish } = suite('sync-fake');
const AMS = tz.ianaZone('Europe/Amsterdam');

// One calendar (or more: `more`), its items, and a log of changes for sync tokens.
class FakeServer {
    constructor({ missingPut = 404, syncCollection = true } = {}) {
        this.missingPut = missingPut;
        this.syncCollectionSupported = syncCollection;
        this.items = new Map();
        this.version = 1;
        this.log = [];
        this.etagCounter = 1;
        this.calendar = { href: '/u/cal/', name: 'Personal', color: '#4caf50', components: ['VEVENT'], readOnly: false, order: 0 };
        this.more = [];
        this.failing = new Map(); // href -> the status it is answered with
        this.loseNextPutAnswer = false;
        this.requests = [];
    }
    touch(href) { this.version++; this.log.push({ version: this.version, href }); }
    client() {
        const server = this;
        const fail = (status, message) => {
            const kind = status === 412 ? 'conflict' : status === 404 ? 'gone' : status === 501 ? 'unsupported' : status >= 500 ? 'server' : 'refused';
            return new DavError(message, { status, kind });
        };
        const failIfAsked = href => {
            if (server.failing.has(href)) throw fail(server.failing.get(href), `Saving the event failed: the server answered ${server.failing.get(href)}.`);
        };
        const calendars = () => [...(server.calendarGone ? [] : [server.calendar]), ...server.more];
        return {
            async discover() { return { principal: '/u/', home: '/u/' }; },
            async listCalendars() {
                return calendars().map(c => ({ ...c, ctag: `"c${server.version}"`, syncToken: server.syncCollectionSupported ? `t${server.version}` : null }));
            },
            async syncCollection(href, token) {
                server.requests.push('REPORT sync-collection');
                if (!server.syncCollectionSupported) throw fail(501, 'not supported');
                const since = token ? Number(String(token).slice(1)) : 0;
                if (since > server.version) throw new DavError('The sync token expired.', { status: 403, kind: 'invalid-token' });
                const touched = new Set(server.log.filter(e => e.version > since).map(e => e.href));
                const changed = [];
                const removed = [];
                for (const h of (token ? touched : server.items.keys())) {
                    if (!h.startsWith(href)) continue;
                    if (server.items.has(h)) changed.push({ href: h, etag: server.items.get(h).etag });
                    else removed.push(h);
                }
                return { token: `t${server.version}`, changed, removed };
            },
            async listEtags(calendarHref) {
                server.requests.push('PROPFIND etags');
                return [...server.items].filter(([href]) => href.startsWith(calendarHref)).map(([href, item]) => ({ href, etag: item.etag }));
            },
            async multiget(href, hrefs) {
                return hrefs.map(h => (server.items.has(h) ? { href: h, status: 200, ...server.items.get(h) } : { href: h, status: 404, etag: '', data: null }));
            },
            async get(href) { return server.items.has(href) ? { ...server.items.get(href) } : null; },
            async put(href, data, { etag = null, create = false } = {}) {
                server.requests.push(`PUT ${etag ? 'if-match' : create ? 'if-none-match' : ''}`);
                failIfAsked(href);
                if (!calendars().some(c => href.startsWith(c.href))) throw fail(409, 'Saving the event failed: the server answered 409.');
                const existing = server.items.get(href);
                if (etag && !existing) throw fail(server.missingPut, 'Saving the event failed');
                if (etag && existing.etag !== etag) throw fail(412, 'changed elsewhere');
                if (create && existing) throw fail(412, 'exists');
                const item = { etag: `"e${server.etagCounter++}"`, data };
                server.items.set(href, item);
                server.touch(href);
                if (server.loseNextPutAnswer) {
                    server.loseNextPutAnswer = false;
                    throw new DavError('The calendar server cannot be reached.', { kind: 'offline' });
                }
                return { etag: item.etag };
            },
            async remove(href, { etag = null } = {}) {
                server.requests.push(`DELETE ${href}`);
                const existing = server.items.get(href);
                if (!existing) throw fail(404, 'gone');
                if (etag && existing.etag !== etag) throw fail(412, 'changed elsewhere');
                server.items.delete(href);
                server.touch(href);
                return true;
            },
            async mkcalendar() { return true; },
            async proppatch() { return true; },
            async removeCollection() { return true; }
        };
    }
}

let clock = Date.UTC(2026, 9, 8, 10, 0, 0);
const device = server => {
    const store = new MemoryStore();
    return { store, engine: new SyncEngine({ dav: server.client(), store, now: () => clock }) };
};
const event = (uid, summary) => model.createEvent({ ...model.blankForm({ date: '2026-10-20', hour: 9, zoneId: 'Europe/Amsterdam' }), summary },
    { uid, nowMs: clock, viewerZone: AMS });
const edit = (text, summary) => {
    const form = model.formFromOccurrence(text, null, AMS);
    return model.updateEvent(text, { ...form, summary }, { nowMs: clock, viewerZone: AMS });
};
const summaries = async store => (await store.listObjects()).map(o => (/SUMMARY:(.*)\r\n/.exec(o.data) || [])[1]).sort();

// ---- an event edited here and deleted elsewhere, on a server that answers 404 ---------------------------------
for (const missingPut of [404, 412]) {
    const server = new FakeServer({ missingPut });
    const phone = device(server);
    const laptop = device(server);
    await phone.engine.sync();
    const e = event('gym', 'Gym');
    const href = await phone.engine.saveEvent({ calendar: '/u/cal/', data: e.text, uid: e.uid });
    await phone.engine.sync();
    await laptop.engine.sync();
    clock += 60000;
    await laptop.engine.saveEvent({ href, calendar: '/u/cal/', data: edit(e.text, 'Gym (legs)') });
    clock += 60000;
    await phone.engine.deleteEvent(href);
    await phone.engine.sync();
    eq(server.items.has(href), false, `(${missingPut}) deleted on the phone`);
    const result = await laptop.engine.sync();
    eq(result.error, null, `(${missingPut}) the laptop's sync goes through`);
    ok(server.items.has(href) && /SUMMARY:Gym \(legs\)/.test(server.items.get(href).data),
       `an event edited on one device and deleted on another is put back with the edit, also when the server answers ${missingPut}`);
}

// ---- a server without sync-collection -------------------------------------------------------------------------------------
{
    const server = new FakeServer({ syncCollection: false });
    const a = device(server);
    const b = device(server);
    await a.engine.sync();
    for (const [uid, summary] of [['one', 'One'], ['two', 'Two'], ['three', 'Three']]) {
        const e = event(uid, summary);
        await a.engine.saveEvent({ calendar: '/u/cal/', data: e.text, uid: e.uid });
    }
    eq((await a.engine.sync()).error, null, 'without sync-collection the sync still goes through');
    eq((await b.engine.sync()).fetched, 3, 'the other device fetches the events from a full listing');
    await a.engine.deleteEvent('/u/cal/two.ics');
    await a.engine.sync();
    const again = await b.engine.sync();
    eq([again.removed, await summaries(b.store)], [1, ['One', 'Three']], 'and notices one deleted elsewhere');
    const quiet = await b.engine.sync();
    eq([quiet.fetched, quiet.removed], [0, 0], 'a sync with nothing new fetches nothing (the calendar tag did not change)');
    ok(server.requests.includes('PROPFIND etags'), 'it lists the calendar instead of asking for changes');
}

// ---- a create whose answer was lost ------------------------------------------------------------------------------------------
{
    const server = new FakeServer();
    const a = device(server);
    await a.engine.sync();
    const e = event('lost', 'Answer lost');
    await a.engine.saveEvent({ calendar: '/u/cal/', data: e.text, uid: e.uid });
    server.loseNextPutAnswer = true;
    const first = await a.engine.sync();
    eq(first.error && first.error.kind, 'offline', 'the connection drops after the server stored the event');
    eq((await a.store.listOutbox()).length, 1, 'so the change stays queued');
    const second = await a.engine.sync();
    eq(second.error, null, 'the next sync goes through');
    eq([(await a.store.listOutbox()).length, server.items.size, (await summaries(a.store))], [0, 1, ['Answer lost']],
       'and the event is there once, nothing left to send');
    eq(server.requests.filter(r => r.startsWith('PUT')), ['PUT if-none-match', 'PUT if-none-match'],
       'it recognises the event already arrived, and does not write it a second time (other devices would fetch it again)');
}

// ---- a change the server refuses outright ---------------------------------------------------------------------------------------
{
    const server = new FakeServer();
    const a = device(server);
    await a.engine.sync();
    const client = server.client();
    server.client = () => ({ ...client, put: async () => { throw new DavError('Saving the event failed: the server answered 403.', { status: 403, kind: 'refused' }); } });
    const refusing = device(server);
    await refusing.engine.sync();
    const e = event('nope', 'Refused');
    await refusing.engine.saveEvent({ calendar: '/u/cal/', data: e.text, uid: e.uid });
    const result = await refusing.engine.sync();
    eq(result.error, null, 'a refused change does not stop the sync');
    const problems = await refusing.store.getMeta('problems');
    ok(problems && /Not saved/.test(problems[0].message) && problems[0].summary === 'Refused', 'it is noted by its title');
}

// ---- the server loses events: the device keeps a copy to put back --------------------------------------------------------
{
    const { worthKeeping } = await import('../../src/js/sync.js');
    eq([worthKeeping(2, 12), worthKeeping(3, 12), worthKeeping(3, 4), worthKeeping(9, 400), worthKeeping(10, 400), worthKeeping(0, 0)],
       [false, true, true, false, true, false], 'a copy is kept when 3 or more go from a small calendar, a quarter of a bigger one, or 10 at once');

    const server = new FakeServer();
    const phone = device(server);
    const other = device(server);
    await phone.engine.sync();
    for (let i = 1; i <= 12; i++) {
        const e = event(`life-${i}`, `Appointment ${i}`);
        await phone.engine.saveEvent({ calendar: '/u/cal/', data: e.text, uid: e.uid });
    }
    await phone.engine.sync();
    await other.engine.sync();
    await other.engine.deleteEvent('/u/cal/life-1.ics');
    await other.engine.deleteEvent('/u/cal/life-2.ics');
    await other.engine.sync();
    await phone.engine.sync();
    eq([(await phone.store.listObjects()).length, (await phone.engine.keptCopies()).length], [10, 0],
       'two events deleted on another device just go: no copy for ordinary deletes');

    // The box's disk is replaced and nothing restored: the server starts over, empty.
    server.items.clear();
    server.log = [];
    server.version = 1;
    const wiped = await phone.engine.sync();
    eq(wiped.error, null, 'the sync after the loss goes through');
    const copies = await phone.engine.keptCopies();
    eq([(await phone.store.listObjects()).length, copies.length, copies[0] && copies[0].items.length, copies[0] && copies[0].reason],
       [0, 1, 10, 'events'], 'the device follows the server, but keeps a copy of the ten events that went');
    if (copies[0]) {
        const back = await phone.engine.restoreCopy(copies[0].id, '/u/cal/');
        eq(back, { restored: 10, skipped: 0 }, 'putting the copy back sends all ten again');
        eq((await phone.engine.sync()).error, null, 'with the next sync');
        eq([server.items.size, (await phone.engine.keptCopies()).length], [10, 0], 'the server has them again, and the copy is used up');
    }

    server.calendarGone = true;
    await phone.engine.sync();
    const gone = await phone.engine.keptCopies();
    eq([gone.length, gone[0] && gone[0].reason, gone[0] && gone[0].calendar.name, gone[0] && gone[0].items.length], [1, 'calendar', 'Personal', 10],
       'a whole calendar gone from the server is kept too, with its name');
    if (gone[0]) {
        await phone.engine.discardCopy(gone[0].id);
        eq((await phone.engine.keptCopies()).length, 0, 'and a copy that is not wanted can be thrown away');
    }
}

const notes = async dev => ((await dev.store.getMeta('problems')) || []);
const titleIn = text => (/SUMMARY:(.*)\r\n/.exec(text || '') || [])[1];

// ---- the server fails on one event ---------------------------------------------------------------------------------------
{
    const server = new FakeServer();
    const phone = device(server);
    const laptop = device(server);
    await phone.engine.sync();
    for (const [uid, title] of [['bad', 'Bad one'], ['fine', 'Fine'], ['later', 'Also fine']]) {
        const e = event(uid, title);
        await phone.engine.saveEvent({ calendar: '/u/cal/', data: e.text, uid });
    }
    await laptop.engine.sync();
    const theirs = event('theirs', 'From the laptop');
    await laptop.engine.saveEvent({ calendar: '/u/cal/', data: theirs.text, uid: theirs.uid });
    await laptop.engine.sync();
    server.failing.set('/u/cal/bad.ics', 500);
    const first = await phone.engine.sync();
    eq([first.error, first.pushed, [...server.items.keys()].sort()], [null, 2, ['/u/cal/fine.ics', '/u/cal/later.ics', '/u/cal/theirs.ics']],
       'one event the server answers with 500 does not keep the others from being sent');
    eq(await summaries(phone.store), ['Also fine', 'Bad one', 'Fine', 'From the laptop'], 'nor what is new on the server from being fetched, and it stays on the device');
    eq([phone.engine.status.state, phone.engine.status.pending, /500/.test(phone.engine.status.message)], ['pending', 1, true], 'the sync says that one waits, and why');
    await phone.engine.sync();
    eq((await notes(phone)).filter(p => p.summary === 'Bad one' && /Not saved yet/.test(p.message)).length, 1, 'it is listed once, however often it is tried');
    server.failing.clear();
    await phone.engine.sync();
    eq([server.items.has('/u/cal/bad.ics'), phone.engine.status.state, (await notes(phone)).length], [true, 'ok', 0],
       'it is sent as soon as the server takes it, and no longer listed');

    // More of them than are tried in a row: the others still get their turn.
    for (let i = 1; i <= 4; i++) {
        const e = event(`stuck-${i}`, `Stuck ${i}`);
        server.failing.set(`/u/cal/stuck-${i}.ics`, 500);
        await phone.engine.saveEvent({ calendar: '/u/cal/', data: e.text, uid: e.uid });
    }
    const last = event('last', 'Last in line');
    await phone.engine.saveEvent({ calendar: '/u/cal/', data: last.text, uid: last.uid });
    server.requests.length = 0;
    await phone.engine.sync();
    eq(server.requests.filter(r => r.startsWith('PUT')).length, 3, 'after three failures in a row the rest wait for the next sync');
    await phone.engine.sync();
    ok(server.items.has('/u/cal/last.ics'), 'which starts with those that have not failed yet');
}

// ---- an event with a change not yet sent, in a calendar removed on another device ------------------------------------------
for (const answer of [409, 500]) {
    const server = new FakeServer();
    server.more = [{ ...server.calendar, href: '/u/work/', name: 'Work' }];
    const phone = device(server);
    await phone.engine.sync();
    const sent = event('sent', 'Already there');
    await phone.engine.saveEvent({ calendar: '/u/work/', data: sent.text, uid: sent.uid });
    await phone.engine.sync();
    const unsent = event('unsent', 'Written on the train');
    await phone.engine.saveEvent({ calendar: '/u/work/', data: unsent.text, uid: unsent.uid });
    server.more = [];
    server.items.clear();
    if (answer !== 409) server.failing.set('/u/work/unsent.ics', answer);
    await phone.engine.sync();
    const copies = await phone.engine.keptCopies();
    eq([copies.length, copies[0] && copies[0].reason, copies[0] && copies[0].items.map(titleIn).sort()], [1, 'calendar', ['Already there', 'Written on the train']],
       `an event not yet sent when its calendar is removed elsewhere is in the copy this device keeps (server answers ${answer})`);
    eq((await phone.store.listOutbox()).length, 0, 'and nothing is left waiting for a calendar that is gone');
    const back = copies[0] ? await phone.engine.restoreCopy(copies[0].id, '/u/cal/') : {};
    await phone.engine.sync();
    eq([back.restored, server.items.has('/u/cal/unsent.ics')], [2, true], 'it can be put back into another calendar');
}

// ---- refused changes: what was written is kept ---------------------------------------------------------------------------------
{
    const server = new FakeServer();
    const phone = device(server);
    await phone.engine.sync();
    const e = event('dentist', 'Dentist');
    const href = await phone.engine.saveEvent({ calendar: '/u/cal/', data: e.text, uid: e.uid });
    await phone.engine.sync();
    server.failing.set(href, 403);
    server.failing.set('/u/cal/new.ics', 403);
    clock += 60000;
    await phone.engine.saveEvent({ href, calendar: '/u/cal/', data: edit(e.text, 'Dentist with the long note') });
    const n = event('new', 'New and refused');
    await phone.engine.saveEvent({ calendar: '/u/cal/', data: n.text, uid: n.uid });
    await phone.engine.sync();
    const copies = await phone.engine.keptCopies();
    eq([copies.length, copies[0] && copies[0].reason, copies[0] && copies[0].items.map(titleIn).sort()], [1, 'refused', ['Dentist with the long note', 'New and refused']],
       'changes the server refuses are kept on the device, together in one copy');
    eq(await summaries(phone.store), ['Dentist'], 'while the calendar shows what the server has');
    server.failing.clear();
    const back = copies[0] ? await phone.engine.restoreCopy(copies[0].id, '/u/cal/') : {};
    await phone.engine.sync();
    eq([back, titleIn(server.items.get(href).data), server.items.size], [{ restored: 2, skipped: 0 }, 'Dentist with the long note', 2],
       'put back, a refused change goes onto the event it was made to');
}

// ---- moving an event to another calendar -------------------------------------------------------------------------------------------
{
    const start = async () => {
        const server = new FakeServer();
        server.more = [{ ...server.calendar, href: '/u/work/', name: 'Work' }, { ...server.calendar, href: '/u/club/', name: 'Club' }];
        const phone = device(server);
        await phone.engine.sync();
        const e = event('move', 'Moving');
        // Made by another app, so its name on the server is not its UID.
        server.items.set('/u/cal/other-name.ics', { etag: '"x"', data: e.text });
        server.touch('/u/cal/other-name.ics');
        await phone.engine.sync();
        return { server, phone, e, href: '/u/cal/other-name.ics' };
    };
    {
        const { server, phone, e, href } = await start();
        const target = await phone.engine.moveEvent(href, '/u/work/', e.text, e.uid);
        server.failing.set(target, 500);
        await phone.engine.sync();
        eq([server.items.has(href), server.requests.some(r => r.startsWith('DELETE'))], [true, false],
           'an event moved to another calendar is not deleted from the old one before the new one has it');
        server.failing.clear();
        await phone.engine.sync();
        eq([...server.items.keys()], ['/u/work/move.ics'], 'and is once it has');
    }
    {
        const { server, phone, e, href } = await start();
        const target = await phone.engine.moveEvent(href, '/u/work/', e.text, e.uid);
        server.failing.set(target, 403);
        await phone.engine.sync();
        eq([[...server.items.keys()], (await phone.store.listObjects()).map(o => o.href), (await phone.store.listOutbox()).length], [[href], [href], 0],
           'when the new calendar will not take it, it stays where it was, on the server and on the device');
    }
    {
        const { server, phone, e, href } = await start();
        const target = await phone.engine.moveEvent(href, '/u/work/', e.text, e.uid);
        await phone.engine.moveEvent(target, '/u/club/', e.text, e.uid);
        server.failing.set('/u/club/move.ics', 403);
        await phone.engine.sync();
        eq([...server.items.keys()], [href], 'also after a second move before the first was sent');
        const again = await start();
        const there = await again.phone.engine.moveEvent(again.href, '/u/work/', again.e.text, again.e.uid);
        eq(await again.phone.engine.moveEvent(there, '/u/cal/', again.e.text, again.e.uid), again.href, 'moved back before it was sent, it is the event it was');
        await again.phone.engine.sync();
        eq([...again.server.items.keys()], [again.href], 'and is there once');
    }
}

// ---- an editor that was open while another device changed the event ----------------------------------------------------------------
{
    const server = new FakeServer();
    const phone = device(server);
    const laptop = device(server);
    await phone.engine.sync();
    const e = event('talk', 'Talk');
    const href = await phone.engine.saveEvent({ calendar: '/u/cal/', data: e.text, uid: e.uid });
    const opened = await phone.store.getObject(href);
    await phone.engine.sync();
    clock += 60000;
    await phone.engine.saveEvent({ href, calendar: '/u/cal/', data: edit(e.text, 'Talk (mine)'), base: opened });
    await phone.engine.sync();
    eq((await notes(phone)).length, 0, 'an event that was only sent while it was open is not another version');
    await laptop.engine.sync();
    const onLaptop = await laptop.store.getObject(href);
    clock += 60000;
    await phone.engine.saveEvent({ href, calendar: '/u/cal/', data: edit(onLaptop.data, 'Talk in room 12') });
    await phone.engine.sync();
    await laptop.engine.sync(); // while the laptop's editor is open
    clock += 60000;
    await laptop.engine.saveEvent({ href, calendar: '/u/cal/', data: edit(onLaptop.data, 'Talk by Anna'), base: onLaptop });
    await laptop.engine.sync();
    const [note] = await notes(laptop);
    eq([titleIn(server.items.get(href).data), note && titleIn(note.lost)], ['Talk by Anna', 'Talk in room 12'],
       'a change saved from an editor that was open while another device changed the event is kept, and the other version is listed with its text');
}

// ---- two changes that meet: whichever wins, the other is listed with its text ----------------------------------------------------
{
    const server = new FakeServer();
    const phone = device(server);
    const laptop = device(server);
    await phone.engine.sync();
    const e = event('lunch', 'Lunch');
    const href = await phone.engine.saveEvent({ calendar: '/u/cal/', data: e.text, uid: e.uid });
    await phone.engine.sync();
    await laptop.engine.sync();
    clock += 60000;
    await phone.engine.saveEvent({ href, calendar: '/u/cal/', data: edit(e.text, 'Lunch at one') });
    clock += 60000;
    await laptop.engine.saveEvent({ href, calendar: '/u/cal/', data: edit(e.text, 'Lunch with Bob') });
    await phone.engine.sync();
    await laptop.engine.sync();
    const [overwrote] = await notes(laptop);
    eq([titleIn(server.items.get(href).data), overwrote && titleIn(overwrote.lost)], ['Lunch with Bob', 'Lunch at one'],
       "when the change made here is the later one, the other device's is listed with its text, not overwritten unseen");
    await phone.engine.sync();
    const base = (await phone.store.getObject(href)).data;
    clock += 60000;
    await laptop.engine.saveEvent({ href, calendar: '/u/cal/', data: edit(base, 'Lunch earlier') });
    clock += 60000;
    await phone.engine.saveEvent({ href, calendar: '/u/cal/', data: edit(base, 'Lunch later') });
    await phone.engine.sync();
    await laptop.engine.sync();
    const [lost] = await notes(laptop);
    eq([titleIn(server.items.get(href).data), lost && titleIn(lost.lost), lost && splitCalendarFile(lost.lost || '').objects.length], ['Lunch later', 'Lunch earlier', 1],
       'and when it is the earlier one, its own text is kept with the note, as a calendar that can be imported');

    // This device's own version, sent with the answer lost, is not another device's.
    const before = (await notes(phone)).length;
    clock += 60000;
    server.loseNextPutAnswer = true;
    const once = edit((await phone.store.getObject(href)).data, 'Lunch once');
    await phone.engine.saveEvent({ href, calendar: '/u/cal/', data: once });
    await phone.engine.sync();
    clock += 60000;
    await phone.engine.saveEvent({ href, calendar: '/u/cal/', data: edit(once, 'Lunch twice') });
    eq([(await phone.engine.sync()).error, titleIn(server.items.get(href).data), (await notes(phone)).length], [null, 'Lunch twice', before],
       'a version this device sent itself, whose answer was lost, is not listed as overwritten');
}

// ---- answers that break off ----------------------------------------------------------------------------------------------------------
{
    const whole = '<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>/u/cal/a.ics</D:href><D:propstat><D:prop><D:getetag>"1"</D:getetag></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response><D:sync-token>t2</D:sync-token></D:multistatus>';
    const answering = (make, options = {}) => new DavClient({ base: 'http://box/dav/', fetchFn: async (url, init) => make(init), ...options });
    const stream = (pieces, then) => new Response(new ReadableStream({
        async start(controller) {
            for (const piece of pieces) { controller.enqueue(new TextEncoder().encode(piece)); await new Promise(r => setTimeout(r, 30)); }
            then(controller);
        }
    }), { status: 207 });
    const outcome = async work => { try { return await work(); } catch (err) { return err instanceof DavError ? err.kind : `not a DavError: ${err}`; } };
    const cut = controller => controller.error(new TypeError('network error'));
    const list = dav => outcome(async () => (await dav.syncCollection('/u/cal/', 't1')).changed.map(c => c.href));

    eq(await list(answering(() => stream([whole], c => c.close()))), ['/u/cal/a.ics'], 'a whole answer is read');
    eq(await list(answering(() => stream([], cut))), 'offline', 'a connection that breaks before the answer is a lost connection, not an empty calendar');
    eq(await list(answering(() => stream([whole.slice(0, 200)], cut))), 'offline', 'also when it breaks halfway');
    eq(await list(answering(() => stream([whole.slice(0, whole.indexOf('</D:response>'))], c => c.close()))), 'server', 'an answer cut short by something in between is not taken as the whole list');
    eq(await list(answering(() => new Response('<html>Welcome to the hotel</html>', { status: 207 }))), 'server', 'nor is one that is something else');
    eq(await outcome(() => answering(() => stream([whole.slice(0, 80)], cut)).listCalendars('/u/')), 'offline', 'the list of calendars likewise');
    const pieces = [whole.slice(0, 50), whole.slice(50, 100), whole.slice(100, 150), whole.slice(150)];
    eq(await list(answering(() => stream(pieces, c => c.close()), { timeoutMs: 80 })), ['/u/cal/a.ics'], 'an answer that takes longer than the time limit but keeps coming is read');
    const stalled = init => new Response(new ReadableStream({ start(c) {
        c.enqueue(new TextEncoder().encode(whole.slice(0, 50)));
        init.signal.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')));
    } }), { status: 207 });
    const waiting = list(answering(stalled, { timeoutMs: 80 }));
    eq(await Promise.race([waiting, new Promise(r => setTimeout(() => r('still waiting'), 2000))]), 'offline', 'one that stops halfway is given up');
    const saved = answering(() => new Response(new ReadableStream({ start: cut }), { status: 201, headers: { ETag: '"9"' } }));
    eq(await outcome(() => saved.put('/u/cal/a.ics', 'x', { create: true })), { etag: '"9"' }, 'a change the server said it saved is saved, whatever becomes of the rest of that answer');

    // The whole engine: nothing goes from the device over a connection that broke off.
    const server = new FakeServer();
    const phone = device(server);
    await phone.engine.sync();
    for (const uid of ['a', 'b', 'c', 'd']) await phone.engine.saveEvent({ calendar: '/u/cal/', data: event(uid, uid).text, uid });
    await phone.engine.sync();
    phone.engine.dav = { ...server.client(), listCalendars: () => answering(() => stream([], cut)).listCalendars('/u/') };
    const broken = await phone.engine.sync();
    eq([broken.error && broken.error.kind, (await phone.store.listCalendars()).length, (await summaries(phone.store)).length], ['offline', 1, 4],
       'a list of calendars that breaks off leaves the calendars and events on the device');
}

finish();
