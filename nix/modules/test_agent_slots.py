import errno
import importlib.util
import pathlib
import tempfile
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location("agent_slots", pathlib.Path(__file__).with_name("agent-slots.py"))
slots = importlib.util.module_from_spec(spec)
spec.loader.exec_module(slots)

GiB = slots.GiB


def offered(available, holds=()):
    return slots.offered(available * GiB, [h * GiB for h in holds], reserve=6 * GiB, per_job=3 * GiB, most=3)


class Offered(unittest.TestCase):
    def test_offers_every_slot_while_memory_is_plentiful(self):
        self.assertEqual(offered(18), 3)
        self.assertEqual(offered(40), 3)

    def test_offers_none_once_the_reserve_is_reached(self):
        self.assertEqual(offered(5.9), 0)
        self.assertEqual(offered(2.4), 0)

    def test_keeps_room_for_running_jobs_to_grow(self):
        # A work VM at 22:00 on 2026-11-26: three jobs had just started with 4.1 GiB left, and the agents stalled.
        self.assertEqual(offered(4.1, holds=(0.1, 0.1, 0.2)), 0)
        # 21:51 that day: three jobs held 5.9 GiB with 4.3 GiB left, so no new job.
        self.assertEqual(offered(4.3, holds=(2, 2, 1.9)), 1)
        self.assertEqual(offered(12, holds=(1,)), 2)

    def test_a_job_past_its_share_leaves_no_credit(self):
        # Two jobs holding 7 GiB with 8 GiB left: a third of 3 GiB would cut into the reserve.
        self.assertEqual(offered(8, holds=(3.5, 3.5)), 2)
        # One job past its share doesn't lend its excess to another that may still grow.
        self.assertEqual(offered(9, holds=(4, 2)), 2)


class Inputs(unittest.TestCase):
    def test_reads_available_memory(self):
        meminfo = "MemTotal:       32000000 kB\nMemAvailable:    1048576 kB\n"
        self.assertEqual(slots.available_bytes(meminfo), GiB)

    def test_reads_each_jobs_anonymous_memory(self):
        with tempfile.TemporaryDirectory() as d:
            cgroup = pathlib.Path(d)
            (cgroup / "memory.stat").write_text(f"anon {9 * GiB}\n")
            for name, held in (("calder-job-pr@1.service", 2), ("calder-job-trusted@2.service", 1)):
                (cgroup / name).mkdir()
                (cgroup / name / "memory.stat").write_text(f"anon {held * GiB}\nfile {5 * GiB}\n")
            # A job whose cgroup went away between the listing and the read no longer runs.
            (cgroup / "calder-job-pr@3.service").mkdir()
            self.assertEqual(sorted(slots.jobs(cgroup)), [GiB, 2 * GiB])

    def test_a_job_that_goes_away_mid_read_no_longer_runs(self):
        with tempfile.TemporaryDirectory() as d:
            cgroup = pathlib.Path(d)
            (cgroup / "calder-job-pr@1.service").mkdir()
            gone = OSError(errno.ENODEV, "No such device")
            with mock.patch.object(pathlib.Path, "read_text", side_effect=gone):
                self.assertEqual(slots.jobs(cgroup), [])
            with mock.patch.object(pathlib.Path, "read_text", side_effect=PermissionError(errno.EACCES, "denied")):
                with self.assertRaises(PermissionError):
                    slots.jobs(cgroup)

    def test_a_slice_without_jobs_holds_nothing(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertEqual(slots.jobs(pathlib.Path(d) / "calder-jobs.slice"), [])

    def test_writes_the_file_whole(self):
        with tempfile.TemporaryDirectory() as d:
            out = pathlib.Path(d) / "slots"
            slots.write(out, 2)
            self.assertEqual(out.read_text(), "2\n")
            self.assertEqual([p.name for p in pathlib.Path(d).iterdir()], ["slots"])


if __name__ == "__main__":
    unittest.main()
