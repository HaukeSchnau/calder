import contextlib
import fcntl
import importlib.util
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location("agent_retention", Path(__file__).with_name("agent-retention.py"))
retention = importlib.util.module_from_spec(spec)
spec.loader.exec_module(retention)
unlocked = retention.unlocked

DAY = 86400
NOW = time.time()


def aged(path, days):
    at = NOW - days * DAY
    os.utime(path, (at, at), follow_symlinks=False)
    return path


class Retention(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.workspaces = Path(tmp.name) / "workspaces/pr"
        self.home = Path(tmp.name) / "home/pr"
        self.workspaces.mkdir(parents=True)
        self.home.mkdir(parents=True)
        self.store = self.workspaces / ".pnpm-store/v11/files/ab"
        self.store.mkdir(parents=True)
        (self.home / ".calder-retention").touch()
        unlocked = mock.patch.object(retention, "unlocked", return_value=[])
        self.unlocked = unlocked.start()
        self.addCleanup(unlocked.stop)

    def slot(self, project, index, days, packages=()):
        path = self.workspaces / "pr" / project / f"slot-{index}"
        (path / "src/node_modules").mkdir(parents=True)
        for package in packages:
            os.link(self.package(package), path / "src/node_modules" / package)
        return aged(path, days)

    def package(self, name):
        path = self.store / name
        if not path.exists():
            path.write_text(name)
        return path

    def revision(self, project, letter, days):
        path = self.workspaces / ".revs" / project / (letter * 40)
        (path / ".calder").mkdir(parents=True)
        return aged(path, days)

    def run_retention(self, now=NOW, wait=5, keep=16):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            retention.run("pr", self.workspaces, self.home, days=3, home_days=7, keep=keep, wait=wait, now=now)
        return out.getvalue()

    def git(self, slot, *args):
        command = ["git", "-c", "user.name=calder", "-c", "user.email=calder@localhost", "-C", slot / "src", *args]
        return subprocess.run(command, check=True, capture_output=True, text=True).stdout.strip()

    def checkouts(self, slot, *contents):
        """A slot's git as a remote agent's jobs leave it: each checked out a revision no ref names."""
        self.git(slot, "init", "-q")
        blobs = []
        for content in contents:
            self.git(slot, "checkout", "-q", "--orphan", "job")
            (slot / "src/file").write_bytes(content)
            self.git(slot, "add", "file")
            self.git(slot, "commit", "-q", "-m", "job")
            blobs.append(self.git(slot, "rev-parse", "HEAD:file"))
            self.git(slot, "checkout", "-q", "--detach")
            self.git(slot, "branch", "-q", "-D", "job")
        return blobs

    def test_removes_what_no_job_used_for_days(self):
        used = self.slot("t3code", 0, 0.5)
        idle = self.slot("t3code", 12, 4)
        # Go's module cache is read-only.
        (idle / "src/go/mod").mkdir(parents=True)
        (idle / "src/go/mod/go.mod").write_text("module x")
        os.chmod(idle / "src/go/mod", 0o555)
        # A permission test that was killed left a directory no one may read.
        (idle / "src/denied/inner").mkdir(parents=True)
        os.chmod(idle / "src/denied", 0o000)
        died = self.workspaces / "pr/t3code/.shells/slot-1-abc"
        died.mkdir(parents=True)
        evaluated = self.workspaces / ".derivations/3fb1f0e4dd021a23"
        evaluated.mkdir(parents=True)
        (evaluated / "1a2b3c4d").symlink_to("/nix/store/00000000000000000000000000000000-a.drv")
        dormant = self.slot("ug-export", 0, 5).parent
        recent = self.revision("t3code", "a", 1)
        old = self.revision("t3code", "b", 4)
        gone = self.revision("ug-export", "c", 9).parent

        out = self.run_retention()

        self.assertTrue(used.exists())
        self.assertTrue(recent.exists())
        for path in (idle, died, evaluated, dormant, old, gone):
            self.assertFalse(path.exists(), path)
            self.assertIn(str(path.relative_to(self.workspaces)), out)
        self.assertFalse((self.workspaces / ".trash").exists())

    def test_keeps_the_lowest_slots_of_a_project(self):
        kept = [self.slot("t3code", i, 0.5) for i in (0, 1)]
        burst = self.slot("t3code", 2, 0.5)
        stale = self.slot("t3code", 3, 4)

        out = self.run_retention(keep=2)

        for path in kept:
            self.assertTrue(path.exists(), path)
        self.assertFalse(burst.exists())
        self.assertFalse(stale.exists())
        self.assertIn("removed pr/t3code/slot-2: past the 2 slots a project keeps", out)
        self.assertEqual(out.count("pr/t3code/slot-3"), 1)

    def test_compacts_the_git_of_a_slot_it_keeps(self):
        slot = self.slot("t3code", 0, 0.5)
        *earlier, head = self.checkouts(slot, os.urandom(2**20), os.urandom(2**20), b"latest")
        aged(slot, 0.5)

        with mock.patch.object(retention, "GIT_LIMIT", 2**20):
            out = self.run_retention()

        self.assertIn("compacted the git of pr/t3code/slot-0", out)
        self.assertEqual(self.git(slot, "rev-parse", "HEAD:file"), head)
        self.assertEqual(self.git(slot, "ls-files", "-s").split()[1], head)
        for blob in earlier:
            with self.assertRaises(subprocess.CalledProcessError):
                self.git(slot, "cat-file", "-e", blob)
        self.git(slot, "fsck", "--connectivity-only")

    def test_leaves_a_git_it_compacted_as_it_is(self):
        slot = self.slot("t3code", 0, 0.5)
        self.checkouts(slot, os.urandom(2**20), os.urandom(2**20))
        aged(slot, 0.5)

        with mock.patch.object(retention, "GIT_LIMIT", 2**10):
            self.assertIn("compacted", self.run_retention())
            # Only what HEAD needs is left, still past the limit.
            self.assertNotIn("compacted", self.run_retention())

    def test_leaves_a_small_git_as_it_is(self):
        slot = self.slot("t3code", 0, 0.5)
        earlier, _ = self.checkouts(slot, b"earlier", b"latest")
        aged(slot, 0.5)

        out = self.run_retention()

        self.assertNotIn("compacted", out)
        self.git(slot, "cat-file", "-e", earlier)

    def test_waits_while_a_job_of_the_pool_runs(self):
        idle = self.slot("t3code", 1, 4, packages=["unlinked-later"])
        (self.store / "orphan").write_text("orphan")
        fd = os.open(self.workspaces, os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, fd)
        fcntl.flock(fd, fcntl.LOCK_SH)

        out = self.run_retention(wait=0.2)

        self.assertTrue(idle.exists())
        self.assertTrue((self.store / "orphan").exists())
        self.assertIn("waits for its next run", out)

    def test_waits_while_a_job_runs_without_the_lock(self):
        idle = self.slot("t3code", 1, 4)
        # A worker that started before its unit took the lock, as on the switch that adds it.
        self.unlocked.return_value = [4242]

        out = self.run_retention()

        self.assertTrue(idle.exists())
        self.assertIn("runs without the lock", out)

    def test_counts_every_process_of_the_user_but_those_waiting_for_the_lock(self):
        sleep = "import time; time.sleep(30)"
        waiting = [f"open('/proc/self/comm', 'w').write('{name}'); {sleep}" for name in ("flock", "tini")]
        job, *waiters = (subprocess.Popen([sys.executable, "-c", code]) for code in (sleep, *waiting))
        for child in (job, *waiters):
            self.addCleanup(child.wait)
            self.addCleanup(child.kill)
        time.sleep(0.5)

        found = unlocked()

        self.assertIn(job.pid, found)
        for waiter in waiters:
            self.assertNotIn(waiter.pid, found)

    def test_prunes_the_store_files_no_slot_links(self):
        self.slot("t3code", 0, 0.5, packages=["kept"])
        self.slot("t3code", 1, 4, packages=["kept", "only-in-the-idle-slot"])
        (self.store / "orphan").write_text("orphan")
        os.chmod(self.store / "kept", 0o444)

        out = self.run_retention()

        self.assertEqual(sorted(p.name for p in self.store.iterdir()), ["kept"])
        self.assertEqual((self.store / "kept").stat().st_mode & 0o777, 0o444)
        self.assertIn("removed 2 files", out)

    def test_empties_the_home_every_home_days(self):
        cache = self.home / ".cache/pnpm"
        cache.mkdir(parents=True)
        aged(self.home / ".calder-retention", 1)

        self.run_retention()
        self.assertTrue(cache.exists())

        out = self.run_retention(now=NOW + 7 * DAY)
        self.assertEqual([p.name for p in self.home.iterdir()], [".calder-retention"])
        self.assertIn("emptied the home of pr", out)


if __name__ == "__main__":
    unittest.main()
