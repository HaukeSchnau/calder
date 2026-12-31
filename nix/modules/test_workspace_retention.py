import contextlib
import fcntl
import fnmatch
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch


spec = importlib.util.spec_from_file_location(
    "retention", Path(__file__).with_name("workspace-retention.py")
)
retention = importlib.util.module_from_spec(spec)
spec.loader.exec_module(retention)

OLD = time.time() - 8 * 86400


class RetentionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.state = Path(self.tmp.name)
        self.lock = self.state / "workspaces.lock"
        self.lock.touch()
        self.metrics = self.state / "retention.prom"
        self.project = self.state / "workspaces/pr/t3code"
        self.project.mkdir(parents=True)
        self.deleted = []
        self.subvolumes = set()
        self.units = ""
        self.stuck = None
        self.interrupt_rm = False
        self.interrupted_path = None

    def checkout(self, path):
        """The layout of a pnpm project: its store lies beside the checkout."""
        (path / "src/.git").mkdir(parents=True)
        (path / "cache").mkdir()
        (path / ".pnpm-store/v10/files").mkdir(parents=True)

    def slot(self, index, at=OLD):
        path = self.project / f"slot-{index}"
        self.checkout(path)
        (path / "src/result").write_text("generated output")
        os.utime(path, (at, at))
        return path

    def snapshot(self, number, at=OLD):
        key = f"{number:064x}"
        path = self.project / ".deps" / key
        self.checkout(path)
        (path / "deps").write_text(key + "\n")
        os.utime(path, (at, at))
        self.subvolumes.add(path)
        return path

    def used(self, path):
        now = time.time()
        os.utime(path, (now, now))

    def commands(self, argv, **kwargs):
        if argv[0] == "systemctl":
            patterns = [a for a in argv if a.endswith(".service")]
            listed = [
                line
                for line in self.units.splitlines(keepends=True)
                if any(fnmatch.fnmatch(line.split()[0], p) for p in patterns)
            ]
            return subprocess.CompletedProcess(argv, 0, "".join(listed), "")
        if argv[:3] == ["btrfs", "subvolume", "show"]:
            return subprocess.CompletedProcess(
                argv, 0 if Path(argv[-1]) in self.subvolumes else 1, "", ""
            )
        if argv[:3] == ["btrfs", "subvolume", "list"]:
            return subprocess.CompletedProcess(argv, 0, "", "")
        if argv[:3] == ["btrfs", "subvolume", "delete"]:
            path = Path(argv[-1])
            self.assertIn(path, self.subvolumes)
            if path == self.stuck:
                return subprocess.CompletedProcess(argv, 1, "", "Directory not empty")
            # A worker cannot acquire its shared lease during deletion.
            with self.lock.open() as lease:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(lease, fcntl.LOCK_SH | fcntl.LOCK_NB)
            self.deleted.append(path)
            shutil.rmtree(path)
            return subprocess.CompletedProcess(argv, 0, "", "")
        raise AssertionError(f"unexpected simulated command: {argv}")

    def cleanup(self):
        actual_run = subprocess.run

        def run(argv, **kwargs):
            if argv[0] in {"btrfs", "systemctl"}:
                return self.commands(argv, **kwargs)
            if argv[0] == "rm" and self.interrupt_rm:
                self.interrupt_rm = False
                self.interrupted_path = Path(argv[-1])
                shutil.rmtree(self.interrupted_path / "src")
                raise subprocess.TimeoutExpired(argv, kwargs["timeout"])
            return actual_run(argv, **kwargs)

        with patch.object(subprocess, "run", side_effect=run):
            return retention.cleanup(self.state, self.lock, self.metrics)

    def skipped(self):
        values = re.findall(
            r"^calder_workspace_retention_skipped (\d+)$", self.metrics.read_text(), re.M
        )
        return int(values[0])

    def test_shared_worker_lease_prevents_cleanup(self):
        slot = self.slot(0)
        with self.lock.open() as lease:
            fcntl.flock(lease, fcntl.LOCK_SH)
            self.assertEqual(self.cleanup(), [])
        self.assertTrue(slot.exists())

    def test_a_running_worker_without_the_lease_prevents_cleanup(self):
        slot = self.slot(0)
        for state in ["active", "activating", "deactivating"]:
            self.units = f"calder-job-pr@abcdef.service loaded {state} running Calder worker\n"
            self.assertEqual(self.cleanup(), [])
            self.assertTrue(slot.exists())

    def test_active_workers_of_every_pool_prevent_cleanup(self):
        slot = self.slot(0)
        pools = ["pr", "fork", "trusted", "default-branch"]
        units = [f"{pool}{size}" for pool in pools for size in ("", "-large", "-uncapped")]
        for unit in [*units, "default-branch-background"]:
            self.units = f"calder-job-{unit}@abcdef.service loaded active running Calder worker\n"
            self.assertEqual(self.cleanup(), [])
            self.assertTrue(slot.exists())

    def fork_project(self):
        self.project = self.state / "workspaces/fork/t3code"
        self.project.mkdir(parents=True)

    def test_cleanup_removes_forks_slots_unused_for_a_week(self):
        self.fork_project()
        eligible = self.slot(0)
        recent = self.slot(1)
        self.used(recent)
        self.cleanup()
        self.assertFalse(eligible.exists())
        self.assertTrue(recent.exists())

    def test_cleanup_removes_generated_slots_unused_for_a_week(self):
        eligible = self.slot(0)
        self.subvolumes.add(eligible)
        recent = self.slot(1)
        self.used(recent)
        unusual = self.slot(3)
        (unusual / "personal-files").write_text("preserve me")
        os.utime(unusual, (OLD, OLD))
        outside = self.state / "outside"
        outside.mkdir()
        (self.project / "slot-4").symlink_to(outside, target_is_directory=True)
        self.cleanup()
        self.assertEqual(self.deleted, [eligible])
        for path in [recent, unusual, outside]:
            self.assertTrue(path.exists())
        self.assertEqual(self.skipped(), 1)

    def test_a_slot_without_a_pnpm_store_goes_too(self):
        slot = self.slot(0)
        shutil.rmtree(slot / ".pnpm-store")
        os.utime(slot, (OLD, OLD))
        self.assertEqual(self.cleanup(), [slot])
        self.assertEqual(self.skipped(), 0)

    def test_what_is_skipped_is_named_with_the_reason_and_counted(self):
        unusual = self.slot(0)
        (unusual / "later-addition").mkdir()
        os.utime(unusual, (OLD, OLD))
        young = self.slot(1)
        (young / "later-addition").mkdir()
        half = self.snapshot(2)
        shutil.rmtree(half / "cache")
        os.utime(half, (OLD, OLD))
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(self.cleanup(), [])
        self.assertIn(
            f"Skipped {unusual}, unused for over a week: holds 'later-addition'", output.getvalue()
        )
        self.assertIn(
            f"Skipped {half}, unused for over a week: has no directory cache", output.getvalue()
        )
        self.assertNotIn(str(young), output.getvalue())
        self.assertEqual(self.skipped(), 2)
        self.assertEqual(self.metrics.stat().st_mode & 0o777, 0o644)

    def test_an_unfinished_scan_keeps_the_last_number(self):
        self.metrics.write_text("calder_workspace_retention_skipped 7\n")
        self.slot(0)
        self.slot(1)
        late = 0
        look = retention.fault

        def slow(*args):
            nonlocal late
            late += 2 * retention.BATCH_SECONDS
            return look(*args)

        clock = Mock(wraps=time)
        clock.monotonic = lambda: time.monotonic() + late
        with patch.object(retention, "time", clock), patch.object(retention, "fault", slow):
            self.assertEqual(self.cleanup(), [])
        self.assertEqual(late, 2 * retention.BATCH_SECONDS)
        self.assertEqual(self.skipped(), 7)

    def test_an_odd_slot_does_not_stop_the_removal_of_the_others(self):
        old = self.slot(0)
        odd = self.slot(1)
        (odd / "deps").symlink_to("/dev/null")
        os.utime(odd, (OLD, OLD))
        store = self.slot(2)
        shutil.rmtree(store / ".pnpm-store")
        (store / ".pnpm-store").symlink_to(self.state, target_is_directory=True)
        os.utime(store, (OLD, OLD))
        self.assertEqual(self.cleanup(), [old])
        self.assertTrue(odd.exists() and store.exists())
        self.assertEqual(self.skipped(), 2)

    def test_snapshots_past_the_latest_two_stay_until_they_are_a_week_old(self):
        recent = [self.snapshot(n, time.time() - n * 86400) for n in range(1, 5)]
        old = self.snapshot(5)
        self.assertEqual(self.cleanup(), [old])
        self.assertTrue(all(path.exists() for path in recent))

    def test_a_folder_whose_removal_fails_does_not_stop_the_others(self):
        stuck, old = self.slot(0), self.slot(1)
        self.subvolumes |= {stuck, old}
        self.stuck = stuck
        self.assertEqual(self.cleanup(), [old])
        self.assertTrue(stuck.exists())
        self.assertEqual(self.skipped(), 1)

    def test_a_folder_that_can_not_be_removed_is_counted(self):
        self.slot(0)
        with patch.object(retention, "delete", return_value=False):
            self.assertEqual(self.cleanup(), [])
        self.assertEqual(self.skipped(), 1)

    def test_snapshots_keep_latest_two_and_recent_sets(self):
        old = self.snapshot(1, OLD - 10)
        older_keep = self.snapshot(2, OLD)
        recent_keep = self.snapshot(3, time.time())
        unfinished = self.project / ".deps" / ("f" * 64 + ".123")
        unfinished.mkdir()
        invalid = self.snapshot(4, OLD - 20)
        (invalid / "deps").write_text("unexpected key\n")
        self.cleanup()
        self.assertEqual(self.deleted, [old])
        for path in [older_keep, recent_keep, unfinished, invalid]:
            self.assertTrue(path.exists())

    def test_a_current_slot_preserves_its_older_dependency_snapshot(self):
        current = self.snapshot(1, OLD - 10)
        self.snapshot(2, OLD)
        self.snapshot(3, OLD + 10)
        slot = self.slot(0)
        (slot / "deps").write_text(current.name + "\n")
        self.used(slot)
        self.cleanup()
        self.assertTrue(current.exists())

    def test_fifo_dependency_metadata_does_not_block_the_exclusive_lease(self):
        slot = self.slot(0)
        os.mkfifo(slot / "deps")
        script = (
            "import importlib.util, pathlib, sys\n"
            "spec = importlib.util.spec_from_file_location('retention', sys.argv[1])\n"
            "module = importlib.util.module_from_spec(spec)\n"
            "spec.loader.exec_module(module)\n"
            "with module.lease(pathlib.Path(sys.argv[2]), exclusive=True):\n"
            "    print(module.fault(pathlib.Path(sys.argv[3])))\n"
        )
        result = subprocess.run(
            [sys.executable, "-B", "-c", script, retention.__file__, str(self.lock), str(slot)],
            capture_output=True,
            text=True,
            timeout=2,
            check=True,
        )
        self.assertEqual(result.stdout.strip(), "deps is not a file")
        with self.lock.open() as lease:
            fcntl.flock(lease, fcntl.LOCK_SH | fcntl.LOCK_NB)

    def interrupt_directory_removal(self):
        slot = self.slot(0)
        (slot / "cache/remaining").write_text("unfinished generated cache")
        self.interrupt_rm = True
        self.cleanup()
        return slot, self.interrupted_path

    def test_interrupted_directory_removal_resumes_without_removing_a_new_slot(self):
        slot, residue = self.interrupt_directory_removal()
        self.assertFalse(slot.exists())
        self.assertTrue(residue.is_relative_to(self.state / "retention"))
        self.assertFalse((residue / "src/.git").exists())
        self.assertTrue((residue / "cache/remaining").exists())
        manifests = list((self.state / "retention/pending").glob("*.json"))
        self.assertEqual(len(manifests), 1)
        evidence = json.loads(manifests[0].read_text())
        self.assertEqual(evidence["workspace"], "pr/t3code/slot-0")
        self.assertEqual(
            (evidence["device"], evidence["inode"]), (residue.stat().st_dev, residue.stat().st_ino)
        )
        self.assertEqual(manifests[0].stat().st_uid, os.geteuid())
        self.assertEqual(manifests[0].stat().st_mode & 0o777, 0o600)
        new_slot = self.slot(0, time.time())
        self.used(new_slot)
        self.cleanup()
        self.assertFalse(residue.exists())
        self.assertTrue((new_slot / "src/.git").exists())
        self.assertEqual(list((self.state / "retention/pending").iterdir()), [])

    def test_interrupted_removal_of_a_forks_slot_resumes(self):
        self.fork_project()
        slot, residue = self.interrupt_directory_removal()
        self.assertFalse(slot.exists())
        (manifest,) = (self.state / "retention/pending").glob("*.json")
        self.assertEqual(json.loads(manifest.read_text())["workspace"], "fork/t3code/slot-0")
        self.cleanup()
        self.assertFalse(residue.exists())
        self.assertEqual(list((self.state / "retention/pending").iterdir()), [])

    def test_resume_preserves_replaced_pending_paths_and_rejects_path_traversal(self):
        slot, residue = self.interrupt_directory_removal()
        self.assertFalse(slot.exists())
        (manifest,) = (self.state / "retention/pending").glob("*.json")
        evidence = json.loads(manifest.read_text())
        outside = self.state / "outside"
        outside.mkdir()
        (outside / "preserve").write_text("unrelated data")
        manifest.write_text(json.dumps({**evidence, "workspace": "../../outside"}))
        with self.assertRaises(ValueError):
            self.cleanup()
        self.assertEqual((outside / "preserve").read_text(), "unrelated data")
        manifest.write_text(json.dumps(evidence))
        residue.rename(self.state / "saved-residue")
        residue.mkdir()
        (residue / "preserve").write_text("replacement data")
        with self.assertRaises(ValueError):
            self.cleanup()
        self.assertEqual((residue / "preserve").read_text(), "replacement data")

    def test_abandoned_detachment_preserves_a_slot_used_since_approval(self):
        slot = self.slot(0)
        rename = os.rename

        def interrupt(source, *args, **kwargs):
            if Path(source) == slot:
                raise InterruptedError("stopped before detachment")
            return rename(source, *args, **kwargs)

        with patch.object(os, "rename", side_effect=interrupt):
            with self.assertRaises(InterruptedError):
                self.cleanup()
        self.assertTrue((slot / "src/.git").exists())
        self.assertEqual(len(list((self.state / "retention/pending").glob("*.json"))), 1)
        self.used(slot)
        self.cleanup()
        self.assertTrue((slot / "src/.git").exists())
        self.assertEqual(list((self.state / "retention/pending").iterdir()), [])

    def test_a_deletion_child_keeps_the_lease_after_its_parent_is_stopped(self):
        endpoint = self.state / "child.sock"
        child = (
            "import socket, sys; "
            "connection = socket.socket(socket.AF_UNIX); "
            "connection.settimeout(3); "
            "connection.connect(sys.argv[1]); "
            "connection.sendall(b'ready'); "
            "connection.recv(4)"
        )
        parent = (
            "import importlib.util, pathlib, sys, time\n"
            "spec = importlib.util.spec_from_file_location('retention', sys.argv[1])\n"
            "module = importlib.util.module_from_spec(spec)\n"
            "spec.loader.exec_module(module)\n"
            "with module.lease(pathlib.Path(sys.argv[2]), exclusive=True) as fd:\n"
            "    module.command([sys.executable, '-c', sys.argv[3], sys.argv[4]], "
            "time.monotonic() + 5, fd)\n"
        )
        with socket.socket(socket.AF_UNIX) as listener:
            listener.bind(str(endpoint))
            listener.listen(1)
            listener.settimeout(3)
            with subprocess.Popen(
                [
                    sys.executable,
                    "-B",
                    "-c",
                    parent,
                    str(Path(retention.__file__)),
                    str(self.lock),
                    child,
                    str(endpoint),
                ]
            ) as helper:
                try:
                    connection, _ = listener.accept()
                    with connection:
                        self.assertEqual(connection.recv(5), b"ready")
                        helper.terminate()
                        helper.wait(timeout=3)
                        with self.lock.open() as lease:
                            with self.assertRaises(BlockingIOError):
                                fcntl.flock(lease, fcntl.LOCK_SH | fcntl.LOCK_NB)
                            connection.sendall(b"done")
                            fcntl.flock(lease, fcntl.LOCK_SH)
                finally:
                    if helper.poll() is None:
                        helper.kill()
                        helper.wait(timeout=3)


if __name__ == "__main__":
    unittest.main()
