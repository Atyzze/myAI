#!/usr/bin/env python3
"""myai-backup: a plain loop that copies input and output somewhere else.

No AI, no interpretation: rsync makes a dated snapshot of input/ and output/
(and the app's manifest and pipeline definitions) on the backup target,
hard-linking unchanged files to the previous snapshot so every snapshot is
complete but only changes cost space. Old snapshots are pruned by age; the
newest one, and the newest complete one, are always kept.

A file that cannot be read does not cost the rest its backup: the snapshot is
kept with everything else in it, holds a list of what is missing
(INCOMPLETE.txt), and the run is reported as failed, because something is not
backed up.

The target must hold a file named .myai-backup-target. A backup disk that is
not mounted leaves an empty mount point behind, and copying into it would fill
the system disk while reporting success; the marker makes that a failure.

Every run is an event in output/backup/events.jsonl ("done" or "failed"), and
once a week a "report" event sums up the week, so the feeds and the email
notifier tell someone when backups stop working.
"""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import shutil
import stat
import subprocess
import sys
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

MARKER = ".myai-backup-target"
MISSING_LIST = "INCOMPLETE.txt"
STAMP = "%Y-%m-%dT%H%M%SZ"
WEEK = timedelta(days=7)


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def iso(t: datetime) -> str:
    return t.isoformat(timespec="seconds").replace("+00:00", "Z")


class Incomplete(RuntimeError):
    """A snapshot was made and kept, but not everything is in it."""


def remove_tree(path: Path) -> None:
    """Remove a folder with all in it, read-only folders included: a snapshot keeps the permissions
    of what it copied, and nothing can be removed from a folder that cannot be written to. Only
    folders are changed for it; files may be hard links into other snapshots."""
    if not os.path.lexists(path):
        return
    for folder, names, _ in os.walk(path):
        os.chmod(folder, stat.S_IRWXU)
        for name in names:                       # before os.walk goes into them
            inner = os.path.join(folder, name)
            if not os.path.islink(inner):
                os.chmod(inner, stat.S_IRWXU)
    shutil.rmtree(path)


class Backup:
    def __init__(self, root: Path, target: Path, keep_days: int, rsync: str = "rsync",
                 clock=utcnow):
        self.root = root
        self.target = target
        self.keep_days = keep_days
        self.rsync = rsync
        self.clock = clock
        self.own = root / "output" / "backup"
        self.own.mkdir(parents=True, exist_ok=True)
        self.state_path = self.own / "state.json"

    # -- bookkeeping -------------------------------------------------------
    def state(self) -> dict:
        try:
            return json.loads(self.state_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {"runs": []}

    def save(self, state: dict) -> None:
        tmp = self.state_path.with_name(".state.json.partial")
        tmp.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, self.state_path)

    def event(self, kind: str, message: str, outputs: list[str] | None = None) -> None:
        event = {"id": str(uuid.uuid4()), "time": iso(self.clock()), "pipeline": "backup",
                 "kind": kind, "input": "", "outputs": outputs or [], "message": message}
        with open(self.own / "events.jsonl", "a", encoding="utf-8") as handle:
            handle.write(json.dumps(event) + "\n")
        print(f"{kind}: {message}", flush=True)

    # -- the copy ----------------------------------------------------------
    def snapshots(self, host_dir: Path) -> list[Path]:
        found = []
        for p in host_dir.iterdir() if host_dir.is_dir() else []:
            try:
                datetime.strptime(p.name, STAMP)
            except ValueError:
                continue
            if p.is_dir():
                found.append(p)
        return sorted(found)

    def copy(self) -> str:
        if not (self.target / MARKER).is_file():
            raise RuntimeError(f"{self.target} is not a prepared backup target (no {MARKER}); "
                               "is the backup disk mounted?")
        host_dir = self.target / os.uname().nodename
        host_dir.mkdir(exist_ok=True)
        for left in host_dir.glob(".*.partial"):   # by a run that was cut off
            remove_tree(left)
        previous = self.snapshots(host_dir)
        name = self.clock().strftime(STAMP)
        partial = host_dir / f".{name}.partial"
        partial.mkdir()
        sources = [str(self.root / "input"), str(self.root / "output")]
        app = self.root / "app"
        cmd = [self.rsync, "-a", "--stats", "--exclude", ".lock", "--exclude", "*.partial"]
        if previous:
            cmd.append(f"--link-dest={previous[-1]}")
        result = subprocess.run(cmd + sources + [str(partial) + "/"], capture_output=True, text=True, errors="replace")
        # 24: files vanished during the copy. 23: some could not be copied, all others were.
        if result.returncode not in (0, 23, 24):
            remove_tree(partial)
            raise RuntimeError(f"rsync failed ({result.returncode}): {result.stderr.strip()[-400:]}")
        missing = []
        if result.returncode == 23:
            missing = [line for line in result.stderr.splitlines() if line.strip() and not line.startswith("rsync error:")]
            (partial / MISSING_LIST).write_text(
                "Not everything is in this snapshot. rsync said:\n\n" + "\n".join(missing) + "\n", encoding="utf-8")
        meta = partial / "app"
        meta.mkdir()
        for item in ("manifest.json", "pipelines"):
            src = app / item
            if src.is_dir():
                shutil.copytree(src, meta / item, symlinks=False)
            elif src.is_file():
                shutil.copy2(src, meta / item)
        partial.rename(host_dir / name)
        moved = ""
        for line in result.stdout.splitlines():
            if line.startswith("Total transferred file size"):
                moved = line.split(":", 1)[1].strip()
        stuck = self.prune(host_dir)
        if stuck:
            self.event("failed", f"old snapshots could not be removed, so the disk will fill up: {stuck}")
        if result.returncode == 23:
            raise Incomplete(f"snapshot {name} was made, but {len(missing) or 'some'} file{'' if len(missing) == 1 else 's'} could not be "
                             f"copied into it (listed in its {MISSING_LIST}); first: {missing[0][:300] if missing else 'not said'}")
        return f"snapshot {name}" + (f", {moved} copied" if moved else "")

    def prune(self, host_dir: Path) -> str:
        """Remove the snapshots that are too old; what went wrong with it, if anything."""
        snaps = self.snapshots(host_dir)
        complete = [s for s in snaps if not (s / MISSING_LIST).is_file()]
        keep = {*snaps[-1:], *complete[-1:]}
        cutoff = self.clock() - timedelta(days=self.keep_days)
        stuck = []
        for snap in snaps:
            taken = datetime.strptime(snap.name, STAMP).replace(tzinfo=timezone.utc)
            if snap in keep or taken >= cutoff:
                continue
            try:
                remove_tree(snap)
            except OSError as exc:
                stuck.append(f"{snap.name} ({exc})")
        return ", ".join(stuck)[:500]

    # -- one run -------------------------------------------------------------
    def run(self) -> int:
        state = self.state()
        started = time.monotonic()
        lock = open(self.own / ".lock", "w")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            lock.close()
            print("another backup is running; leaving it to that one", flush=True)
            return 0
        try:
            message = self.copy()
            ok = True
            self.event("done", f"{message} in {time.monotonic() - started:.0f} s")
        except Exception as exc:  # noqa: BLE001 - every failure is reported, never raised
            ok = False
            message = (str(exc) if isinstance(exc, Incomplete) else f"{type(exc).__name__}: {exc}")[:700]
            self.event("failed", message)
        finally:
            lock.close()
        now = self.clock()
        state["runs"] = [r for r in state.get("runs", [])
                         if datetime.fromisoformat(r["time"].replace("Z", "+00:00")) > now - 5 * WEEK]
        state["runs"].append({"time": iso(now), "ok": ok, "message": message})
        last_report = state.get("last_report")
        if not last_report or datetime.fromisoformat(last_report.replace("Z", "+00:00")) <= now - WEEK:
            week = [r for r in state["runs"] if datetime.fromisoformat(r["time"].replace("Z", "+00:00")) > now - WEEK]
            good = sum(r["ok"] for r in week)
            last_good = max((r["time"] for r in state["runs"] if r["ok"]), default="never")
            self.event("report", f"last 7 days: {good} of {len(week)} backups succeeded; "
                                 f"last successful backup: {last_good}")
            state["last_report"] = iso(now)
        self.save(state)
        return 0 if ok else 1


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--root", type=Path, default=Path("/srv/myai"))
    ap.add_argument("--target", type=Path, required=True)
    ap.add_argument("--keep-days", type=int, default=30)
    ap.add_argument("--rsync", default="rsync")
    args = ap.parse_args(argv)
    return Backup(args.root, args.target, args.keep_days, args.rsync).run()


if __name__ == "__main__":
    sys.exit(main())
