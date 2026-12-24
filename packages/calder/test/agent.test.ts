import { Domain } from "@calder-ci/api";
import { BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Agent from "#/Agent.ts";
import { AgentRpcs } from "#/Protocol.ts";

type Work = Rpc.Payload<Extract<RpcGroup.Rpcs<typeof AgentRpcs>, { readonly _tag: "work" }>>;

type Offer = Rpc.Payload<Extract<RpcGroup.Rpcs<typeof AgentRpcs>, { readonly _tag: "offer" }>>;

const decodeWork = Schema.decodeUnknownSync(
  AgentRpcs.requests.get("work")!.payloadSchema,
) as unknown as (input: unknown) => Work;

const decodeOffer = Schema.decodeUnknownSync(
  AgentRpcs.requests.get("offer")!.payloadSchema,
) as unknown as (input: unknown) => Offer;

const decodeOverview = Schema.decodeSync(Domain.Overview);

/** Starts a process in its own group, like the agent's workers, and returns its pid. */
const start = (argv: ReadonlyArray<string>) => {
  const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: "ignore" });
  child.unref();

  return child.pid!;
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

describe("Agent", () => {
  it.live(
    "stops the workers an earlier run left behind, but not a process that got a recorded pid",
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "calder-workers-"));
        const worker = start(["sh", "-c", "sleep 60; :", "worker", "0123456789abcdef"]);
        const other = start(["sleep", "60"]);
        writeFileSync(join(dir, "0123456789abcdef"), String(worker));
        writeFileSync(join(dir, "fedcba9876543210"), String(other));

        yield* Agent.stopLeftovers(dir);
        expect(alive(worker)).toBe(false);
        expect(alive(other)).toBe(true);
        expect(readdirSync(dir)).toEqual([]);
        process.kill(other);
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it("takes the pools it is told to, where the host's groups can't say, as on macOS", () => {
    const groups =
      (...pools: ReadonlyArray<string>) =>
      (pool: string) =>
        pools.includes(pool);

    expect(
      Agent.poolsOf({ units: "/run/jobs", sandbox: null, pools: ["pr", "trusted"] }, groups()),
    ).toEqual(["pr", "trusted"]);
    expect(
      Agent.poolsOf({ units: "/run/jobs", sandbox: null, pools: null }, groups("pr", "trusted")),
    ).toEqual(["pr", "trusted"]);
    expect(Agent.poolsOf({ units: "/run/jobs", sandbox: null, pools: null }, groups())).toContain(
      "--units needs",
    );
    expect(Agent.poolsOf({ units: null, sandbox: null, pools: null }, groups("pr"))).toEqual([
      "trusted",
    ]);
    expect(
      Agent.poolsOf({ units: null, sandbox: null, pools: ["pr", "trusted"] }, groups()),
    ).toContain("need --units");
    expect(
      Agent.poolsOf({ units: null, sandbox: null, pools: ["default-branch"] }, groups()),
    ).toContain("need --units");
    // m1 runs both trusted pools' jobs as Hauke, so it takes the default branch's only.
    const m1 = { units: "/run/jobs", sandbox: "calder-job" };
    expect(Agent.poolsOf({ ...m1, pools: ["pr", "default-branch"] }, groups())).toEqual([
      "pr",
      "default-branch",
    ]);
    // Its start script from before, which a Calder that knows the pool must not run.
    expect(Agent.poolsOf({ ...m1, pools: ["pr", "trusted"] }, groups())).toContain(
      "take default-branch instead of trusted",
    );
    expect(Agent.poolsOf({ ...m1, pools: null }, groups("pr", "trusted"))).toContain(
      "take default-branch instead of trusted",
    );
  });

  it("records a worker's pid after the directory was removed", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "calder-workers-")), ".workers");
    Agent.recordPid(dir, "0123456789abcdef", 42);
    rmSync(dir, { recursive: true });
    Agent.recordPid(dir, "fedcba9876543210", 43);
    expect(readFileSync(join(dir, "fedcba9876543210"), "utf8")).toBe("43");
  });

  it.live(
    "reads why the host admits no job from its admission command's status, and admits on anything else",
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "calder-admission-"));

        const admission = (body: string) => {
          const path = join(dir, `admission-${readdirSync(dir).length}`);
          writeFileSync(path, `#!/bin/sh\n[ "$1" = status ] || exit 2\n${body}\n`, { mode: 0o755 });

          return path;
        };

        expect(
          yield* Agent.refusal(
            admission(
              `echo '{"free_bytes": 1, "blocked_reasons": ["AC power unavailable", "1.0 GiB free, below the 30 GiB floor"]}'`,
            ),
          ),
        ).toBe("AC power unavailable; 1.0 GiB free, below the 30 GiB floor");
        expect(yield* Agent.refusal(admission(`echo '{"blocked_reasons": []}'`))).toBeNull();
        expect(yield* Agent.refusal(admission("echo not json"))).toBeNull();
        expect(
          yield* Agent.refusal(admission(`echo '{"blocked_reasons": ["paused"]}'; exit 1`)),
        ).toBeNull();
        expect(yield* Agent.refusal(join(dir, "missing"))).toBeNull();
        rmSync(dir, { recursive: true, force: true });
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it("uses one disk sample for both build thresholds and skips it when disabled", () => {
    const GiB = 1024 ** 3;
    const floor = 50 * GiB;
    const lower = 15 * GiB;
    const open = { refusingBuilds: null, allowsReservedBuilds: false };
    let reads = 0;

    const sample = (min: number | null, reserved: number | null, free: number | null) => {
      const before = reads;

      const result = Agent.buildDiskState(min, reserved, "/nix/store", () => {
        reads++;

        return free;
      });

      expect(reads - before).toBe(min !== null && min > 0 ? 1 : 0);

      return result;
    };

    for (const disabled of [null, 0, -1]) expect(sample(disabled, lower, 0)).toEqual(open);

    for (const available of [null, floor, 60 * GiB])
      expect(sample(floor, lower, available)).toEqual(open);

    const reason = "20.0 GiB free on /nix/store, below the 50.0 GiB floor";

    for (const reserved of [null, floor, 60 * GiB])
      expect(sample(floor, reserved, 20 * GiB)).toEqual({
        refusingBuilds: reason,
        allowsReservedBuilds: false,
      });

    expect(sample(floor, lower, 20 * GiB)).toEqual({
      refusingBuilds: reason,
      allowsReservedBuilds: true,
    });
    expect(sample(floor, lower, lower).allowsReservedBuilds).toBe(true);
    expect(sample(floor, lower, lower - 1)).toEqual({
      refusingBuilds: expect.stringContaining("15.0 GiB reserved floor"),
      allowsReservedBuilds: false,
    });
  });

  it("reads available disk on a real filesystem and admits when it cannot read it", () => {
    const dir = tmpdir();
    expect(Agent.freeDisk(dir)).toBeGreaterThan(0);
    expect(Agent.buildDiskState(1, null, dir).refusingBuilds).toBeNull();
    expect(Agent.buildDiskState(Number.MAX_SAFE_INTEGER, null, dir).refusingBuilds).toContain(
      `free on ${dir}, below`,
    );
    expect(
      Agent.buildDiskState(1, null, "/nonexistent/calder-disk-check").refusingBuilds,
    ).toBeNull();
  });

  it("defaults refusingBuilds and allowsReservedBuilds safely for rolling upgrades", () => {
    const work = decodeWork({
      token: "t",
      name: "tower",
      platform: "x86_64-linux",
      slots: 2,
      running: [],
      build: "b",
      compatibility: 10,
    });

    expect(work.refusingBuilds).toBeNull();
    expect(work.allowsReservedBuilds).toBe(false);

    const offer = decodeOffer({
      token: "t",
      name: "tower",
      slots: 2,
      refusingBuilds: "20.0 GiB free on /nix/store, below the 50.0 GiB floor",
    });

    expect(offer.refusingBuilds).toBe("20.0 GiB free on /nix/store, below the 50.0 GiB floor");
    expect(offer.allowsReservedBuilds).toBe(false);

    // Older controllers without allowsReservedBuilds ignore the extra field and still see refusingBuilds.
    const olderOfferSchema = Schema.Struct({
      token: Schema.String,
      name: Schema.String,
      slots: Schema.Number,
      refusingBuilds: Schema.NullOr(Schema.String).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed<string | null>(null)),
      ),
    });

    const olderDecoded = Schema.decodeUnknownSync(olderOfferSchema)({
      token: "t",
      name: "dev-hauke-tasks",
      slots: 2,
      refusingBuilds: "20.0 GiB free on /nix/store, below the 50.0 GiB floor",
      allowsReservedBuilds: true,
    });

    expect(olderDecoded.refusingBuilds).toBe(
      "20.0 GiB free on /nix/store, below the 50.0 GiB floor",
    );

    const overview = decodeOverview({
      seq: 1,
      host: "srv-2",
      projects: [],
      active: [],
      recent: [],
      slots: { tasks: 0, tasksMax: 2, builds: 0, buildsMax: 2 },
      agents: [
        {
          name: "tower",
          platform: "x86_64-linux",
          slots: 2,
          running: 0,
          connected: true,
          build: "b",
          compatibility: 10,
          current: true,
        },
      ],
    });

    expect(overview.agents[0]?.refusingBuilds).toBeNull();
  });

  it("says what its jobs hold to controllers that know it, and its host's memory to all", () => {
    const room = { free: 6e9, pressure: 1.5, held: { a: 3e9 } };
    const offer = { token: "t", name: "dev-hauke-tasks", slots: 4 };

    expect(decodeOffer({ ...offer, room }).room).toEqual(room);

    // An agent from before `held`: the controller then counts each job's whole reservation.
    expect(decodeOffer({ ...offer, room: { free: 6e9, pressure: 1.5 } }).room).toEqual({
      free: 6e9,
      pressure: 1.5,
    });

    // A controller from before `held` drops it and still reads the rest.
    const olderRoom = Schema.Struct({ free: Schema.Number, pressure: Schema.Number });
    expect(Schema.decodeSync(olderRoom)(room)).toEqual({ free: 6e9, pressure: 1.5 });
  });

  /** A job's cgroup directory that holds `anon` bytes, `lazy` of them given back with MADV_FREE, and `cache`. */
  const cgroup = (dir: string, anon: number, lazy = 0, cache = 0) => {
    writeFileSync(join(dir, "memory.current"), `${anon + cache + 50}\n`);
    // The kernel keeps MADV_FREE pages in `anon` but on the inactive file list, and `file` knows none of them.
    writeFileSync(
      join(dir, "memory.stat"),
      `anon ${anon}\nfile ${cache}\nshmem 0\ninactive_file ${lazy + cache}\nactive_file 0\nslab_reclaimable 50\n`,
    );
  };

  const live = { free: 6000, pressure: 0 };

  it("says of each job only what MemAvailable no longer counts, and nothing of one it can't read", () => {
    const dir = mkdtempSync(join(tmpdir(), "calder-held-"));
    cgroup(dir, 2400, 400, 1500);

    const jobs = new Map([
      ["a", dir],
      ["ended", join(dir, "gone")],
    ]);

    expect(Agent.roomOf(jobs, () => live)).toEqual({ ...live, held: { a: 2000 } });
    expect(Agent.roomOf(jobs, () => null)).toBeNull();
  });

  it("says the less a job held before and after it read the host's memory", () => {
    const dir = mkdtempSync(join(tmpdir(), "calder-held-"));
    const jobs = new Map([["a", dir]]);

    const during = (before: number, after: number) => {
      cgroup(dir, before);

      return Agent.roomOf(jobs, () => {
        cgroup(dir, after);

        return live;
      })?.held;
    };

    // What it gave back is in the free memory already; what it took may not be gone from it yet.
    expect(during(4000, 1000)).toEqual({ a: 1000 });
    expect(during(1000, 4000)).toEqual({ a: 1000 });

    cgroup(dir, 4000);
    expect(
      Agent.roomOf(jobs, () => {
        rmSync(dir, { recursive: true });

        return live;
      })?.held,
    ).toEqual({});
  });
});
