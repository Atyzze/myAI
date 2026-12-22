// Keeping this device's copy and the server in step.
//
// The server is the calendar. A change made here is applied to the local copy at once and queued
// in the outbox; a sync first sends the outbox (each change only on top of the version it was made
// to, by ETag), then asks each calendar what changed since the last sync and fetches just that.
// When a change meets a newer version on the server, the later of the two edits wins and the other
// is noted with its text, so nothing changes silently; an event edited here but deleted elsewhere is
// put back rather than lost. A change the server will not take is kept on this device as a copy, and
// one it fails on waits for the next sync without holding up the rest.

import { DavError } from './caldav.js';
import { parseCalendar, childComponents, getProp, readDateProp } from './icalendar.js';
import { wallNumber } from './wall.js';
import { newUid } from './event-model.js';

const MULTIGET_BATCH = 40;
const PROBLEMS_KEPT = 20;
const COPIES_KEPT = 5;
// After this many changes in a row that the server failed on, the rest wait for the next sync.
const FAILURES_IN_A_ROW = 3;

// Whether this many events going from a calendar of this size in one sync is more than the usual
// deletes made on another device: then this device keeps a copy before letting them go.
export function worthKeeping(removed, before) {
    if (!removed) return false;
    return removed >= Math.max(3, Math.min(10, Math.ceil(before * 0.25)));
}

export function resourceName(uid) {
    return /^[A-Za-z0-9_-]{1,120}$/.test(String(uid || '')) ? `${uid}.ics` : `${newUid()}.ics`;
}

// The latest LAST-MODIFIED (or DTSTAMP) in an object, as UTC milliseconds; 0 when it has none.
export function lastModifiedOf(data) {
    const vcalendar = parseCalendar(data || '');
    let latest = 0;
    for (const vevent of vcalendar ? childComponents(vcalendar, 'VEVENT') : []) {
        for (const name of ['LAST-MODIFIED', 'DTSTAMP']) {
            const parsed = readDateProp(getProp(vevent, name));
            if (parsed && parsed.values[0].utc) {
                latest = Math.max(latest, wallNumber(parsed.values[0]));
                break;
            }
        }
    }
    return latest;
}

// What tells one version of an event from another: how often and when it was last changed. Servers
// write an event's text their own way, so the text itself does not compare.
export function versionMark(data) {
    const at = lastModifiedOf(data);
    if (!at) return null;
    let sequence = 0;
    for (const vevent of childComponents(parseCalendar(data), 'VEVENT')) {
        sequence += parseInt((getProp(vevent, 'SEQUENCE') || {}).value, 10) || 0;
    }
    return `${sequence}/${at}`;
}

function uidOf(data) {
    const vcalendar = parseCalendar(data || '');
    const vevent = vcalendar && childComponents(vcalendar, 'VEVENT')[0];
    const prop = vevent && getProp(vevent, 'UID');
    return prop ? prop.value : null;
}

function summaryOf(data) {
    const vcalendar = parseCalendar(data || '');
    const vevent = vcalendar && childComponents(vcalendar, 'VEVENT')[0];
    const prop = vevent && getProp(vevent, 'SUMMARY');
    return prop ? prop.value.replace(/\\([,;\\])/g, '$1').replace(/\\n/gi, ' ') : '';
}

export function eventCapable(cal) {
    return !cal.components || cal.components.includes('VEVENT');
}

export class SyncEngine {
    constructor({ dav, store, now = () => Date.now(), onChange = () => {}, onStatus = () => {}, defaultCalendar = { name: 'Personal', color: '#4caf50' } }) {
        this.dav = dav;
        this.store = store;
        this.now = now;
        this.onChange = onChange;
        this.onStatus = onStatus;
        this.defaultCalendar = defaultCalendar;
        this.running = null;
        this.failures = new Map(); // outbox id -> how often the server failed on it
        this.status = { state: 'idle', message: '', lastSyncAt: null, pending: 0 };
    }

    async setStatus(state, message = '') {
        const pending = (await this.store.listOutbox()).length;
        const lastSyncAt = await this.store.getMeta('lastSyncAt');
        this.status = { state, message, pending, lastSyncAt };
        this.onStatus(this.status);
    }

    // One sync at a time in this tab; a second call joins the one that is running.
    sync(options = {}) {
        if (!this.running) {
            this.running = this.runSync(options).finally(() => { this.running = null; });
        }
        return this.running;
    }

    async runSync({ full = false } = {}) {
        const changes = { calendars: false, objects: new Set() };
        const result = { pushed: 0, fetched: 0, removed: 0, error: null };
        try {
            await this.setStatus('syncing');
            const push = await this.pushOutbox(changes);
            result.pushed = push.pushed;
            const calendars = await this.refreshCalendars(changes);
            let failure = null;
            for (const cal of calendars) {
                if (!eventCapable(cal)) continue;
                try {
                    const pulled = await this.pullCalendar(cal, changes, full);
                    result.fetched += pulled.fetched;
                    result.removed += pulled.removed;
                } catch (err) {
                    // One calendar the server fails on does not keep the others from being read.
                    if (!(err instanceof DavError) || err.kind !== 'server') throw err;
                    failure = failure || err;
                }
            }
            if (failure) throw failure;
            await this.noteWaiting(push.failed);
            await this.store.setMeta('lastSyncAt', this.now());
            const pending = (await this.store.listOutbox()).length;
            await this.setStatus(pending ? 'pending' : 'ok', !pending ? ''
                : push.failed.length ? `Not saved yet: ${push.failed[0].error.message} It is tried again with every sync.`
                    : `${pending} change(s) not yet saved on the server`);
        } catch (err) {
            if (!(err instanceof DavError)) throw err;
            result.error = err;
            const state = err.kind === 'offline' ? 'offline' : err.kind === 'auth' ? 'auth' : 'error';
            await this.setStatus(state, err.message);
        } finally {
            if (changes.calendars || changes.objects.size) this.onChange(changes);
        }
        return result;
    }

    async account() {
        let account = await this.store.getMeta('account');
        if (!account || !account.home) {
            const found = await this.dav.discover();
            account = { ...(account || {}), ...found };
            await this.store.setMeta('account', account);
        }
        return account;
    }

    async refreshCalendars(changes) {
        const account = await this.account();
        let list;
        try {
            list = await this.dav.listCalendars(account.home);
        } catch (err) {
            if (!(err instanceof DavError) || err.kind !== 'gone') throw err;
            await this.store.setMeta('account', { ...account, home: null });
            list = await this.dav.listCalendars((await this.account()).home);
        }
        if (!list.some(eventCapable) && this.defaultCalendar) {
            const href = `${account.home.replace(/\/?$/, '/')}${newUid()}/`;
            await this.dav.mkcalendar(href, this.defaultCalendar);
            list = await this.dav.listCalendars(account.home);
        }
        const local = await this.store.listCalendars();
        const onServer = new Set(list.map(c => c.href));
        for (const cal of local) {
            if (!onServer.has(cal.href)) {
                // A calendar gone from the server: removed on another device, or lost there. Its
                // events are kept on this device, to put back if it was not meant.
                const objects = await this.store.listObjects(cal.href);
                if (objects.length) await this.keepCopy({ reason: 'calendar', calendar: cal, objects });
                for (const obj of objects) changes.objects.add(obj.href);
                // What was still to be sent there has nowhere to go; it is in the copy.
                for (const op of await this.store.listOutbox()) {
                    if (op.calendar !== cal.href) continue;
                    await this.store.dropOp(op.id);
                    await this.keepOriginalOf(op.href);
                }
                await this.store.deleteCalendar(cal.href);
                changes.calendars = true;
            }
        }
        const merged = [];
        const known = await this.store.listCalendars();
        for (const cal of list) {
            const before = known.find(c => c.href === cal.href);
            const record = { ...cal, syncedToken: before ? before.syncedToken : null, syncedCtag: before ? before.syncedCtag : null };
            if (!before || before.name !== cal.name || before.color !== cal.color || before.readOnly !== cal.readOnly) changes.calendars = true;
            await this.store.putCalendar(record);
            merged.push(record);
        }
        return merged;
    }

    async pullCalendar(cal, changes, full) {
        const counts = { fetched: 0, removed: 0 };
        const unchanged = !full && cal.syncedToken && cal.syncToken && cal.syncedToken === cal.syncToken
            || !full && !cal.syncToken && cal.ctag && cal.syncedCtag === cal.ctag;
        if (unchanged) return counts;
        const localObjects = new Map((await this.store.listObjects(cal.href)).map(o => [o.href, o]));
        const pending = new Set((await this.store.listOutbox()).map(op => op.href));
        let token = null;
        let changed = null;
        let removed = [];
        if (!full && cal.syncedToken) {
            try {
                ({ token, changed, removed } = await this.dav.syncCollection(cal.href, cal.syncedToken));
            } catch (err) {
                if (!(err instanceof DavError) || !['invalid-token', 'unsupported', 'refused'].includes(err.kind)) throw err;
                changed = null;
            }
        }
        if (!changed) {
            let listing;
            try {
                const all = await this.dav.syncCollection(cal.href, '');
                token = all.token;
                listing = all.changed;
            } catch (err) {
                if (!(err instanceof DavError) || !['unsupported', 'refused', 'invalid-token'].includes(err.kind)) throw err;
                listing = await this.dav.listEtags(cal.href);
                token = null;
            }
            const present = new Set(listing.map(x => x.href));
            changed = listing;
            removed = [...localObjects.keys()].filter(href => !present.has(href));
        }
        const going = removed.filter(href => !pending.has(href) && localObjects.has(href));
        if (worthKeeping(going.length, localObjects.size)) {
            await this.keepCopy({ reason: 'events', calendar: cal, objects: going.map(href => localObjects.get(href)) });
        }
        const toFetch = changed
            .filter(x => !pending.has(x.href))
            .filter(x => !localObjects.has(x.href) || localObjects.get(x.href).etag !== x.etag)
            .map(x => x.href);
        for (let i = 0; i < toFetch.length; i += MULTIGET_BATCH) {
            const batch = toFetch.slice(i, i + MULTIGET_BATCH);
            const fetched = await this.dav.multiget(cal.href, batch);
            for (const item of fetched) {
                if (item.data) {
                    await this.store.putObject({ href: item.href, calendar: cal.href, etag: item.etag, data: item.data, pending: false });
                    counts.fetched++;
                } else if (localObjects.has(item.href) && !pending.has(item.href)) {
                    await this.store.deleteObject(item.href);
                    counts.removed++;
                }
                changes.objects.add(item.href);
            }
        }
        for (const href of removed) {
            if (pending.has(href) || !localObjects.has(href)) continue;
            await this.store.deleteObject(href);
            changes.objects.add(href);
            counts.removed++;
        }
        await this.store.putCalendar({ ...cal, syncedToken: token || cal.syncToken || null, syncedCtag: cal.ctag || null });
        return counts;
    }

    // Sends each change. One that the server fails on (a 500 on that event) stays in the outbox and
    // the others go ahead; those that failed before go last, so they cannot starve the rest.
    async pushOutbox(changes) {
        const turn = op => (op.after ? 2 : this.failures.has(op.id) ? 1 : 0);
        const queue = (await this.store.listOutbox()).sort((a, b) => turn(a) - turn(b) || a.id - b.id);
        const failed = [];
        let pushed = 0;
        let inARow = 0;
        for (const queued of queue) {
            let op = queued;
            if (op.after) {
                // The second half of a move: the event leaves its old calendar once the new one has
                // it, and stays when that would not take it (then this change is gone by now).
                const outbox = await this.store.listOutbox();
                op = outbox.find(o => o.id === queued.id);
                if (!op || outbox.some(o => o.href === op.after && o.type === 'put')) continue;
            }
            try {
                await this.pushOne(op, changes, 0);
                this.failures.delete(op.id);
                pushed++;
                inARow = 0;
            } catch (err) {
                if (!(err instanceof DavError) || err.kind !== 'server') throw err;
                this.failures.set(op.id, (this.failures.get(op.id) || 0) + 1);
                failed.push({ op, error: err });
                if (++inARow >= FAILURES_IN_A_ROW) break;
            }
        }
        return { pushed, failed };
    }

    async pushOne(op, changes, attempt) {
        if (attempt > 2) throw new DavError('The server kept refusing a change; it is tried again at the next sync.', { kind: 'server' });
        await this.store.markSending(op.id, op.type === 'put' ? versionMark(op.data) : null);
        try {
            if (op.type === 'put') {
                const { etag } = await this.dav.put(op.href, op.data, op.baseEtag ? { etag: op.baseEtag } : { create: true });
                const finalEtag = etag || ((await this.dav.get(op.href)) || {}).etag || null;
                const finished = await this.store.completeOp(op.id, op.rev, finalEtag);
                const local = await this.store.getObject(op.href);
                if (finished) await this.store.putObject({ href: op.href, calendar: op.calendar, etag: finalEtag, data: op.data, pending: false });
                else if (local) await this.store.putObject({ ...local, etag: finalEtag });
                changes.objects.add(op.href);
                return;
            }
            await this.dav.remove(op.href, { etag: op.baseEtag });
            await this.store.completeOp(op.id, op.rev, null);
        } catch (err) {
            if (!(err instanceof DavError)) throw err;
            if (err.kind === 'gone') {
                if (op.type === 'delete') { await this.store.completeOp(op.id, op.rev, null); return; }
                // Edited here, deleted elsewhere: keeping the edit is the safe choice.
                await this.setBase(op, null);
                return this.pushOne({ ...op, baseEtag: null }, changes, attempt + 1);
            }
            if (err.kind === 'conflict') return this.resolveConflict(op, changes, attempt);
            if (['offline', 'auth', 'server', 'cancelled'].includes(err.kind)) throw err;
            // The server will not take this change at all (a read-only calendar, a calendar that is
            // gone, data it refuses): it leaves the outbox and is noted, what it said is kept on
            // this device, and the server's version is fetched again.
            const latest = (await this.store.listOutbox()).find(o => o.id === op.id) || op;
            const cal = (await this.store.listCalendars()).find(c => c.href === op.calendar);
            if (latest.type === 'put' && latest.data) {
                await this.keepCopy({ reason: 'refused', calendar: cal || { href: op.calendar, name: '' }, objects: [latest] });
            }
            await this.store.dropOp(op.id);
            await this.noteProblem(latest, `Not saved: ${err.message}`);
            await this.store.deleteObject(op.href);
            await this.fetchAgain(op.calendar);
            await this.keepOriginalOf(op.href);
            changes.objects.add(op.href);
        }
    }

    // The next pull lists this calendar in full, so what is missing here comes back.
    async fetchAgain(calendarHref) {
        const cal = (await this.store.listCalendars()).find(c => c.href === calendarHref);
        if (cal) await this.store.putCalendar({ ...cal, syncedToken: null, syncedCtag: null });
    }

    // An event moved here will not arrive after all: it stays in the calendar it came from.
    async keepOriginalOf(href) {
        for (const op of await this.store.listOutbox()) {
            if (op.after !== href) continue;
            await this.store.dropOp(op.id);
            await this.fetchAgain(op.calendar);
        }
    }

    async setBase(op, etag) {
        const current = (await this.store.listOutbox()).find(o => o.id === op.id);
        if (current) await this.store.updateOp({ ...current, baseEtag: etag });
    }

    async resolveConflict(op, changes, attempt) {
        const server = await this.dav.get(op.href);
        if (!server) {
            if (op.type === 'delete') { await this.store.completeOp(op.id, op.rev, null); return; }
            await this.setBase(op, null);
            return this.pushOne({ ...op, baseEtag: null }, changes, attempt + 1);
        }
        if (op.type === 'put' && !op.baseEtag && server.data === op.data) {
            // A create whose answer was lost: it did arrive.
            await this.store.completeOp(op.id, op.rev, server.etag);
            await this.store.putObject({ href: op.href, calendar: op.calendar, etag: server.etag, data: server.data, pending: false });
            changes.objects.add(op.href);
            return;
        }
        const theirs = lastModifiedOf(server.data);
        if (theirs > (op.editedAt || 0)) {
            const latest = (await this.store.listOutbox()).find(o => o.id === op.id) || op;
            await this.store.dropOp(op.id);
            await this.store.putObject({ href: op.href, calendar: op.calendar, etag: server.etag, data: server.data, pending: false });
            if (op.type === 'delete') await this.noteProblem(op, 'Changed on another device after it was deleted here, so it was kept.');
            else await this.noteProblem(op, 'Changed on another device after it was changed here; the later version was kept.', { lost: latest.data });
            changes.objects.add(op.href);
            return;
        }
        // The change made here is the later one, so the other device's goes. That is noted here, as
        // the other device cannot know; unless the server's version is this device's own, sent
        // before with the answer lost.
        if (!op.sentMark || op.sentMark !== versionMark(server.data)) {
            await this.noteProblem(op, op.type === 'delete'
                ? 'Changed on another device before it was deleted here; it was deleted.'
                : 'Changed on another device before it was changed here; the version from this device, the later one, was kept.', { lost: server.data });
        }
        await this.setBase(op, server.etag);
        return this.pushOne({ ...op, baseEtag: server.etag }, changes, attempt + 1);
    }

    // ---- copies kept when much goes at once, or a change was refused ------------------------------------

    async keepCopy({ reason, calendar, objects }) {
        let copies = (await this.store.getMeta('keptCopies')) || [];
        let items = objects.map(o => o.data).filter(Boolean);
        // Changes refused one by one gather in one copy per calendar, or they would push the other
        // copies out; when the calendar itself turns out to be gone, they are part of what it held.
        if (reason === 'refused' || reason === 'calendar') {
            const same = copies.filter(c => c.reason === 'refused' && c.calendar.href === calendar.href);
            items = [...same.flatMap(c => c.items), ...items];
            copies = copies.filter(c => !same.includes(c));
        }
        copies.unshift({
            id: `${this.now()}-${Math.random().toString(36).slice(2, 8)}`,
            at: this.now(),
            reason,
            calendar: { href: calendar.href, name: calendar.name, color: calendar.color || null },
            items
        });
        await this.store.setMeta('keptCopies', copies.slice(0, COPIES_KEPT));
    }

    async keptCopies() {
        return (await this.store.getMeta('keptCopies')) || [];
    }

    async discardCopy(id) {
        await this.store.setMeta('keptCopies', (await this.keptCopies()).filter(c => c.id !== id));
    }

    // Puts a kept copy's events back on the server, into `calendarHref`: those whose UID that
    // calendar does not have (again) by now. A change that was refused goes on top of what is there:
    // it is newer. They are sent with the next sync, like any change.
    async restoreCopy(id, calendarHref) {
        const copy = (await this.keptCopies()).find(c => c.id === id);
        if (!copy) throw new Error('That copy is no longer kept.');
        const present = new Map();
        for (const obj of await this.store.listObjects(calendarHref)) {
            const uid = uidOf(obj.data);
            if (uid) present.set(uid, obj.href);
        }
        let restored = 0;
        let skipped = 0;
        for (const data of copy.items) {
            const uid = uidOf(data);
            if (!uid || (present.has(uid) && copy.reason !== 'refused')) { skipped++; continue; }
            present.set(uid, await this.saveEvent({ href: present.get(uid) || null, calendar: calendarHref, data, uid }));
            restored++;
        }
        await this.discardCopy(id);
        return { restored, skipped };
    }

    // `lost`: the text of a version that was overwritten, kept with the note.
    async noteProblem(op, message, { lost = null, waiting = false } = {}) {
        const problems = (await this.store.getMeta('problems')) || [];
        problems.unshift({
            at: this.now(), href: op.href,
            summary: summaryOf(op.data) || summaryOf((await this.store.getObject(op.href) || {}).data) || summaryOf(lost),
            message, ...(lost ? { lost } : {}), ...(waiting ? { waiting } : {})
        });
        await this.store.setMeta('problems', problems.slice(0, PROBLEMS_KEPT));
    }

    // Lists the changes the server failed on, once each, for as long as they wait.
    async noteWaiting(failed) {
        const queued = new Set((await this.store.listOutbox()).map(op => op.href));
        const problems = (await this.store.getMeta('problems')) || [];
        const current = problems.filter(p => !p.waiting || queued.has(p.href));
        if (current.length !== problems.length) await this.store.setMeta('problems', current);
        for (const { op, error } of failed) {
            if (current.some(p => p.waiting && p.href === op.href)) continue;
            await this.noteProblem(op, `Not saved yet: ${error.message} It is tried again with every sync.`, { waiting: true });
        }
    }

    // ---- changes made on this device ----------------------------------------------------------------

    // `base` is the event as it was when it was opened to be changed. If this device's copy has
    // moved on since (a sync brought another device's change, or another window saved one), the
    // change made here is still the later one and is kept, and the version it replaces is noted.
    async noteReplaced(existing, base, message) {
        if (!base || !existing || existing.data === base.data) return;
        const mark = versionMark(existing.data);
        if (mark && mark === versionMark(base.data)) return; // the same version, as the server wrote it
        await this.noteProblem(existing, message, { lost: existing.data });
    }

    async saveEvent({ href = null, calendar, data, uid, base = null }) {
        const target = href || `${calendar.replace(/\/?$/, '/')}${resourceName(uid)}`;
        const existing = await this.store.getObject(target);
        await this.noteReplaced(existing, base, 'Changed elsewhere while it was open here; the version saved here, the later one, was kept.');
        const editedAt = this.now();
        await this.store.putObject({ href: target, calendar, etag: existing ? existing.etag : null, data, pending: true });
        await this.store.queueOp({ type: 'put', href: target, calendar, data, baseEtag: existing ? existing.etag : null, editedAt });
        this.onChange({ calendars: false, objects: new Set([target]) });
        return target;
    }

    async deleteEvent(href, { base = null, after = null } = {}) {
        const existing = await this.store.getObject(href);
        await this.noteReplaced(existing, base, 'Changed elsewhere just before it was deleted here; it was deleted.');
        await this.store.deleteObject(href);
        await this.store.queueOp({ type: 'delete', href, calendar: existing ? existing.calendar : null, data: existing ? existing.data : null,
                                   baseEtag: existing ? existing.etag : null, after, editedAt: this.now() });
        this.onChange({ calendars: false, objects: new Set([href]) });
    }

    // Moving an event to another calendar is a new copy there and a delete here, in that order: the
    // delete waits until the server has the copy, and is called off when the server will not take it.
    async moveEvent(href, toCalendar, data, uid, { base = null } = {}) {
        await this.noteReplaced(await this.store.getObject(href), base, 'Changed elsewhere while it was open here; the version saved here, the later one, was kept.');
        // Moved back before the first move was sent: the original is still there, under its own name.
        const original = (await this.store.listOutbox()).find(op => uid && op.type === 'delete' && op.calendar === toCalendar && uidOf(op.data) === uid);
        const target = await this.saveEvent({ href: original ? original.href : null, calendar: toCalendar, data, uid });
        if (target === href) return target;
        await this.deleteEvent(href, { after: target });
        // Moved on again: what waited for the copy that is going now waits for the new one.
        for (const op of await this.store.listOutbox()) {
            if (op.after === href) await this.store.updateOp({ ...op, after: target });
        }
        return target;
    }

    async createCalendar({ name, color }) {
        const account = await this.account();
        const href = `${account.home.replace(/\/?$/, '/')}${newUid()}/`;
        await this.dav.mkcalendar(href, { name, color });
        return href;
    }

    async changeCalendar(href, { name = null, color = null }) {
        await this.dav.proppatch(href, { name, color });
    }

    // Removes a calendar with its events, on the server and here. Changes still queued for its
    // events have nowhere to go any more, and are dropped with it.
    async deleteCalendar(href) {
        await this.dav.removeCollection(href);
        const hrefs = (await this.store.listObjects(href)).map(o => o.href);
        for (const op of await this.store.listOutbox()) if (op.calendar === href) await this.store.dropOp(op.id);
        await this.store.deleteCalendar(href);
        this.onChange({ calendars: true, objects: new Set(hrefs) });
    }
}
