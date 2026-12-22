# myAI Calendar Build 2

Corrections only, all about events that went or changed without anyone asking for it: when a
repeating event is changed, when a sync breaks off or fails halfway, and when two devices, or a
device and the box, do not agree.

## Repeating events

- **"This and the following events" from an occurrence that was changed on its own** deleted the rest of the series. The editor opened such an occurrence as an event that does not repeat, and the rest of the series was saved that way. It now opens with the repeat of its series, and the rest takes what the form says: its title, time and day, on that occurrence too. The same when it is the first of the series.
- **Moving such an occurrence's series to another calendar** gave the whole series that one occurrence's time and took its repeat away. The series now goes as it is, with the change on that occurrence.
- **Renaming a series could change when it repeats.** The rule was written again from the editor's choices whenever its text differed from what the editor would have written: "every 4th Friday" became "the last Friday" when the first one was both, and a rule with `WKST=SU` (Google, Outlook) lost its removed and changed occurrences. Events on dates picked one by one (`RDATE`) lost all but the first. A rule nobody touched is now written back exactly as it was, with everything that hangs on it; a new start time is worked into it.
- Moving a weekly event to another weekday no longer counts as choosing another repeat, so "Only this event" is offered for it.

## Sync

- **A connection that broke off while the box was answering was read as an empty answer**, so the device let go of events, or of a whole calendar, and showed "synced". An answer now counts once all of it is here, and a list without its end is a failed request. The 30 s limit is how long nothing may arrive, so a large calendar over a slow connection still comes in.
- **One event the box answers with an error held up everything**: nothing after it was sent and nothing new fetched. It now waits in the outbox, listed under Recent sync problems, while the sync goes on.
- **An event not yet sent was lost when its calendar was removed on another device**, and so was any change the box refused. What was written is now kept on the device, to put back or download, and the app says so. An event moved to another calendar is deleted from the old one only when the new one has it.
- **An editor left open while the event changed on another device** overwrote that change without a word. The form is now written onto the event as it is by then, and the version it replaces is listed.
- **When the change made here was the later one, the other device's was overwritten without a note**, though `docs/ARCHITECTURE.md` said otherwise. Whichever of two changes wins, the other is now listed under Recent sync problems, with its text to download.

## On the box

Pipelines could read everyone's calendars: they and the backup shared the group that `input/calendar/` lets in. The backup now has a group of its own (`myai-backup-reader`), and the rule is put on what is there already too (`nix/calendar.nix`, `nix/folders.nix`).

## Tests

`series-edit` 51 assertions (was 30), `sync-fake` 64 (was 27), `browser-calendar` 58 (was 45): the browser journey now changes a changed occurrence with "this and following", moves a weekly event once, saves an editor that was open during another device's change and downloads the other version, and gets back an event written for a calendar that was removed meanwhile. Nine new mutation guards.

9 suites passed (strict gate) in 1 min 20 s; slowest mutation (37 s)
