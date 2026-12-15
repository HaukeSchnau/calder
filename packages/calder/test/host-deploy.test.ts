import { BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Exec from "#/Exec.ts";
import type { ApplyJob, JobResult } from "#/Protocol.ts";
import * as Values from "#/Values.ts";
import { Job } from "#/worker/Client.ts";
import * as Deploy from "#/worker/Deploy.ts";

const old = `/nix/store/${"a".repeat(32)}-nixos-system-tower-old`;
const next = `/nix/store/${"b".repeat(32)}-nixos-system-tower-new`;

/**
 * The tower with a real switch command, a script that points the host's link at the system it gets, says
 * so, and exits with the code `codes` names for that system: 4 says two units failed, as NixOS's switch
 * does. `active` and `answering` are the units and URLs that pass their probes.
 */
const tower = (options: {
  readonly codes?: Record<string, number>;
  readonly active?: ReadonlyArray<string>;
  readonly answering?: (calls: ReadonlyArray<string>) => ReadonlyArray<string>;
  readonly fence?: number;
  readonly runs?: string;
  readonly realise?: Effect.Effect<void, string>;
  /** Whether the controller answers the worker, by the systems the switch got so far. */
  readonly reaches?: (calls: ReadonlyArray<string>) => boolean;
  /** What an earlier attempt that didn't end recorded: the system it deployed and the one before. */
  readonly pending?: readonly [string, string];
  /** What the system profile names at first, when it isn't what the host runs. */
  readonly profile?: string;
}) => {
  const dir = mkdtempSync(join(tmpdir(), "calder-host-deploy-"));
  const link = join(dir, "current");
  const profile = join(dir, "profile");
  symlinkSync(options.runs ?? old, link);
  symlinkSync(options.profile ?? options.runs ?? old, profile);

  for (const [system, code] of Object.entries(options.codes ?? {}))
    writeFileSync(join(dir, `code-${system.slice(-3)}`), String(code));

  const script = join(dir, "switch");

  writeFileSync(
    script,
    `#!/bin/sh
echo "$1" >> ${dir}/calls
code=$(cat ${dir}/code-$(printf %s "$1" | tail -c 3) 2>/dev/null || echo 0)
# 2 stands for a switch that fails before it changes anything.
if [ "$code" = 2 ]; then exit 2; fi
ln -sfn "$1" ${link}
ln -sfn "$1" ${profile}
echo "activating $1"
if [ "$code" = 4 ]; then echo "warning: the following units failed: backup.service, fleet-links.service" >&2; fi
exit "$code"
`,
  );
  chmodSync(script, 0o755);

  const switched = () => {
    try {
      return readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
    } catch {
      return [];
    }
  };

  // What the switch got, kept once the deploy ended and took its directory with it.
  let kept: ReadonlyArray<string> = [];
  const calls = () => kept;

  if (options.fence !== undefined) writeFileSync(join(dir, "fence"), String(options.fence));

  if (options.pending !== undefined)
    writeFileSync(join(dir, "pending"), options.pending.join("\n"));
  let pendingLeft = false;
  let pendingRecord = "";

  const host: Deploy.Host = {
    name: "tower",
    switch: script,
    running: () => readlinkSync(link),
    profile: () => readlinkSync(profile),
    state: dir,
    realise: () => options.realise ?? Effect.void,
    active: (unit) => Effect.succeed((options.active ?? []).includes(unit)),
    answers: (url) => Effect.succeed((options.answering?.(switched()) ?? []).includes(url)),
    reaches: Effect.sync(() => options.reaches === undefined || options.reaches(switched())),
  };

  const log: Array<string> = [];

  const self = {
    id: "job",
    token: "token",
    remote: { url: "http://controller", workspaces: dir },
    client: {},
    emit: () => Effect.void,
    log: (_stream: string, text: string) => Effect.sync(() => void log.push(text)),
    flush: Effect.void,
  } as unknown as Job["Service"];

  let fenceLeft = "";
  let settledLeft: string | null = null;

  const ran = (effect: Effect.Effect<JobResult, never, Job | Exec.Spawner>) =>
    effect.pipe(
      Effect.provideService(Job, self),
      Effect.provide(BunServices.layer),
      Effect.ensuring(
        Effect.sync(() => {
          kept = switched();
          pendingLeft = existsSync(join(dir, "pending"));
          pendingRecord = pendingLeft ? readFileSync(join(dir, "pending"), "utf8") : "";
          fenceLeft = existsSync(join(dir, "fence"))
            ? readFileSync(join(dir, "fence"), "utf8")
            : "";
          settledLeft = existsSync(join(dir, "settled"))
            ? readFileSync(join(dir, "settled"), "utf8")
            : null;
          rmSync(dir, { recursive: true, force: true });
        }),
      ),
    );

  const deploy = (
    probes: { units?: ReadonlyArray<string>; urls?: ReadonlyArray<string> } = {},
    generation = 9,
  ) =>
    ran(
      Deploy.apply(
        {
          _tag: "Apply",
          host: "tower",
          fence: generation,
          system: next,
          probes: { units: probes.units ?? [], urls: probes.urls ?? [], withinMs: 300 },
          trial: null,
        },
        host,
      ),
    );

  /** A trial of `next` under `fence`, as the host's reconciler starts one. */
  const trial = (fence: number) =>
    ran(
      Deploy.apply(
        {
          _tag: "Apply",
          host: "tower",
          fence,
          system: next,
          probes: { units: [], urls: [], withinMs: 300 },
          trial: { run: "fleet-7", step: "drill-tower" },
        },
        host,
      ),
    );

  return {
    deploy,
    trial,
    calls,
    log,
    /** The host's state directory, where its record of fences is. */
    state: dir,
    pendingLeft: () => pendingLeft,
    /** What the pending record said when the deploy ended. */
    pendingRecord: () => pendingRecord,
    fence: () => fenceLeft,
    settled: () => settledLeft,
    apply: (spec: ApplyJob, on: Deploy.Host = host) => ran(Deploy.apply(spec, on)),
  };
};

const value = (result: JobResult) =>
  result._tag === "Passed"
    ? Values.decode(result.value)
    : result._tag === "Failed"
      ? Values.decode(result.error)
      : result;

describe("a host deploy on the host's agent", () => {
  it.live("switches through the host's command and reports what it ran before and runs now", () =>
    Effect.gen(function* () {
      const t = tower({
        active: ["calder-agent.service"],
        answering: () => ["https://ci.test/health"],
      });

      const result = yield* t.deploy({
        units: ["calder-agent.service"],
        urls: ["https://ci.test/health"],
      });

      expect(result._tag).toBe("Passed");
      expect(value(result)).toMatchObject({
        host: "tower",
        previous: old,
        current: next,
        healthy: true,
        failedUnits: [],
      });
      expect(t.calls()).toEqual([next]);
      expect(t.fence()).toBe("9");
      expect(t.log).toContain(`activating ${next}`);
    }),
  );

  it.live("reports units the switch left failed that no probe names, and keeps the switch", () =>
    Effect.gen(function* () {
      const t = tower({ codes: { [next]: 4 }, active: ["fleet-links.service"] });
      const result = yield* t.deploy();

      expect(result._tag).toBe("Passed");
      expect(value(result)).toMatchObject({
        current: next,
        failedUnits: ["backup.service", "fleet-links.service"],
      });
      expect(t.calls()).toEqual([next]);
    }),
  );

  it.live("goes back to the system it ran when a probe still fails at its deadline", () =>
    Effect.gen(function* () {
      // The controller's /health answers only while the host runs the old system.
      const t = tower({
        answering: (calls) => (calls.at(-1) === next ? [] : ["https://ci.test/health"]),
      });

      const result = yield* t.deploy({ urls: ["https://ci.test/health"] });

      expect(result._tag).toBe("Failed");
      expect(value(result)).toMatchObject({
        reason: "https://ci.test/health doesn't answer 2xx",
        previous: old,
        current: old,
        rolledBack: true,
      });
      expect(t.calls()).toEqual([next, old]);
    }),
  );

  it.live("goes back when the switch fails, but not for a unit it left failed", () =>
    Effect.gen(function* () {
      const t = tower({ codes: { [next]: 1 } });
      const result = yield* t.deploy();

      expect(value(result)).toMatchObject({
        reason: "the switch exited with 1",
        current: old,
        rolledBack: true,
      });
      expect(t.calls()).toEqual([next, old]);
    }),
  );

  it.live("doesn't go back from a switch that failed before the host left its system", () =>
    Effect.gen(function* () {
      const t = tower({ codes: { [next]: 2 } });
      const result = yield* t.deploy();

      expect(value(result)).toMatchObject({
        reason: "the switch exited with 2",
        current: old,
        rolledBack: false,
      });
      expect(t.calls()).toEqual([next]);
      expect(t.pendingLeft()).toBe(false);
    }),
  );

  it.live("says so when going back fails too", () =>
    Effect.gen(function* () {
      const t = tower({ codes: { [next]: 1, [old]: 1 } });
      const result = yield* t.deploy();

      expect(value(result)).toMatchObject({
        reason: "the switch exited with 1; going back exited with 1",
        rolledBack: false,
      });
    }),
  );

  it.live("only probes a host that already runs the system", () =>
    Effect.gen(function* () {
      const t = tower({ runs: next, active: [] });
      const result = yield* t.deploy({ units: ["calder-agent.service"] });

      expect(value(result)).toMatchObject({
        reason: "calder-agent.service isn't active",
        rolledBack: false,
      });
      expect(t.calls()).toEqual([]);
    }),
  );

  it.live(
    "switches a host that runs the system while its profile names another, as a reboot would undo",
    () =>
      Effect.gen(function* () {
        const t = tower({ runs: next, profile: old });
        const result = yield* t.deploy();

        expect(value(result)).toMatchObject({ current: next, healthy: true });
        expect(t.calls()).toEqual([next]);
      }),
  );

  it.live(
    "doesn't go back over a newer deploy that took the host since, as after it outlived its apply",
    () =>
      Effect.gen(function* () {
        let state = "";

        // The probe after the switch fails, and meanwhile a newer generation's worker recorded its fence.
        const t = tower({
          answering: () => {
            writeFileSync(join(state, "fence"), "12");

            return [];
          },
        });

        state = t.state;

        const result = yield* t.deploy({ urls: ["https://ci.test/health"] });

        expect(value(result)).toMatchObject({
          reason:
            "https://ci.test/health doesn't answer 2xx; a newer deploy of tower (fence 12) took it since, so it doesn't go back",
          rolledBack: false,
        });
        expect(t.calls()).toEqual([next]);
      }),
  );

  it.live("doesn't switch once a newer deploy took the host while it realised the system", () =>
    Effect.gen(function* () {
      let state = "";
      const t = tower({ realise: Effect.sync(() => writeFileSync(join(state, "fence"), "12")) });
      state = t.state;

      expect(yield* t.deploy()).toEqual({
        _tag: "Died",
        message: "a newer deploy of tower (fence 12) took it since, so it doesn't switch",
      });
      expect(t.calls()).toEqual([]);
    }),
  );

  it.live("switches over a record that holds no fence a deploy could have written", () =>
    Effect.gen(function* () {
      for (const record of ["Infinity", "not a fence"]) {
        const t = tower({});
        writeFileSync(join(t.state, "fence"), record);

        expect((yield* t.deploy())._tag).toBe("Passed");
        expect(t.calls()).toEqual([next]);
        expect(t.fence()).toBe("9");
      }
    }),
  );

  it.live("refuses a generation older than the newest the host deployed with", () =>
    Effect.gen(function* () {
      const t = tower({ fence: 10 });
      const result = yield* t.deploy({}, 9);

      expect(result).toEqual({
        _tag: "Died",
        message: "tower deployed with fence 10 already, newer than 9",
      });
      expect(t.calls()).toEqual([]);
    }),
  );

  it.live(
    "takes the fence the host deployed with again, so a trial under it leaves it as it was",
    () =>
      Effect.gen(function* () {
        const t = tower({ fence: 10 });
        const result = yield* t.trial(10);

        expect(result._tag).toBe("Passed");
        expect(t.calls()).toEqual([next]);
        expect(t.fence()).toBe("10");
        expect(t.log).toContain(`a trial of ${next} under tower's fence 10`);
      }),
  );

  it.live(
    "never writes its fence for a trial, so the host refuses none of its later generations",
    () =>
      Effect.gen(function* () {
        const t = tower({ fence: 10 });

        expect((yield* t.trial(12))._tag).toBe("Passed");
        expect(t.fence()).toBe("10");
      }),
  );

  it.live("takes the same generation again, as when its apply runs again after it died", () =>
    Effect.gen(function* () {
      const t = tower({ fence: 9 });

      expect((yield* t.deploy({}, 9))._tag).toBe("Passed");
      expect(t.calls()).toEqual([next]);
    }),
  );

  it.live("refuses a trial under a fence older than the host's", () =>
    Effect.gen(function* () {
      const t = tower({ fence: 11 });

      expect(yield* t.trial(10)).toEqual({
        _tag: "Died",
        message: "tower deployed with fence 11 already, newer than 10",
      });
      expect(t.calls()).toEqual([]);
      expect(t.fence()).toBe("11");
    }),
  );

  it.live("dies without switching when the system can't be realised", () =>
    Effect.gen(function* () {
      const t = tower({ realise: Effect.fail("unable to download") });
      const result = yield* t.deploy();

      expect(result).toEqual({
        _tag: "Died",
        message: `${next} couldn't be realised from the binary cache: unable to download`,
      });
      expect(t.calls()).toEqual([]);
    }),
  );
});

describe("a host deploy that loses the controller or an earlier attempt", () => {
  it.live(
    "goes back when the controller doesn't answer after the switch, as deploy-rs did for SSH",
    () =>
      Effect.gen(function* () {
        const t = tower({ reaches: (calls) => calls.at(-1) !== next });
        const result = yield* t.deploy();

        expect(value(result)).toMatchObject({
          reason: "the controller doesn't answer",
          current: old,
          rolledBack: true,
        });
        expect(t.calls()).toEqual([next, old]);
      }),
  );

  it.live(
    "goes back to what an earlier attempt switched from, though the host runs the system",
    () =>
      Effect.gen(function* () {
        const before = `/nix/store/${"f".repeat(32)}-nixos-system-tower-fst`;
        const t = tower({ runs: next, pending: [next, before], active: [] });
        const result = yield* t.deploy({ units: ["calder-agent.service"] });

        expect(value(result)).toMatchObject({
          previous: before,
          current: before,
          rolledBack: true,
        });
        expect(t.calls()).toEqual([next, before]);
        expect(t.pendingLeft()).toBe(false);
      }),
  );

  it.live("ignores a record of systems the host runs neither of, as after a deploy by hand", () =>
    Effect.gen(function* () {
      const a = `/nix/store/${"g".repeat(32)}-nixos-system-tower-aaa`;
      const b = `/nix/store/${"h".repeat(32)}-nixos-system-tower-bbb`;
      const t = tower({ pending: [a, b], reaches: (calls) => calls.at(-1) !== next });
      const result = yield* t.deploy();

      expect(value(result)).toMatchObject({ previous: old, current: old, rolledBack: true });
      expect(t.calls()).toEqual([next, old]);
    }),
  );

  it.live("keeps the record while going back failed, and drops it once a deploy stands", () =>
    Effect.gen(function* () {
      const failing = tower({ codes: { [next]: 1, [old]: 1 } });
      yield* failing.deploy();
      expect(failing.pendingLeft()).toBe(true);

      const passing = tower({});
      expect((yield* passing.deploy())._tag).toBe("Passed");
      expect(passing.pendingLeft()).toBe(false);
    }),
  );
});

describe("a host's record of the switches that ended", () => {
  it.live("names the job of each that ended, whatever came of it", () =>
    Effect.gen(function* () {
      const passed = tower({});
      expect((yield* passed.deploy())._tag).toBe("Passed");
      expect(passed.settled()).toBe("job\n");

      const back = tower({
        answering: (calls) => (calls.at(-1) === next ? [] : ["https://ci.test/up"]),
      });

      expect((yield* back.deploy({ urls: ["https://ci.test/up"] }))._tag).toBe("Failed");
      expect(back.calls()).toEqual([next, old]);
      expect(back.settled()).toBe("job\n");

      const already = tower({ runs: next });
      expect((yield* already.deploy())._tag).toBe("Passed");
      expect(already.calls()).toEqual([]);
      expect(already.settled()).toBe("job\n");

      const unrealised = tower({ realise: Effect.fail("not in the cache") });
      expect((yield* unrealised.deploy())._tag).toBe("Died");
      expect(unrealised.settled()).toBe("job\n");

      const drill = tower({});
      expect((yield* drill.trial(9))._tag).toBe("Passed");
      expect(drill.settled()).toBe("job\n");
    }),
  );

  it.live(
    "adds its job after those that ended before, so a straggler leaves its replacement named",
    () =>
      Effect.gen(function* () {
        const straggler = tower({ fence: 10 });
        writeFileSync(join(straggler.state, "settled"), "job-newer\n");

        expect((yield* straggler.deploy())._tag).toBe("Died");
        expect(straggler.settled()).toBe("job-newer\njob\n");
      }),
  );

  it.live("names its job in the record it leaves to go back to when going back failed", () =>
    Effect.gen(function* () {
      const t = tower({ codes: { [next]: 1, [old]: 1 } });
      expect((yield* t.deploy())._tag).toBe("Failed");
      expect(t.pendingRecord()).toBe(`${next}\n${old}\njob`);
      expect(t.settled()).toBe("job\n");
    }),
  );

  it.live(
    "drops a record of systems the host runs neither of once it finds the host runs its system",
    () =>
      Effect.gen(function* () {
        const stale = `/nix/store/${"c".repeat(32)}-nixos-system-tower-stale`;
        const t = tower({ runs: next, pending: [stale, old] });
        expect((yield* t.deploy())._tag).toBe("Passed");
        expect(t.calls()).toEqual([]);
        expect(t.pendingLeft()).toBe(false);
      }),
  );

  it.live("keeps the record of the host its agent deploys, not a job's for another", () =>
    Effect.gen(function* () {
      const t = tower({});

      const result = yield* t.apply({
        _tag: "Apply",
        host: "mbp",
        fence: 9,
        system: next,
        probes: { units: [], urls: [], withinMs: 300 },
        trial: null,
      });

      expect(result._tag).toBe("Died");
      expect(t.settled()).toBeNull();
    }),
  );
});

describe("failedUnits", () => {
  it("reads the units switch-to-configuration says failed", () => {
    expect(Deploy.failedUnits("warning: the following units failed: a.service, b.timer")).toEqual([
      "a.service",
      "b.timer",
    ]);
    expect(Deploy.failedUnits("activating the configuration...")).toEqual([]);
  });
});
