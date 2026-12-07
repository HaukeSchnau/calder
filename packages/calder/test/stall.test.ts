import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vite-plus/test";

interface Measured {
  readonly planBytes: number;
  readonly status: string;
  /** The longest the event loop went without running a 1 ms timer, in ms. */
  readonly longest: number;
  /** How long it was busy beyond that in all, in ms. */
  readonly busy: number;
}

// A URL, not a joined path, so that CI's test step follows the script's imports into the controller and
// runs this test again when they change.
const script = fileURLToPath(new URL("./stall-bun.ts", import.meta.url));

/** stall-bun.ts with plans that evaluated `derivations` derivations; 7,200 make one of 1.4 MB. */
const measure = (derivations: number): Measured => {
  // bun:sqlite is the controller's driver, which vitest's Node lacks. No skip without Bun: the devshell
  // has it, and a stall budget that never runs guards nothing.
  const dir = mkdtempSync(join(tmpdir(), "calder-stall-"));

  try {
    const ran = spawnSync(
      "bun",
      [script, dir, String(derivations)],
      // The harness's state directory goes in here too.
      { encoding: "utf8", timeout: 120_000, env: { ...process.env, TMPDIR: dir } },
    );

    if (ran.status !== 0) throw new Error(`stall-bun.ts failed: ${ran.error ?? ran.stderr}`);

    return JSON.parse(ran.stdout.trim().split("\n").at(-1)!) as Measured;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** The measurement with the least busy time. */
const least = (runs: ReadonlyArray<Measured>) => runs.toSorted((a, b) => a.busy - b.busy)[0]!;

describe("the controller's event loop over production-sized plans", () => {
  let large: Measured;
  let small: Measured;

  // Two of each, taken in turn: load on the host only adds busy time, so the lesser of each is the
  // measurement.
  beforeAll(() => {
    const runs = [7200, 0, 7200, 0].map(measure);
    large = least(runs.filter((_, i) => i % 2 === 0));
    small = least(runs.filter((_, i) => i % 2 === 1));
  }, 600_000);

  it("drives a run of 300 steps with a 1.4 MB plan and with a small one", () => {
    expect(large.planBytes).toBeGreaterThan(1_400_000);
    expect(small.planBytes).toBeLessThan(200_000);
    expect([large.status, small.status]).toEqual(["passed", "passed"]);
  });

  // On srv-2's 5.7 GB database the same reads took seconds once the disk was busy, and a stall over 5 s
  // drops every agent (262 drops on 2 Dec). Here they are warm, so the budget compares a 1.4 MB plan with
  // a small one: a run's steps may not keep the event loop busier for a larger plan. Today every step
  // transition reads and parses the whole plan (Rows `loadRun`).
  it.fails("is no busier for a run with a 1.4 MB plan", () => {
    // Load on the host adds a couple of hundred ms to either; reading the plan on every step transition
    // added about 1,100.
    expect(large.busy, `${large.busy} ms against ${small.busy} ms`).toBeLessThan(small.busy + 400);
  });
});
