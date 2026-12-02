import dataclasses
import importlib.util
import pathlib
import tempfile
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location("governor", pathlib.Path(__file__).with_name("linux-vm-governor.py"))
governor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(governor)

GIB = governor.GIB
policy = governor.Policy(slots=3, vm_memory=8 * GIB)
# A plugged-in Mac nobody uses, with room for the VM, which isn't running.
quiet = governor.Signals(
    on_ac=True,
    low_power=False,
    paused=False,
    available=16 * GIB,
    vm_rss=0,
    others_cpu=50.0,
    own_jobs=0,
    vm_running=False,
    vm_jobs=0,
)


def decide(unhosted_for=0.0, **changes):
    return governor.decide(dataclasses.replace(quiet, **changes), unhosted_for, policy)


class DecideTests(unittest.TestCase):
    def test_a_quiet_mac_runs_the_vm(self):
        d = decide()
        self.assertEqual((d.slots, d.run, d.stop_now), (3, True, False))

    def test_the_mac_stays_awake_only_while_jobs_run(self):
        self.assertTrue(decide(vm_running=True, vm_jobs=1).awake)
        self.assertFalse(decide(vm_running=True).awake)

    def test_the_vm_holds_its_memory_as_room(self):
        self.assertEqual(decide(available=10 * GIB).reasons, ("memory",))
        self.assertEqual(decide(available=4 * GIB, vm_rss=7 * GIB, vm_running=True).slots, 3)

    def test_busy_cores_stop_new_jobs_but_not_the_vm(self):
        self.assertFalse(decide(others_cpu=400.0).run)
        d = decide(others_cpu=400.0, vm_running=True)
        self.assertEqual((d.slots, d.reasons, d.run), (0, ("busy",), True))

    def test_the_macs_own_jobs_come_first(self):
        d = decide(own_jobs=1, vm_running=True, vm_jobs=1)
        self.assertEqual((d.slots, d.reasons, d.run), (0, ("own jobs",), True))

    def test_battery_lets_jobs_finish_for_a_while_then_stops_the_vm(self):
        d = decide(on_ac=False, vm_running=True, vm_jobs=1, unhosted_for=60.0)
        self.assertEqual((d.slots, d.run, d.stop_now), (0, True, False))
        self.assertTrue(decide(on_ac=False, vm_running=True, vm_jobs=1, unhosted_for=600.0).stop_now)

    def test_an_idle_vm_outlasts_a_short_memory_dip(self):
        self.assertTrue(decide(available=9 * GIB, vm_running=True, unhosted_for=60.0).run)
        self.assertFalse(decide(available=9 * GIB, vm_running=True, unhosted_for=600.0).run)

    def test_critical_memory_stops_the_vm_with_jobs_running(self):
        self.assertTrue(decide(available=1 * GIB, vm_rss=7 * GIB, vm_running=True, vm_jobs=3).stop_now)

    def test_pause_stops_the_vm_once_its_jobs_are_done(self):
        busy = decide(paused=True, vm_running=True, vm_jobs=1, unhosted_for=1.0)
        self.assertEqual((busy.slots, busy.run), (0, True))
        self.assertFalse(decide(paused=True, vm_running=True, unhosted_for=1.0).run)


class VmTests(unittest.TestCase):
    def start(self, state, runner):
        with mock.patch.object(governor, "alive", return_value=False), mock.patch.object(governor.subprocess, "Popen") as popen:
            popen.return_value.pid = 1
            governor.Vm(state, runner).start()

    def test_a_new_runner_starts_on_a_new_root_disk(self):
        with tempfile.TemporaryDirectory() as directory:
            state = pathlib.Path(directory)
            root = state / "root.qcow2"
            self.start(state, "/nix/store/a-nixos-vm/bin/run-vm")
            root.touch()
            self.start(state, "/nix/store/a-nixos-vm/bin/run-vm")
            self.assertTrue(root.exists())
            self.start(state, "/nix/store/b-nixos-vm/bin/run-vm")
            self.assertFalse(root.exists())


if __name__ == "__main__":
    unittest.main()
