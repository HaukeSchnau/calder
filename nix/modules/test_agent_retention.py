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

    def run_retention(self, now=NOW, wait=5):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            retention.run("pr", self.workspaces, self.home, days=3, home_days=7, wait=wait, now=now)
        return out.getvalue()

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
        dormant = self.slot("ug-export", 0, 5).parent
        recent = self.revision("t3code", "a", 1)
        old = self.revision("t3code", "b", 4)
        gone = self.revision("ug-export", "c", 9).parent

        out = self.run_retention()

        self.assertTrue(used.exists())
        self.assertTrue(recent.exists())
        for path in (idle, died, dormant, old, gone):
            self.assertFalse(path.exists(), path)
            self.assertIn(str(path.relative_to(self.workspaces)), out)
        self.assertFalse((self.workspaces / ".trash").exists())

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
