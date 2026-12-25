import argparse
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import time


PROJECT = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*")
# Calder's worker pools (nixos.nix `pools`).
POOLS = ("pr", "fork", "trusted", "default-branch")
SLOT = re.compile(r"slot-(0|[1-9][0-9]*)")
# How evidence files name a slot: a project's own by its path in the state directory, one of those its pool's
# projects shared before by its path in `workspaces`.
OWN = re.compile(
    rf"projects/({'|'.join(POOLS)})/((?!\.\.?/)[A-Za-z0-9_.-]+)/workspaces/\2/{SLOT.pattern}"
)
SHARED = re.compile(rf"({'|'.join(POOLS)})/{PROJECT.pattern}/{SLOT.pattern}")
KEY = re.compile(r"[0-9a-f]{64}")
PENDING = re.compile(r"[0-9a-f]{32}\.json")
RETENTION = 7 * 86400
BATCH_SECONDS = 5
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


@contextmanager
def lease(lock, exclusive=False):
    fd = os.open(lock, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB if exclusive else fcntl.LOCK_SH)
        except BlockingIOError:
            yield None
        else:
            yield fd
    finally:
        os.close(fd)


def directory(path):
    try:
        return stat.S_ISDIR(path.stat(follow_symlinks=False).st_mode)
    except FileNotFoundError:
        return False


def open_directory(parent, name, create=False):
    if create:
        try:
            os.mkdir(name, mode=0o700, dir_fd=parent)
        except FileExistsError:
            pass
    return os.open(name, DIRECTORY_FLAGS, dir_fd=parent)


def children(path):
    if not directory(path):
        return
    with os.scandir(path) as entries:
        for entry in entries:
            if entry.is_dir(follow_symlinks=False):
                yield Path(entry.path)


def projects(state):
    """Each pool's directories of slots: a project's own (project-state.nix), and those its projects shared before."""
    for pool in POOLS:
        for project in children(state / "projects" / pool):
            # As the controller names a job's slots, within workspaces that the project's jobs write.
            path = project / "workspaces" / project.name
            if directory(path):
                yield pool, path
        for path in children(state / "workspaces" / pool):
            if PROJECT.fullmatch(path.name):
                yield pool, path


def slot_within(state, workspace):
    """The slot an evidence file names, or None if it names none."""
    if not isinstance(workspace, str):
        return None
    if OWN.fullmatch(workspace):
        return state / workspace
    return state / "workspaces" / workspace if SHARED.fullmatch(workspace) else None


def generated(path, key=None):
    if not directory(path):
        return False
    entries = {entry.name for entry in path.iterdir()}
    if not {"src", "cache"}.issubset(entries) or not entries.issubset({"src", "cache", "deps"}):
        return False
    if (
        not directory(path / "src")
        or not directory(path / "cache")
        or not directory(path / "src/.git")
    ):
        return False
    if "deps" not in entries:
        return key is None
    fd = os.open(path / "deps", os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return False
        value = os.read(fd, 128).decode("utf-8").strip()
    finally:
        os.close(fd)
    return bool(KEY.fullmatch(value)) and (key is None or value == key)


def candidates(state, cutoff, deadline):
    for pool, project in projects(state):
        current = set()
        for slot in project.iterdir():
            if time.monotonic() >= deadline:
                return
            if not SLOT.fullmatch(slot.name) or not generated(slot):
                continue
            deps = slot / "deps"
            if deps.exists():
                current.add(deps.read_text().strip())
            # Calder's worker sets a slot's modification time whenever a job opens it.
            if slot.stat().st_mtime < cutoff:
                yield slot, False
        snapshots = project / ".deps"
        if not snapshots.exists() or not directory(snapshots):
            continue
        ready = []
        for snapshot in snapshots.iterdir():
            if time.monotonic() >= deadline:
                return
            if KEY.fullmatch(snapshot.name) and generated(snapshot, snapshot.name):
                ready.append(snapshot)
        ready.sort(key=lambda path: path.stat().st_mtime, reverse=True)
        for snapshot in ready[2:]:
            if snapshot.name not in current and snapshot.stat().st_mtime < cutoff:
                yield snapshot, True


def command(argv, deadline, lock_fd):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("cleanup batch finished")
    # Deletion children keep the lease if the helper is stopped before they exit.
    return subprocess.run(
        argv, capture_output=True, text=True, timeout=remaining, pass_fds=(lock_fd,), check=False
    )


@contextmanager
def pending_directory(state):
    fd = os.open(state, DIRECTORY_FLAGS)
    try:
        for part in ("retention", "pending"):
            child = open_directory(fd, part, create=True)
            if os.fstat(child).st_uid != os.geteuid():
                os.close(child)
                raise ValueError("pending directory has another owner")
            os.close(fd)
            fd = child
        yield state / "retention/pending", fd
    finally:
        os.close(fd)


def move_directory(path, target, fd):
    os.rename(path, target, dst_dir_fd=fd)
    os.fsync(fd)
    parent = os.open(path.parent, DIRECTORY_FLAGS)
    try:
        os.fsync(parent)
    finally:
        os.close(parent)


def detach_directory(state, path, pending, fd):
    info = path.stat(follow_symlinks=False)
    evidence = {
        "workspace": str(path.relative_to(state if path.is_relative_to(state / "projects") else state / "workspaces")),
        "device": info.st_dev,
        "inode": info.st_ino,
    }
    token = secrets.token_hex(16)
    manifest = token + ".json"
    temporary = token + ".tmp"
    record = os.open(
        temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode=0o600, dir_fd=fd
    )
    with os.fdopen(record, "w") as output:
        json.dump(evidence, output)
        output.flush()
        os.fsync(output.fileno())
    os.rename(temporary, manifest, src_dir_fd=fd, dst_dir_fd=fd)
    os.fsync(fd)
    move_directory(path, token, fd)
    return pending / token, manifest, evidence


def erase_pending(path, manifest, evidence, fd, deadline, lock_fd):
    info = path.stat(follow_symlinks=False)
    if (
        not stat.S_ISDIR(info.st_mode)
        or info.st_ino == 256
        or (info.st_dev, info.st_ino) != (evidence["device"], evidence["inode"])
    ):
        raise ValueError("pending workspace identity changed")
    result = command(["rm", "-rf", "--one-file-system", "--", str(path)], deadline, lock_fd)
    if result.returncode != 0:
        raise RuntimeError(f"could not remove {path}: {result.stderr.strip()}")
    os.unlink(manifest, dir_fd=fd)
    os.fsync(fd)


def resume_pending(state, deadline, lock_fd):
    with pending_directory(state) as (pending, fd):
        for manifest in os.listdir(fd):
            if time.monotonic() >= deadline:
                return
            if not PENDING.fullmatch(manifest):
                continue
            record = os.open(manifest, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=fd)
            try:
                info = os.fstat(record)
                if (
                    not stat.S_ISREG(info.st_mode)
                    or info.st_uid != os.geteuid()
                    or info.st_nlink != 1
                ):
                    raise ValueError("invalid pending evidence")
                evidence = json.loads(os.read(record, 4096))
            finally:
                os.close(record)
            original = slot_within(state, evidence.get("workspace"))
            if (
                original is None
                or type(evidence.get("device")) is not int
                or type(evidence.get("inode")) is not int
            ):
                raise ValueError("invalid pending workspace path or identity")
            path = pending / manifest[:-5]
            if not path.exists() and not path.is_symlink():
                # Completed removal or interrupted detachment: reconsider the original as a candidate.
                os.unlink(manifest, dir_fd=fd)
                os.fsync(fd)
                continue
            erase_pending(path, manifest, evidence, fd, deadline, lock_fd)
            yield original


def delete(state, path, snapshot, deadline, lock_fd):
    subvolume = command(["btrfs", "subvolume", "show", str(path)], deadline, lock_fd)
    if subvolume.returncode == 0:
        result = command(["btrfs", "subvolume", "delete", str(path)], deadline, lock_fd)
    else:
        if snapshot or path.stat().st_ino == 256:
            return False
        filesystem = command(
            ["stat", "--file-system", "--format=%T", "--", str(path)], deadline, lock_fd
        )
        if filesystem.returncode != 0:
            raise RuntimeError("could not identify workspace filesystem")
        if filesystem.stdout.strip() == "btrfs":
            nested = command(["btrfs", "subvolume", "list", "-o", str(path)], deadline, lock_fd)
            if nested.returncode != 0 or nested.stdout.strip():
                return False
        with pending_directory(state) as (pending, fd):
            detached, manifest, evidence = detach_directory(state, path, pending, fd)
            erase_pending(detached, manifest, evidence, fd, deadline, lock_fd)
        return True
    if result.returncode != 0:
        raise RuntimeError(f"could not remove {path}: {result.stderr.strip()}")
    return True


def cleanup(state, lock):
    removed = []
    with lease(lock, exclusive=True) as lock_fd:
        if lock_fd is None:
            print("Calder workers hold the workspace lease; retention skipped")
            return removed
        deadline = time.monotonic() + BATCH_SECONDS
        try:
            units = command(
                [
                    "systemctl",
                    "list-units",
                    "--all",
                    "--plain",
                    "--no-legend",
                    "--state=active,activating,deactivating",
                    "calder-job-pr@*.service",
                    "calder-job-pr-large@*.service",
                    "calder-job-fork@*.service",
                    "calder-job-fork-large@*.service",
                    "calder-job-trusted@*.service",
                    "calder-job-default-branch@*.service",
                ],
                deadline,
                lock_fd,
            )
            if units.returncode != 0:
                raise RuntimeError("could not check legacy Calder workers")
            if units.stdout.strip():
                print("Calder worker units are still active; retention skipped")
                return removed
            for original in resume_pending(state, deadline, lock_fd):
                removed.append(original)
                print(f"Finished pending removal for {original}")
            for path, snapshot in candidates(state, time.time() - RETENTION, deadline):
                if time.monotonic() >= deadline:
                    break
                if delete(state, path, snapshot, deadline, lock_fd):
                    removed.append(path)
                    print(f"Removed {path}")
        except (TimeoutError, subprocess.TimeoutExpired):
            print("Calder retention batch reached its five-second budget")
    return removed


def main():
    parser = argparse.ArgumentParser(description="Retain unused generated Calder workspaces")
    parser.add_argument("--state-dir", type=Path, default=Path("/var/lib/calder"))
    parser.add_argument("--lock", type=Path, default=Path("/run/lock/calder-workspaces.lock"))
    args = parser.parse_args()
    cleanup(args.state_dir, args.lock)


if __name__ == "__main__":
    main()
