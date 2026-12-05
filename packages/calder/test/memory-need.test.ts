import { describe, expect, it } from "@effect/vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as MemoryNeed from "#/MemoryNeed.ts";

const GiB = 1024 ** 3;

/** Whole bytes of `x` GiB, as cgroup files hold them. */
const g = (x: number) => Math.round(x * GiB);

/**
 * A cgroup tree under a temporary root: the CI class's slice with `slice` as its memory.high, and the job's
 * unit below it with `job`'s files. Returns the root and the job's path.
 */
const tree = (slice: number | "max", job: Readonly<Record<string, string>>) => {
  const root = mkdtempSync(join(tmpdir(), "calder-memory-need-"));
  const path = "/fleet-batch.slice/fleet-ci.slice/calder-job-pr@abc.service";
  mkdirSync(join(root, path), { recursive: true });
  writeFileSync(join(root, "fleet-batch.slice", "memory.high"), "max\n");
  writeFileSync(join(root, "fleet-batch.slice/fleet-ci.slice", "memory.high"), `${slice}\n`);

  for (const [file, text] of Object.entries({
    "memory.high": "max\n",
    "memory.max": "max\n",
    "memory.events": "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\n",
    ...job,
  }))
    writeFileSync(join(root, path, file), text);

  return { root, path };
};

/** memory.pressure with `full` stalls of `ms`. */
const pressure = (ms: number) =>
  `some avg10=0.00 avg60=0.00 avg300=0.00 total=${ms * 1000}\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=${ms * 1000}\n`;

describe("a job's memory need", () => {
  it("is its peak while it stayed clear of every limit, stalls or not", () => {
    // On dev-hauke the lint with room stalled 8% of its run while the host swapped.
    const { root, path } = tree(g(7.5), {
      "memory.peak": `${g(2.4)}\n`,
      "memory.pressure": pressure(8_000),
    });

    expect(MemoryNeed.of(path, 100_000, root)).toEqual({
      peak: g(2.4),
      bytes: g(2.4),
      starved: null,
    });
  });

  it("is half again the limit of a slice above it that it ran into and stalled at", () => {
    // t3code's lint on the tower: 4.5 GiB under its CI class's 4.5 GiB, stalled most of its 30 minutes.
    const { root, path } = tree(g(4.5), {
      "memory.peak": `${g(4.45)}\n`,
      "memory.pressure": pressure(1_200_000),
    });

    expect(MemoryNeed.of(path, 1_800_000, root)).toEqual({
      peak: g(4.45),
      bytes: Math.ceil(g(4.5) * 1.5),
      starved: { limit: g(4.5), stalled: 2 / 3 },
    });
  });

  it("is its peak when it filled its limit with page cache without stalling", () => {
    const { root, path } = tree(g(4.5), {
      "memory.peak": `${g(4.5)}\n`,
      "memory.pressure": pressure(500),
    });

    expect(MemoryNeed.of(path, 60_000, root)?.starved).toBeNull();
  });

  it("is half again the smallest limit for a job the kernel killed for memory", () => {
    const { root, path } = tree(g(4.5), {
      "memory.max": `${g(3)}\n`,
      "memory.peak": `${g(3)}\n`,
      "memory.events": "low 0\nhigh 0\nmax 9\noom 1\noom_kill 1\n",
      "memory.pressure": pressure(0),
    });

    expect(MemoryNeed.of(path, 60_000, root)).toMatchObject({
      bytes: Math.ceil(g(3) * 1.5),
      starved: { limit: g(3) },
    });
  });

  it("is its peak where no limit is set", () => {
    const { root, path } = tree("max", {
      "memory.peak": `${g(6)}\n`,
      "memory.pressure": pressure(60_000),
    });

    expect(MemoryNeed.of(path, 60_000, root)?.bytes).toBe(g(6));
  });

  it("is nothing without the cgroup's files, as on macOS", () => {
    expect(MemoryNeed.of("/calder-job-pr@abc.service", 1000, "/nonexistent")).toBeNull();
  });
});
