import { describe, expect, it } from "@effect/vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as HostMemory from "#/HostMemory.ts";

const GiB = 1024 ** 3;

/** A /proc with `available` GiB in MemAvailable and memory pressure `some` at avg10 and avg60. */
const proc = (available: number, avg10: number, avg60: number) => {
  const root = mkdtempSync(join(tmpdir(), "calder-host-memory-"));
  mkdirSync(join(root, "pressure"));
  writeFileSync(
    join(root, "meminfo"),
    `MemTotal:       57511684 kB\nMemFree:         1000000 kB\nMemAvailable:   ${Math.round((available * GiB) / 1024)} kB\n`,
  );
  writeFileSync(
    join(root, "pressure", "memory"),
    `some avg10=${avg10.toFixed(2)} avg60=${avg60.toFixed(2)} avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n`,
  );

  return root;
};

describe("a host's memory", () => {
  it("is what is available beyond the headroom, the larger pressure, and what the jobs hold", () => {
    const root = proc(28, 0.5, 2.25);
    const jobs = join(root, "jobs");
    mkdirSync(jobs);
    writeFileSync(join(jobs, "memory.current"), `${3 * GiB}\n`);

    expect(HostMemory.now(4 * GiB, jobs, root)).toEqual({
      free: 24 * GiB,
      pressure: 2.25,
      held: 3 * GiB,
    });
  });

  it("is unknown where /proc doesn't say, and the jobs hold nothing where their cgroup doesn't", () => {
    expect(HostMemory.now(0, null, mkdtempSync(join(tmpdir(), "calder-host-memory-")))).toBeNull();
    expect(HostMemory.now(1 * GiB, "/nonexistent", proc(2, 0, 0))).toEqual({
      free: 1 * GiB,
      pressure: 0,
      held: 0,
    });
  });

  it("admits work that fits beside what the running work has yet to grow into", () => {
    const live = { free: 4 * GiB, pressure: 0, held: 1.5 * GiB };

    // 3 GiB reserved, 1.5 of it held: 1.5 still to come, so 2.5 GiB are left.
    expect(HostMemory.room(live, 3 * GiB)).toBe(2.5 * GiB);
    expect(HostMemory.admits(live, 3 * GiB, 2.5 * GiB)).toBe(true);
    expect(HostMemory.admits(live, 3 * GiB, 3 * GiB)).toBe(false);
    // Work that took more than it reserved leaves only what is free.
    expect(HostMemory.room({ ...live, held: 5 * GiB }, 3 * GiB)).toBe(4 * GiB);
  });

  it("admits nothing while the host stalls on memory", () => {
    const live = { free: 20 * GiB, pressure: HostMemory.pressureLimit, held: 0 };

    expect(HostMemory.room(live, 0)).toBe(0);
    expect(HostMemory.admits(live, 0, 0)).toBe(false);
  });
});
