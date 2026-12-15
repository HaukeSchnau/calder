"""Retention of one pool's job state on a Calder agent (agent.nix), run hourly as the pool's user.

It moves into a trash directory the slots no job of the pool opened for --days, by the modification
time the worker sets whenever a job opens one, each project's slots past its first --keep, the
projects left without a slot, and the pipelines
extracted per revision (.revs) more than --days ago. It also moves the roots jobs that died left behind, of dev
shells (.shells) and of evaluations' derivations (.derivations), and, every --home-days, everything in the pool's
home, which holds only caches. It compacts the git
of each slot it keeps once that holds more than GIT_LIMIT. Then it deletes the trash and the files of
the pool's pnpm store that nothing links any more, which slots held.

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
# A remote agent's job fetches its revision into the slot's own git, whose HEAD's reflog keeps every
# earlier one: t3code's busiest slot on dev-hauke held 4.1 GiB in 523 revisions, and 0.2 GiB after.
GIT_LIMIT = 2**29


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


def unused(workspaces, pool, cutoff, keep, now):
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
        # The controller gives a job the lowest index no running job of the project's pool holds on this
        # agent, so with `keep` at the agent's slots, none past it serves a job.
        found += [(p, f"past the {keep} slots a project keeps") for p in slots if p not in stale and int(SLOT.fullmatch(p.name)[1]) >= keep]
        # A job removes its shell's root when it ends; one whose worker died left it.
        found += [(p, "left by a job that died") for p in entries(project / ".shells")]
    # An evaluation removes its derivations' roots once its push ended; one whose worker died left them.
    found += [(p, "left by a job that died") for p in entries(workspaces / ".derivations")]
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


def size(path):
    total = 0
    for root, _, files in os.walk(path):
        for name in files:
            try:
                total += os.lstat(os.path.join(root, name)).st_blocks * 512
            except FileNotFoundError:
                continue
    return total


def compact(slot):
    """Drops the objects only the reflog keeps: the revisions earlier jobs checked out. HEAD and the index stay."""
    git = slot / "src/.git"
    try:
        if not stat.S_ISDIR(git.lstat().st_mode):
            return None
    except FileNotFoundError:
        return None
    # Each job's checkout adds a line; after a compaction there is at most one, and nothing to drop.
    try:
        with open(git / "logs/HEAD", "rb") as log:
            if sum(1 for _ in log) <= 1:
                return None
    except FileNotFoundError:
        return None
    before = size(git / "objects")
    if before <= GIT_LIMIT:
        return None
    # The slot's config is a job's to write, and git may run a command it names, such as
    # gc.recentObjectsHook. The pool's jobs run as this same user and the next job's git reads that
    # config anyway, and this unit can reach less than a job. The timeout bounds how long the pool's
    # lock is held; the threads bound git's memory under the unit's MemoryMax.
    command = ["git", "-c", "pack.threads=4", f"--git-dir={git}"]
    for args in (["reflog", "expire", "--expire=now", "--all"], ["gc", "--prune=now", "--quiet"]):
        subprocess.run(command + args, cwd=git, stdin=subprocess.DEVNULL, capture_output=True, check=True, timeout=600)
    return before, size(git / "objects")


def free(path):
    info = os.statvfs(path)
    return info.f_bavail * info.f_frsize / 2**30


def run(pool, workspaces, home, days, home_days, keep, wait, now=None):
    before = free(workspaces)
    retire(pool, workspaces, home, days, home_days, keep, wait, time.time() if now is None else now)
    after = free(workspaces)
    print(f"{after:.1f} GiB free on the disk, {after - before:+.1f} GiB since the run started")


def retire(pool, workspaces, home, days, home_days, keep, wait, now):
    trash = workspaces / ".trash"
    home_trash = home / ".trash"
    stamp = home / ".calder-retention"
    with alone(workspaces, wait) as busy:
        if busy:
            print(f"{busy}; retention of {pool} waits for its next run")
            return
        found = unused(workspaces, pool, now - days * DAY, keep, now)
        move([p for p, _ in found], trash)
        for path, why in found:
            print(f"removed {path.relative_to(workspaces)}: {why}")
        for slot in (s for project in directories(workspaces / pool) for s in directories(project) if SLOT.fullmatch(s.name)):
            try:
                compacted = compact(slot)
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
                print(f"left the git of {slot.relative_to(workspaces)} as it was: {error}")
                continue
            if compacted:
                print(f"compacted the git of {slot.relative_to(workspaces)} from {compacted[0] / 2**30:.1f} to {compacted[1] / 2**30:.1f} GiB")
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
    parser.add_argument("--keep", type=int, required=True, help="slots per project")
    parser.add_argument("--wait", type=float, required=True, help="seconds")
    args = parser.parse_args()
    run(args.pool, args.workspaces, args.home, args.days, args.home_days, args.keep, args.wait)


if __name__ == "__main__":
    main()
