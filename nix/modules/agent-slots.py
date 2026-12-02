"""How many jobs a Calder agent offers (`calder agent --slots-file`): as many as fit beside the host's own work.

Every 15 seconds it writes to --out the jobs it runs plus as many new ones of --per-job GiB as fit
into what is available beyond --reserve GiB for the host's own work, such as T3's agents, and beyond
what the running jobs may still grow into, at most --slots. Each running job may grow to --per-job;
what it holds counts by its cgroup's anonymous memory, since MemAvailable already counts page cache
as free, and one job past its share leaves the others' room as it is. The agent reads the file
every 10 seconds and takes no new job while it offers no more than it runs; running jobs go on.
"""

import argparse
import errno
import os
import pathlib
import time

GiB = 1024**3


def offered(available, holds, reserve, per_job, most):
    growth = sum(max(0, per_job - held) for held in holds)
    return max(0, min(most, len(holds) + int((available - reserve - growth) // per_job)))


def available_bytes(meminfo):
    for line in meminfo.splitlines():
        if line.startswith("MemAvailable:"):
            return int(line.split()[1]) * 1024
    raise ValueError("no MemAvailable in /proc/meminfo")


def anon(stat):
    return next(int(line.split()[1]) for line in stat.splitlines() if line.startswith("anon "))


def jobs(cgroup):
    """The anonymous memory each running job holds; the slice, and a job's cgroup, exist only while it runs."""
    holds = []
    try:
        units = [p for p in cgroup.iterdir() if p.name.startswith("calder-job-")]
    except FileNotFoundError:
        return holds
    for unit in units:
        try:
            holds.append(anon((unit / "memory.stat").read_text()))
        except OSError as error:
            # A job's cgroup that goes away mid-read answers ENODEV.
            if error.errno not in (errno.ENOENT, errno.ENODEV):
                raise
    return holds


def write(out, slots):
    tmp = out.with_name(out.name + ".tmp")
    tmp.write_text(f"{slots}\n")
    os.replace(tmp, out)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--slots", type=int, required=True)
    parser.add_argument("--reserve", type=int, required=True)
    parser.add_argument("--per-job", type=int, required=True)
    parser.add_argument("--jobs-cgroup", type=pathlib.Path, required=True)
    parser.add_argument("--out", type=pathlib.Path, required=True)
    args = parser.parse_args()
    last = None
    while True:
        holds = jobs(args.jobs_cgroup)
        slots = offered(
            available_bytes(pathlib.Path("/proc/meminfo").read_text()),
            holds,
            args.reserve * GiB,
            args.per_job * GiB,
            args.slots,
        )
        if slots != last:
            write(args.out, slots)
            print(f"offering {slots} of {args.slots} slots, running {len(holds)}", flush=True)
            last = slots
        time.sleep(15)


if __name__ == "__main__":
    main()
