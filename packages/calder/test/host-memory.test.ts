import { describe, expect, it } from "@effect/vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as HostMemory from "#/HostMemory.ts";

const GiB = 1024 ** 3;

/** A /proc with `available` GiB in MemAvailable and memory pressure `some` at avg10 and avg60. */
const proc = (available: number, avg10: number, avg60: number, free = 1) => {
  const root = mkdtempSync(join(tmpdir(), "calder-host-memory-"));
  mkdirSync(join(root, "pressure"));
  writeFileSync(
    join(root, "meminfo"),
    `MemTotal:       57511684 kB\nMemFree:        ${Math.round((free * GiB) / 1024)} kB\nMemAvailable:   ${Math.round((available * GiB) / 1024)} kB\n`,
  );
  writeFileSync(
    join(root, "pressure", "memory"),
    `some avg10=${avg10.toFixed(2)} avg60=${avg60.toFixed(2)} avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n`,
  );

  return root;
};

describe("a host's memory", () => {
  it("is what is available beyond the headroom, with the larger pressure", () => {
    expect(HostMemory.now(4 * GiB, proc(28, 0.5, 2.25))).toEqual({
      free: 24 * GiB,
      pressure: 2.25,
    });
  });

  it("counts stalls as its own only while little memory is unused, whatever is available", () => {
    // 25 Dec: dev-hauke with 21 GiB unused, whose stalls came from a limit within it, then srv-2 with 12 GiB
    // available and 39 MB unused, which killed a job.
    expect(HostMemory.now(8 * GiB, proc(33, 41, 20, 21))?.pressure).toBe(0);
    expect(HostMemory.now(4 * GiB, proc(12, 41, 20, 0.04))?.pressure).toBe(41);
    expect(HostMemory.now(8 * GiB, proc(33, 41, 20, 7.9))?.pressure).toBe(41);
  });

  it("is unknown where /proc doesn't say", () => {
    expect(HostMemory.now(0, mkdtempSync(join(tmpdir(), "calder-host-memory-")))).toBeNull();
  });

  it("admits work that fits beside all the running work reserved", () => {
    const live = { free: 6 * GiB, pressure: 0 };

    expect(HostMemory.room(live, 4 * GiB)).toBe(2 * GiB);
    expect(HostMemory.admits(live, 4 * GiB, 2 * GiB)).toBe(true);
    // Sol's case: the 4 GiB reservation is held as page cache, which MemAvailable counts too; a 5 GiB
    // job still doesn't fit.
    expect(HostMemory.admits(live, 4 * GiB, 5 * GiB)).toBe(false);
  });

  it("is a headroom only in bytes above 0, for the agent and the controller alike", () => {
    expect([0, -1, 1.5, Number.NaN, null, undefined].map(HostMemory.headroomOf)).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(HostMemory.headroomOf(4 * GiB)).toBe(4 * GiB);
  });

  it("admits nothing while the host stalls on memory", () => {
    const live = { free: 20 * GiB, pressure: HostMemory.pressureLimit };

    expect(HostMemory.room(live, 0)).toBe(0);
    expect(HostMemory.admits(live, 0, 0)).toBe(false);
  });
});
