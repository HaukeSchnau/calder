"""Retention of one pool's job state on a Calder agent (agent.nix), run daily as the pool's user.

It moves into a trash directory the slots no job of the pool opened for --days, by the modification
time the worker sets whenever a job opens one, the projects left without a slot, and the pipelines
extracted per revision (.revs) more than --days ago. It also moves the dev-shell roots jobs that died left behind (.shells)
and, every --home-days, everything in the pool's home, which holds only caches. Then it deletes the
trash and the files of the pool's pnpm store that nothing links any more, which slots held.

Every job of the pool holds a shared lock on --workspaces for as long as it runs. Retention moves
and prunes only while it holds that lock alone, at an instant no job of the pool runs, so no job
loses its slot or a store file halfway through an install; a job that starts meanwhile waits for
it. It waits for that instant at most --wait seconds and otherwise leaves the pool for its next run,
as it does while any other process of the pool's user runs, such as a job that started before its
unit took the lock.
"""

import argparse
from contextlib import contextmanager
import fcntl
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import tempfile
import time

SLOT = re.compile(r"slot-(0|[1-9][0-9]*)")
DAY = 86400


class Busy(Exception):
    pass


def directories(path):
    try:
        with os.scandir(path) as entries:
            return [Path(e.path) for e in entries if e.is_dir(follow_symlinks=False)]
    except FileNotFoundError:
        return []


def entries(path):
    try:
        with os.scandir(path) as listed:
            return [Path(e.path) for e in listed]
    except FileNotFoundError:
        return []


def age(path, now):
    return (now - path.lstat().st_mtime) / DAY


def unlocked():
    """Processes of the pool's user besides this one and the jobs waiting for the lock (flock, under its unit's tini)."""
    found = []
    for pid in os.listdir("/proc"):
        if not pid.isdigit() or int(pid) == os.getpid():
            continue
        try:
            if os.stat(f"/proc/{pid}").st_uid != os.getuid():
                continue
            name = Path(f"/proc/{pid}/comm").read_text().strip()
        except OSError:
            continue
        if name not in ("flock", "tini"):
            found.append(int(pid))
    return found


@contextmanager
def alone(workspaces, wait):
    """Holds the pool's lock exclusively once no job of the pool runs. Yields why it couldn't, or None."""
    fd = os.open(workspaces, os.O_RDONLY | os.O_DIRECTORY)

    def give_up(*_):
        raise Busy()

    previous = signal.signal(signal.SIGALRM, give_up)
    try:
        signal.setitimer(signal.ITIMER_REAL, wait)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            busy = None
        except Busy:
            busy = f"jobs ran for all of {wait / 3600:g} hours"
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
        if busy is None and unlocked():
            busy = "a process of the pool runs without the lock"
        yield busy
    finally:
        signal.signal(signal.SIGALRM, previous)
        os.close(fd)


def unused(workspaces, pool, cutoff, now):
    """What no job of the pool needs any more, while none runs, and why."""
    found = []
    # The controller hands an agent's jobs `<pool>/<project>/slot-<i>` within the pool's workspaces.
    for project in directories(workspaces / pool):
        slots = [p for p in directories(project) if SLOT.fullmatch(p.name)]
        stale = [p for p in slots if p.lstat().st_mtime < cutoff]
        if len(stale) == len(slots):
            newest = min((age(p, now) for p in slots), default=None)
            found.append((project, "no slot" if newest is None else f"no slot opened for {newest:.1f} days"))
            continue
        found += [(p, f"opened {age(p, now):.1f} days ago") for p in stale]
        # A job removes its shell's root when it ends; one whose worker died left it.
        found += [(p, "left by a job that died") for p in entries(project / ".shells")]
    for project in directories(workspaces / ".revs"):
        revisions = entries(project)
        stale = [p for p in revisions if p.lstat().st_mtime < cutoff]
        if len(stale) == len(revisions):
            newest = min((age(p, now) for p in revisions), default=None)
            found.append((project, "no revision" if newest is None else f"no revision extracted for {newest:.1f} days"))
        else:
            found += [(p, f"extracted {age(p, now):.1f} days ago") for p in stale]
    return found


def move(paths, trash):
    if not paths:
        return
    trash.mkdir(mode=0o700, exist_ok=True)
    batch = Path(tempfile.mkdtemp(dir=trash))
    for i, path in enumerate(paths):
        os.rename(path, batch / str(i))


def delete(trash):
    if not trash.exists():
        return
    # Tools leave read-only directories, such as Go's module cache, whose entries the owner can't
    # unlink until they are writable again. Files keep their modes, which their other links share.
    pending = [trash]
    while pending:
        directory = pending.pop()
        os.chmod(directory, 0o700)
        with os.scandir(directory) as listed:
            pending += [e.path for e in listed if e.is_dir(follow_symlinks=False)]
    subprocess.run(["rm", "-rf", "--one-file-system", "--", str(trash)], check=True)


def unlinked(workspaces):
    """Files of the pool's pnpm stores that no slot links: pnpm's own `store prune` removes the same."""
    for version in directories(workspaces / ".pnpm-store"):
        for shard in directories(version / "files"):
            with os.scandir(shard) as files:
                for file in files:
                    if file.is_file(follow_symlinks=False) and file.stat(follow_symlinks=False).st_nlink == 1:
                        yield Path(file.path)


def prune(candidates):
    removed = freed = 0
    for path in candidates:
        try:
            info = path.lstat()
            # Linked again since it was found: a job ran in between.
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                continue
            path.unlink()
        except FileNotFoundError:
            continue
        removed += 1
        freed += info.st_blocks * 512
    return removed, freed


def free(path):
    info = os.statvfs(path)
    return info.f_bavail * info.f_frsize / 2**30


def run(pool, workspaces, home, days, home_days, wait, now=None):
    before = free(workspaces)
    retire(pool, workspaces, home, days, home_days, wait, time.time() if now is None else now)
    after = free(workspaces)
    print(f"{after:.1f} GiB free on the disk, {after - before:+.1f} GiB since the run started")


def retire(pool, workspaces, home, days, home_days, wait, now):
    trash = workspaces / ".trash"
    home_trash = home / ".trash"
    stamp = home / ".calder-retention"
    with alone(workspaces, wait) as busy:
        if busy:
            print(f"{busy}; retention of {pool} waits for its next run")
            return
        found = unused(workspaces, pool, now - days * DAY, now)
        move([p for p, _ in found], trash)
        for path, why in found:
            print(f"removed {path.relative_to(workspaces)}: {why}")
        if not stamp.exists() or stamp.stat().st_mtime < now - home_days * DAY:
            move([p for p in entries(home) if p not in (home_trash, stamp)], home_trash)
            stamp.touch()
            os.utime(stamp, (now, now))
            print(f"emptied the home of {pool}, which it does every {home_days} days")
    delete(trash)
    delete(home_trash)

    candidates = list(unlinked(workspaces))
    if not candidates:
        return
    with alone(workspaces, wait) as busy:
        if busy:
            print(f"{busy}; the store of {pool} waits for the next run")
            return
        removed, freed = prune(candidates)
    print(f"removed {removed} files that no slot linked from the pnpm store, {freed / 2**30:.1f} GiB")


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--pool", required=True)
    parser.add_argument("--workspaces", type=Path, required=True)
    parser.add_argument("--home", type=Path, required=True)
    parser.add_argument("--days", type=float, required=True)
    parser.add_argument("--home-days", type=float, required=True)
    parser.add_argument("--wait", type=float, required=True, help="seconds")
    args = parser.parse_args()
    run(args.pool, args.workspaces, args.home, args.days, args.home_days, args.wait)


if __name__ == "__main__":
    main()
