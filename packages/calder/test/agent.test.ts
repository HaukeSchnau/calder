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

  it("checks free disk against the build floor, recovers when space returns, and admits when unset or unreadable", () => {
    const GiB = 1024 ** 3;
    const floor = 50 * GiB;
    let free: number | null = 20 * GiB;
    const read = () => free;

    expect(Agent.buildDiskRefusal(null, "/nix/store", read)).toBeNull();
    expect(Agent.buildDiskRefusal(0, "/nix/store", read)).toBeNull();
    expect(Agent.buildDiskRefusal(-1, "/nix/store", read)).toBeNull();
    expect(Agent.buildDiskRefusal(floor, "/nix/store", read)).toBe(
      "20.0 GiB free on /nix/store, below the 50.0 GiB floor",
    );

    free = floor;
    expect(Agent.buildDiskRefusal(floor, "/nix/store", read)).toBeNull();

    free = 60 * GiB;
    expect(Agent.buildDiskRefusal(floor, "/nix/store", read)).toBeNull();

    free = null;
    expect(Agent.buildDiskRefusal(floor, "/nix/store", read)).toBeNull();

    const dir = tmpdir();
    const available = Agent.freeDisk(dir);
    expect(available).toEqual(expect.any(Number));
    expect(available!).toBeGreaterThan(0);
    expect(Agent.buildDiskRefusal(1, dir)).toBeNull();
    expect(Agent.buildDiskRefusal(Number.MAX_SAFE_INTEGER, dir)).toContain(`free on ${dir}, below`);
    expect(Agent.freeDisk("/nonexistent/calder-disk-check")).toBeNull();
  });

  it("evaluates buildMinFree and lower reservedBuildMinFree from one filesystem sample", () => {
    const GiB = 1024 ** 3;
    const floor = 50 * GiB;
    const reservedFloor = 15 * GiB;
    let free: number | null = 60 * GiB;
    let reads = 0;

    const read = () => {
      reads++;

      return free;
    };

    // Unset buildMinFree never reads and never sets allowsReservedBuilds.
    expect(Agent.buildDiskState(null, reservedFloor, "/nix/store", read)).toEqual({
      refusingBuilds: null,
      allowsReservedBuilds: false,
    });
    expect(reads).toBe(0);

    // Above both floors: both ordinary and reserved builds run, flag stays false.
    expect(Agent.buildDiskState(floor, reservedFloor, "/nix/store", read)).toEqual({
      refusingBuilds: null,
      allowsReservedBuilds: false,
    });
    expect(reads).toBe(1);

    // Exact buildMinFree boundary admits both.
    free = floor;
    expect(Agent.buildDiskState(floor, reservedFloor, "/nix/store", read)).toEqual({
      refusingBuilds: null,
      allowsReservedBuilds: false,
    });
    expect(reads).toBe(2);

    // Mid-band (between reservedFloor and floor): ordinary builds refused, reserved builds allowed.
    free = 20 * GiB;
    expect(Agent.buildDiskState(floor, reservedFloor, "/nix/store", read)).toEqual({
      refusingBuilds: "20.0 GiB free on /nix/store, below the 50.0 GiB floor",
      allowsReservedBuilds: true,
    });
    expect(reads).toBe(3);

    // Exact reservedFloor boundary still allows reserved builds.
    free = reservedFloor;
    expect(Agent.buildDiskState(floor, reservedFloor, "/nix/store", read)).toEqual({
      refusingBuilds: "15.0 GiB free on /nix/store, below the 50.0 GiB floor",
      allowsReservedBuilds: true,
    });
    expect(reads).toBe(4);

    // Below both floors: ordinary and reserved builds are both refused.
    free = 10 * GiB;
    expect(Agent.buildDiskState(floor, reservedFloor, "/nix/store", read)).toEqual({
      refusingBuilds:
        "10.0 GiB free on /nix/store, below the 50.0 GiB floor (and 15.0 GiB reserved floor)",
      allowsReservedBuilds: false,
    });
    expect(reads).toBe(5);

    // Unspecified or non-lower reservedBuildMinFree behaves identically to #262.
    free = 20 * GiB;
    expect(Agent.buildDiskState(floor, null, "/nix/store", read)).toEqual({
      refusingBuilds: "20.0 GiB free on /nix/store, below the 50.0 GiB floor",
      allowsReservedBuilds: false,
    });
    expect(Agent.buildDiskState(floor, floor, "/nix/store", read)).toEqual({
      refusingBuilds: "20.0 GiB free on /nix/store, below the 50.0 GiB floor",
      allowsReservedBuilds: false,
    });
    expect(Agent.buildDiskState(floor, 60 * GiB, "/nix/store", read)).toEqual({
      refusingBuilds: "20.0 GiB free on /nix/store, below the 50.0 GiB floor",
      allowsReservedBuilds: false,
    });
    expect(reads).toBe(8);

    // Unreadable statfs fails open just as before, from one sample.
    free = null;
    expect(Agent.buildDiskState(floor, reservedFloor, "/nix/store", read)).toEqual({
      refusingBuilds: null,
      allowsReservedBuilds: false,
    });
    expect(reads).toBe(9);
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
});
