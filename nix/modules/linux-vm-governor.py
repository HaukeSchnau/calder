"""Runs Calder's Linux VM on a Mac while the Mac has room for it.

`run` checks power, memory and CPU every ten seconds. From that it decides how many jobs the VM's
agent takes (the agent reads the number from a shared file) and whether the VM runs. QEMU runs at
utility QoS, so the Mac's own apps get the cores first. `status`, `pause` and `resume` are for the
person at the Mac.
"""

import argparse
import dataclasses
import json
import os
import pathlib
import re
import shutil
import signal
import subprocess
import sys
import time

GIB = 1024**3


@dataclasses.dataclass(frozen=True)
class Policy:
    slots: int
    vm_memory: int
    # Memory left to everything else while the VM runs.
    reserve: int = 3 * GIB
    # Below this much free memory the VM stops at once, running jobs or not.
    critical: int = 2 * GIB
    # Percent of one core that everything but QEMU may use before the VM takes no new jobs.
    busy_cpu: float = 300.0
    # An idle VM stops after the Mac couldn't host it for this long; on battery it stops regardless.
    stop_after: float = 600.0


@dataclasses.dataclass(frozen=True)
class Signals:
    on_ac: bool
    low_power: bool
    paused: bool
    available: int
    vm_rss: int
    others_cpu: float
    # Jobs the Mac's own admission runs (builder-control's slots in use); the VM takes none beside them.
    own_jobs: int
    vm_running: bool
    vm_jobs: int


@dataclasses.dataclass(frozen=True)
class Decision:
    slots: int
    # Why the VM takes no jobs; empty when it does.
    reasons: tuple[str, ...]
    run: bool
    # Stop the VM now even if jobs run on it. Calder runs lost jobs again elsewhere.
    stop_now: bool
    # Keep the Mac from sleeping while it's idle: a sleeping Mac loses its jobs. A closed lid still sleeps.
    awake: bool


def hosting_reasons(s: Signals, p: Policy) -> list[str]:
    """Why the Mac can't host the VM at all right now."""
    reasons = []
    if not s.on_ac:
        reasons.append("on battery")
    if s.low_power:
        reasons.append("low power mode")
    if s.paused:
        reasons.append("paused")
    # The memory QEMU holds counts as room: it's the VM's already.
    if s.available + s.vm_rss < p.vm_memory + p.reserve:
        reasons.append("memory")
    return reasons


def decide(s: Signals, unhosted_for: float, p: Policy) -> Decision:
    """`unhosted_for` is how long `hosting_reasons` has been non-empty, 0 while it is empty."""
    hosting = hosting_reasons(s, p)
    busy = s.others_cpu > p.busy_cpu
    reasons = tuple(hosting + (["busy"] if busy else []) + (["own jobs"] if s.own_jobs > 0 else []))
    stop_now = s.vm_running and (s.available < p.critical or (not s.on_ac and unhosted_for >= p.stop_after))
    # Paused gives the memory back as soon as the VM is idle; otherwise wait out a short dip.
    idle_too_long = s.vm_jobs == 0 and hosting != [] and (s.paused or unhosted_for >= p.stop_after)
    # Starting builds the VM's store image, so only start when the Mac can take jobs at once.
    run = not reasons or (s.vm_running and not stop_now and not idle_too_long)
    return Decision(
        slots=0 if reasons else p.slots,
        reasons=reasons,
        run=run,
        stop_now=stop_now,
        awake=s.vm_running and s.vm_jobs > 0 and not stop_now,
    )


# ---------------------------------------------------------------------------------------------- Mac


def output(*argv: str) -> str:
    return subprocess.run(argv, check=True, capture_output=True, text=True).stdout


def read_signals(state: pathlib.Path, qemu: int | None, yield_to: str | None) -> Signals:
    total = int(output("/usr/sbin/sysctl", "-n", "hw.memsize"))
    level = int(output("/usr/sbin/sysctl", "-n", "kern.memorystatus_level"))
    pmset = output("/usr/bin/pmset", "-g")
    vm_rss = 0
    others = 0.0
    for line in output("/bin/ps", "-A", "-o", "pid=,rss=,%cpu=").splitlines():
        pid, rss, cpu = line.split()
        if qemu is not None and int(pid) == qemu:
            vm_rss = int(rss) * 1024
        else:
            others += float(cpu.replace(",", "."))
    # builder-control's status: its jobs come first, and its pause holds the VM too.
    own = json.loads(output(yield_to, "status")) if yield_to else {}
    # The guest rewrites it every ten seconds; an older count is from a VM that stopped or hangs.
    report = state / "report" / "running"
    try:
        vm_jobs = int(report.read_text().strip() or 0) if time.time() - report.stat().st_mtime < 60 else 0
    except (OSError, ValueError):
        vm_jobs = 0
    return Signals(
        on_ac="'AC Power'" in output("/usr/bin/pmset", "-g", "batt"),
        low_power=re.search(r"^\s*(lowpowermode|powermode)\s+1\b", pmset, re.MULTILINE) is not None,
        paused=(state / "paused").exists() or own.get("paused", False),
        available=total * level // 100,
        vm_rss=vm_rss,
        others_cpu=others,
        own_jobs=own.get("slots_in_use", 0),
        vm_running=qemu is not None,
        vm_jobs=vm_jobs if qemu is not None else 0,
    )


def write(path: pathlib.Path, text: str) -> None:
    temporary = path.with_name(f".{path.name}.tmp")
    temporary.write_text(text)
    temporary.replace(path)


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    # Before the runner script becomes QEMU, it builds the store image for about a minute.
    command = output("/bin/ps", "-o", "command=", "-p", str(pid))
    return "qemu" in command or "-nixos-vm/bin/run-" in command


class Vm:
    """The QEMU process. A VM that outlived an earlier governor is adopted through its pid file."""

    def __init__(self, state: pathlib.Path, runner: str):
        self.state = state
        self.runner = runner
        self.root = state / "root.qcow2"
        self.pidfile = state / "qemu.pid"
        # Which runner started the running VM: a Calder update brings a new one.
        self.started_from = state / "qemu.runner"
        self.process: subprocess.Popen | None = None
        self.pid: int | None = None
        try:
            pid = int(self.pidfile.read_text())
            if alive(pid):
                self.pid = pid
        except (OSError, ValueError):
            pass

    def running(self) -> int | None:
        if self.process is not None and self.process.poll() is not None:
            self.process = None
            self.pid = None
        if self.process is None and self.pid is not None and not alive(self.pid):
            self.pid = None
        if self.pid is None:
            self.pidfile.unlink(missing_ok=True)
        return self.pid

    def start(self) -> None:
        # The root disk holds the store's writable layer and Nix's database, which list paths from the
        # store image they were used with. A new runner brings a new image, and paths that only the old
        # image had would stay registered as valid, so it starts on a new root disk.
        if self.outdated():
            self.root.unlink(missing_ok=True)
        run = self.state / "run"
        run.mkdir(exist_ok=True)
        (self.state / "report" / "running").unlink(missing_ok=True)
        (self.state / "host" / "poweroff").unlink(missing_ok=True)
        log = open(self.state / "vm.log", "ab")
        # The runner writes the VM's work disk into TMPDIR, so that has to outlive the VM. Background
        # QoS would be gentler still, but it throttles the guest's timers and I/O until it misses
        # Calder's pings; utility yields the cores to the Mac's apps without that.
        self.process = subprocess.Popen(
            ["/usr/sbin/taskpolicy", "-c", "utility", self.runner],
            cwd=self.state,
            env={**os.environ, "NIX_DISK_IMAGE": str(self.root), "TMPDIR": str(run), "USE_TMPDIR": "1"},
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        self.pid = self.process.pid
        write(self.pidfile, str(self.pid))
        write(self.started_from, self.runner)

    def outdated(self) -> bool:
        try:
            return self.started_from.read_text() != self.runner
        except OSError:
            return True

    def stop(self) -> None:
        pid = self.pid
        if pid is None:
            return
        # The guest powers itself off when it sees this; the aarch64 virt machine's ACPI button doesn't reach it.
        (self.state / "host" / "poweroff").touch()
        deadline = time.monotonic() + 90
        while time.monotonic() < deadline and self.running() is not None:
            time.sleep(1)
        if self.running() is not None:
            os.kill(pid, signal.SIGTERM)
            time.sleep(10)
            if self.running() is not None:
                os.kill(pid, signal.SIGKILL)
        self.running()


class Governor:
    def __init__(self, state: pathlib.Path, policy: Policy, vm: Vm, yield_to: str | None):
        self.state = state
        self.yield_to = yield_to
        self.policy = policy
        self.vm = vm
        self.unhosted_since: float | None = None
        self.last: tuple | None = None
        self.caffeinate: subprocess.Popen | None = None

    def tick(self) -> None:
        signals = read_signals(self.state, self.vm.running(), self.yield_to)
        now = time.monotonic()
        if not hosting_reasons(signals, self.policy):
            self.unhosted_since = None
        elif self.unhosted_since is None:
            self.unhosted_since = now
        decision = decide(signals, 0.0 if self.unhosted_since is None else now - self.unhosted_since, self.policy)
        write(self.state / "host" / "slots", f"{decision.slots}\n")
        if signals.vm_running and (decision.stop_now or not decision.run):
            print(f"stopping the VM: {', '.join(decision.reasons) or 'idle'}", flush=True)
            self.vm.stop()
        elif signals.vm_running and signals.vm_jobs == 0 and self.vm.outdated():
            # Its agent runs an older Calder, which the controller gives no jobs.
            print("stopping the VM to start its new version", flush=True)
            self.vm.stop()
        elif decision.run and not signals.vm_running:
            print("starting the VM", flush=True)
            self.vm.start()
        if decision.awake and self.caffeinate is None:
            self.caffeinate = subprocess.Popen(["/usr/bin/caffeinate", "-i"])
        elif not decision.awake and self.caffeinate is not None:
            self.caffeinate.terminate()
            self.caffeinate.wait()
            self.caffeinate = None
        summary = (decision.slots, decision.reasons, self.vm.running() is not None, decision.awake)
        if summary != self.last:
            print(
                f"slots {decision.slots}"
                + (", keeping the Mac awake" if decision.awake else "")
                + (f", not taking jobs: {', '.join(decision.reasons)}" if decision.reasons else ""),
                flush=True,
            )
            self.last = summary
        write(self.state / "status.json", json.dumps({
            "time": int(time.time()),
            "signals": dataclasses.asdict(signals),
            "decision": dataclasses.asdict(decision),
        }))


def run(args: argparse.Namespace) -> None:
    state = pathlib.Path(args.state)
    for directory in (state, state / "host", state / "report"):
        directory.mkdir(parents=True, exist_ok=True)
    token = state / "host" / "agent-token"
    shutil.copyfile(args.token, token)
    token.chmod(0o600)
    governor = Governor(state, Policy(slots=args.slots, vm_memory=args.vm_memory * 1024**2), Vm(state, args.runner), args.yield_to)
    while True:
        try:
            governor.tick()
        except (OSError, subprocess.CalledProcessError, ValueError) as error:
            print(f"tick failed: {error}", flush=True)
        time.sleep(10)


def status(args: argparse.Namespace) -> None:
    state = pathlib.Path(args.state)
    try:
        current = json.loads((state / "status.json").read_text())
    except OSError:
        sys.exit("the governor hasn't run yet")
    s, d = current["signals"], current["decision"]
    print(f"VM:        {'running' if s['vm_running'] else 'stopped'}, {s['vm_jobs']} jobs, {s['vm_rss'] / GIB:.1f} GiB")
    print(f"slots:     {d['slots']}" + (f" (not taking jobs: {', '.join(d['reasons'])})" if d["reasons"] else ""))
    if d.get("awake"):
        print("sleep:     kept awake while jobs run")
    print(f"Mac:       {'AC' if s['on_ac'] else 'battery'}, {s['available'] / GIB:.1f} GiB free, "
          f"others use {s['others_cpu'] / 100:.1f} cores")
    print(f"as of:     {time.strftime('%H:%M:%S', time.localtime(current['time']))}")


def main() -> None:
    parser = argparse.ArgumentParser(prog="calder-vm")
    parser.add_argument("--state", required=True)
    commands = parser.add_subparsers(dest="command", required=True)
    daemon = commands.add_parser("run")
    daemon.add_argument("--runner", required=True)
    daemon.add_argument("--token", required=True)
    daemon.add_argument("--slots", type=int, required=True)
    daemon.add_argument("--vm-memory", type=int, required=True, help="MiB")
    daemon.add_argument("--yield-to", help="builder-control, whose jobs and pause come first")
    commands.add_parser("status")
    commands.add_parser("pause", help="take no new jobs and stop the VM once it is idle")
    commands.add_parser("resume")
    args = parser.parse_args()
    paused = pathlib.Path(args.state) / "paused"
    if args.command == "run":
        run(args)
    elif args.command == "status":
        status(args)
    elif args.command == "pause":
        paused.touch()
        print("paused: no new jobs, and the VM stops once its jobs are done")
    else:
        paused.unlink(missing_ok=True)
        print("resumed")


if __name__ == "__main__":
    main()
