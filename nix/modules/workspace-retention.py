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


def projects(state):
    root = state / "workspaces"
    if not root.exists() or not directory(root):
        return
    for pool in POOLS:
        path = root / pool
        if not path.exists() or not directory(path):
            continue
        with os.scandir(path) as entries:
            for entry in entries:
                if PROJECT.fullmatch(entry.name) and entry.is_dir(follow_symlinks=False):
                    yield pool, Path(entry.path)


def fault(path, key=None):
    """Why a folder can't be told to be a slot or snapshot that Calder made, or None when it can."""
    if not directory(path):
        return "not a directory"
    entries = {entry.name for entry in path.iterdir()}
    # pnpm keeps its store beside the checkout, on the same subvolume, so that it can link from it.
    unexpected = entries - {"src", "cache", "deps", ".pnpm-store"}
    if unexpected:
        return f"holds {', '.join(ascii(name) for name in sorted(unexpected)[:3])}"
    for part in ("src", "cache", "src/.git"):
        if not directory(path / part):
            return f"has no directory {part}"
    if ".pnpm-store" in entries and not directory(path / ".pnpm-store"):
        return ".pnpm-store is not a directory"
    if "deps" not in entries:
        return None if key is None else "has no deps"
    fd = os.open(path / "deps", os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return "deps is not a file"
        value = os.read(fd, 128).decode("utf-8", "replace").strip()
    finally:
        os.close(fd)
    if not KEY.fullmatch(value) or (key is not None and value != key):
        return "deps names another snapshot"
    return None


def scan(state, cutoff, deadline):
    """What is unused since `cutoff`: the slots and snapshots to remove, and those it doesn't recognise, with why."""
    remove, skipped = [], []

    def recognised(path, key=None):
        if time.monotonic() >= deadline:
            raise TimeoutError("scan unfinished")
        try:
            why = fault(path, key)
        except OSError as error:
            # A job can leave anything in its slot, such as a link as `deps`. It must not stop the others' removal.
            why = f"can't be read: {error.strerror}"
        if why and path.stat(follow_symlinks=False).st_mtime < cutoff:
            skipped.append((path, why))
        return why is None

    for pool, project in projects(state):
        current = set()
        for slot in project.iterdir():
            if not SLOT.fullmatch(slot.name) or not recognised(slot):
                continue
            deps = slot / "deps"
            if deps.exists():
                current.add(deps.read_text().strip())
            # Calder's worker sets a slot's modification time whenever a job opens it.
            if slot.stat().st_mtime < cutoff:
                remove.append((slot, False))
        snapshots = project / ".deps"
        if not snapshots.exists() or not directory(snapshots):
            continue
        ready = []
        for snapshot in snapshots.iterdir():
            if KEY.fullmatch(snapshot.name) and recognised(snapshot, snapshot.name):
                ready.append(snapshot)
        ready.sort(key=lambda path: path.stat().st_mtime, reverse=True)
        for snapshot in ready[2:]:
            if snapshot.name not in current and snapshot.stat().st_mtime < cutoff:
                remove.append((snapshot, True))
    return remove, skipped


def report(skipped, metrics):
    for path, why in skipped:
        print(f"Skipped {path}, unused for over a week: {why}")
    print(f"Skipped {len(skipped)} folders that are over their age")
    if metrics is None:
        return
    temporary = metrics.with_name(f".{metrics.name}.new")
    temporary.write_text(
        "# HELP calder_workspace_retention_skipped Slots and snapshots over their age that the last scan did not recognise.\n"
        "# TYPE calder_workspace_retention_skipped gauge\n"
        f"calder_workspace_retention_skipped {len(skipped)}\n"
        "# HELP calder_workspace_retention_scan_timestamp_seconds When the last whole scan ended.\n"
        "# TYPE calder_workspace_retention_scan_timestamp_seconds gauge\n"
        f"calder_workspace_retention_scan_timestamp_seconds {time.time():.0f}\n"
    )
    temporary.chmod(0o644)
    temporary.replace(metrics)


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
        "workspace": str(path.relative_to(state / "workspaces")),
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
            workspace = evidence.get("workspace")
            parts = workspace.split("/") if isinstance(workspace, str) else []
            if (
                len(parts) != 3
                or parts[0] not in POOLS
                or not PROJECT.fullmatch(parts[1])
                or not SLOT.fullmatch(parts[2])
                or type(evidence.get("device")) is not int
                or type(evidence.get("inode")) is not int
            ):
                raise ValueError("invalid pending workspace path or identity")
            original = state / "workspaces" / workspace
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


def cleanup(state, lock, metrics=None):
    removed = []
    skipped = None
    with lease(lock, exclusive=True) as lock_fd:
        if lock_fd is None:
            print("Calder workers hold the workspace lease; retention skipped")
            return removed
        deadline = time.monotonic() + BATCH_SECONDS
        try:
            # The lease alone isn't enough: a worker runs its project's ci.ts, which can close the lease's descriptor
            # and go on. It could then put a link in its slot's place, which the deletion as root would follow.
            units = command(
                [
                    "systemctl",
                    "list-units",
                    "--all",
                    "--plain",
                    "--no-legend",
                    "--state=active,activating,deactivating",
                    "calder-job-*.service",
                ],
                deadline,
                lock_fd,
            )
            if units.returncode != 0:
                raise RuntimeError("could not check for running Calder workers")
            if units.stdout.strip():
                print("Calder worker units are still active; retention skipped")
                return removed
            for original in resume_pending(state, deadline, lock_fd):
                removed.append(original)
                print(f"Finished pending removal for {original}")
            remove, skipped = scan(state, time.time() - RETENTION, deadline)
            for path, snapshot in remove:
                if time.monotonic() >= deadline:
                    raise TimeoutError("cleanup batch finished")
                try:
                    gone = delete(state, path, snapshot, deadline, lock_fd)
                except RuntimeError as error:
                    skipped.append((path, ascii(str(error))))
                    continue
                if gone:
                    removed.append(path)
                    print(f"Removed {path}")
                else:
                    skipped.append((path, "is not a subvolume, or holds one"))
        except (TimeoutError, subprocess.TimeoutExpired):
            print("Calder retention batch reached its five-second budget")
        if skipped is not None:
            report(skipped, metrics)
    return removed


def main():
    parser = argparse.ArgumentParser(description="Retain unused generated Calder workspaces")
    parser.add_argument("--state-dir", type=Path, default=Path("/var/lib/calder"))
    parser.add_argument("--lock", type=Path, default=Path("/run/lock/calder-workspaces.lock"))
    parser.add_argument("--metrics", type=Path, help="Prometheus textfile for what was skipped")
    args = parser.parse_args()
    cleanup(args.state_dir, args.lock, args.metrics)


if __name__ == "__main__":
    main()
