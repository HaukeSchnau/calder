import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Cli from "#/Cli.ts";
import * as Hosts from "#/controller/Hosts.ts";
import type { HostSystem, JobResult } from "#/Protocol.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const sys = (n: number) => `/nix/store/${String(n).repeat(32)}-nixos-system-tower`;

const want: Hosts.Desired = {
  host: "tower",
  generation: 7,
  system: sys(1),
  probes: { units: [], urls: [], withinMs: 1000 },
  run: "fleet-1",
  number: 1,
  step: "deploy-tower",
  at: 1_000,
  driftBefore: null,
};

// As JSON, the way the controller reads a worker's result back: this file never makes a Deployed first.
const passed = (current: string, previous = ""): JobResult => ({
  _tag: "Passed",
  value: {
    $calder: "@calder-ci/core/Deployed",
    value: {
      _tag: "Deployed",
      host: "tower",
      previous,
      current,
      healthy: true,
      failedUnits: [],
    },
  },
  outputs: {},
  key: null,
});

const failed = (current: string, rolledBack: boolean): JobResult => ({
  _tag: "Failed",
  error: {
    $calder: "@calder-ci/core/DeployFailed",
    value: {
      _tag: "DeployFailed",
      host: "tower",
      previous: current,
      current,
      reason: "a probe failed",
      rolledBack,
    },
  },
  tag: "DeployFailed",
  message: "a probe failed",
  key: null,
  outputs: {},
});

const switched = (
  id: number,
  fields: Partial<Hosts.Switch> & Pick<Hosts.Switch, "status" | "result">,
): Hosts.Switch => ({
  id,
  job: `job-${id}`,
  records: true,
  kind: "apply",
  generation: 7,
  system: sys(1),
  reason: "",
  run: "fleet-1",
  step: "deploy-tower",
  startedAt: id * 10_000,
  endedAt: fields.status === "applying" ? null : id * 10_000 + 5_000,
  driftBefore: null,
  driftFor: fields.kind === "trial" ? 7 : null,
  agentWent: false,
  ...fields,
});

const applied = switched(2, { status: "applied", result: passed(sys(1)) });

const kept = (
  running: string,
  record: { readonly pending?: boolean; readonly settled?: ReadonlyArray<string> } = {},
  desiredAt: number | null = null,
): Hosts.Kept => {
  const system: HostSystem = { running, profile: running, ...record };

  return { host: "tower", agent: "tower", system, reportedAt: 90_000, desiredAt };
};

/** A drill's trial of sys(9) after the apply, as switch 3, which found the host on sys(1). */
const trial = (fields: Partial<Hosts.Switch> = {}) =>
  switched(3, {
    kind: "trial",
    system: sys(9),
    status: "applied",
    result: passed(sys(9), sys(1)),
    run: "fleet-2",
    step: "drill-tower",
    ...fields,
  });

describe("a host's drift", () => {
  it("is none while a reading from before the newest switch ended, however late, shows another system", () => {
    expect(
      Hosts.driftSince(want, [applied], kept(sys(2), { pending: false, settled: ["job-1"] })),
    ).toBeNull();
    expect(
      Hosts.driftSince(want, [applied], kept(sys(2), { pending: true, settled: ["job-1"] })),
    ).toBeNull();
    expect(
      Hosts.driftSince(want, [applied], kept(sys(2), { pending: true, settled: ["job-2"] })),
    ).toBeNull();
  });

  it("shows a system changed after the newest switch ended, from when the host last ran what it should", () => {
    // The agent's last report of the host on its system came while the controller's clock stood an hour
    // behind the apply's end: no clock orders the reading, and the apply's end bounds the start.
    const after = kept(
      sys(2),
      { pending: false, settled: ["job-2"] },
      applied.endedAt! - 3_600_000,
    );

    expect(Hosts.driftSince(want, [applied], after)).toBe(applied.endedAt);

    expect(
      Hosts.driftSince(
        want,
        [applied],
        kept(sys(2), { pending: false, settled: ["job-2"] }, 80_000),
      ),
    ).toBe(80_000);
  });

  it("shows a system changed after the newest switch ended though a straggler that switch replaced ended after it", () => {
    const straggled = kept(sys(2), { pending: false, settled: ["job-2", "job-1"] }, 80_000);
    expect(Hosts.driftSince(want, [applied], straggled)).toBe(80_000);
  });

  it("keeps its start while the host moves from one wrong system to another", () => {
    const first = kept(sys(2), { pending: false, settled: ["job-2"] }, 80_000);
    const second = kept(sys(3), { pending: false, settled: ["job-2"] }, 80_000);

    expect(Hosts.driftSince(want, [applied], first)).toBe(80_000);
    expect(Hosts.driftSince(want, [applied], second)).toBe(80_000);
  });

  it("is none once the host's reading after the newest switch shows what it should run", () => {
    expect(
      Hosts.driftSince(want, [applied], kept(sys(1), { pending: false, settled: ["job-2"] })),
    ).toBeNull();
  });

  it("is none while a drill's trial runs and its host is brought back, however long that takes", () => {
    expect(
      Hosts.driftSince(
        want,
        [trial({ status: "applying", result: null, endedAt: null }), applied],
        kept(sys(9), { pending: true, settled: ["job-2"] }),
      ),
    ).toBeNull();

    // Read as the trial switched the links: its record from before the trial, its links after (21382).
    expect(
      Hosts.driftSince(
        want,
        [trial({ status: "applying", result: null, endedAt: null }), applied],
        kept(sys(9), { pending: false, settled: ["job-2"] }),
      ),
    ).toBeNull();

    // The trial passed: the host runs its system until the reconciler applies the generation again. The
    // host's record names the apply before the trial too.
    const left = kept(sys(9), { pending: false, settled: ["job-2", "job-3"] }, 21_000);
    expect(Hosts.driftSince(want, [trial(), applied], left)).toBeNull();

    // Bringing it back has run for 31 minutes.
    const back = switched(4, { status: "applying", result: null, startedAt: 40_000 });
    expect(Hosts.driftSince({ ...want, at: 0 }, [back, trial(), applied], left)).toBeNull();

    const brought = switched(4, { status: "applied", result: passed(sys(1)) });
    expect(
      Hosts.driftSince(
        want,
        [brought, trial(), applied],
        kept(sys(1), { pending: false, settled: ["job-2", "job-3", "job-4"] }),
      ),
    ).toBeNull();
  });

  it("keeps the drift a hand switch started before a drill while its trial runs and the host is brought back", () => {
    // Switched by hand to sys(5) at 27_000, after the apply ended, which the trial stored as it was placed
    // (CodeRabbit 21373).
    const running = trial({ status: "applying", result: null, endedAt: null, driftBefore: 27_000 });

    // A reading with the trial's switch under way, and one the agent took as the trial switched the links,
    // its record from before and its links after (CodeRabbit 21382, 21383).
    const pending = kept(sys(5), { pending: true, settled: ["job-2"] }, 27_000);
    const crossed = kept(sys(9), { pending: false, settled: ["job-2"] }, 27_000);

    for (const reading of [pending, crossed, undefined])
      expect(Hosts.driftSince(want, [running, applied], reading)).toBe(27_000);

    const found = trial({ result: passed(sys(9), sys(5)), driftBefore: 27_000 });
    const after = kept(sys(9), { pending: false, settled: ["job-2", "job-3"] }, 27_000);
    expect(Hosts.driftSince(want, [found, applied], after)).toBe(27_000);

    const back = switched(4, { status: "applying", result: null, startedAt: 40_000 });
    expect(Hosts.driftSince(want, [back, found, applied], after)).toBe(27_000);

    const brought = switched(4, { status: "applied", result: passed(sys(1)) });
    expect(Hosts.driftSince(want, [brought, found, applied], undefined)).toBeNull();
  });

  it("keeps the drift of a host that boots something else through a drill", () => {
    // Its profile named sys(4) as the trial was placed; the trial's result names only what ran (21381).
    const boots: Hosts.Kept = {
      ...kept(sys(1)),
      system: { running: sys(1), profile: sys(4), pending: false, settled: ["job-2"] },
    };

    const before = Hosts.driftSince(want, [applied], boots);
    expect(before).toBe(applied.endedAt);

    const placed = trial({ driftBefore: before });
    const after = kept(sys(9), { pending: false, settled: ["job-2", "job-3"] });
    expect(Hosts.driftSince(want, [placed, applied], after)).toBe(applied.endedAt);
  });

  it("keeps the drift that began before a drill whose host wasn't brought back", () => {
    const placed = trial({ result: passed(sys(9), sys(5)), driftBefore: 27_000 });
    const stayed = switched(4, { status: "failed", result: failed(sys(9), true) });
    expect(Hosts.driftSince(want, [stayed, placed, applied], undefined)).toBe(27_000);
  });

  it("counts a drill whose host wasn't brought back as drifting since its trial started", () => {
    const stayed = switched(4, { status: "failed", result: failed(sys(9), true) });
    expect(Hosts.driftSince(want, [stayed, trial(), applied], undefined)).toBe(trial().startedAt);

    const lost = switched(4, { status: "died", reason: "the agent lost its worker", result: null });
    expect(Hosts.driftSince(want, [lost, trial(), applied], undefined)).toBe(trial().startedAt);
  });

  it("takes what a drill's trial stored only while no newer generation was promoted", () => {
    // The trial found the host on generation 7's system, and generation 8 was promoted while it held the host
    // (CodeRabbit 21419): the host never ran 8.
    const newer = { ...want, generation: 8, system: sys(3), at: 50_000 };
    const running = trial({ status: "applying", result: null, endedAt: null });
    const during = kept(sys(1), { pending: true, settled: ["job-2"] });
    expect(Hosts.driftSince(want, [running, applied], during)).toBeNull();
    expect(Hosts.driftSince(newer, [running, applied], during)).toBe(50_000);

    const after = kept(sys(9), { pending: false, settled: ["job-2", "job-3"] });
    expect(Hosts.driftSince(newer, [trial(), applied], after)).toBe(50_000);
  });

  it("takes a trial placed before 0044 as having found what the switches before its drill say", () => {
    // Its controller stored nothing, and the agents of then kept no record (V23 F1, CodeRabbit 21419).
    const legacy = (fields: Partial<Hosts.Switch> = {}) => trial({ driftFor: null, ...fields });
    const after = kept(sys(9), { pending: false, settled: ["job-2", "job-3"] });
    expect(Hosts.driftSince(want, [legacy(), applied], after)).toBeNull();

    // An apply of the generation died before the drill: the host counted as drifting from its start.
    const died = switched(3, { status: "died", reason: "the agent lost its worker", result: null });

    const drilled = legacy({
      id: 4,
      job: "job-4",
      startedAt: 40_000,
      status: "applying",
      endedAt: null,
    });

    expect(Hosts.driftSince(want, [died, applied], undefined)).toBe(died.startedAt);
    expect(Hosts.driftSince(want, [drilled, died, applied], undefined)).toBe(died.startedAt);

    // A newer generation was promoted before or during the drill.
    const newer = { ...want, generation: 8, system: sys(3), at: 35_000 };
    expect(Hosts.driftSince(newer, [legacy(), applied], after)).toBe(35_000);
  });

  it("keeps the drill rule on a host where only an older generation's apply failed", () => {
    // Generation 6 failed there; generation 7 applied, so its reconciler brings the host back after the drill
    // (V23 F2).
    const older = switched(1, {
      generation: 6,
      system: sys(2),
      status: "failed",
      result: failed(sys(1), true),
    });

    const after = kept(sys(9), { pending: false, settled: ["job-2", "job-3"] });
    expect(Hosts.driftSince(want, [trial(), applied, older], after)).toBeNull();
  });

  it("starts at the trial that began the current departure, not one the host came back from before", () => {
    // A applied; trial B; applying A again failed and went back to B, so the reconciler brings nothing back
    // any more; a trial of A put the host back on A; then a trial of C (CodeRabbit 21355). Each trial holds
    // the drift the controller stored as its agent took it.
    const b = switched(3, {
      kind: "trial",
      system: sys(5),
      status: "applied",
      result: passed(sys(5)),
      driftBefore: Hosts.driftSince(want, [applied], undefined),
    });

    const again = switched(4, { status: "failed", result: failed(sys(5), true) });

    const a = switched(5, {
      kind: "trial",
      system: sys(1),
      status: "applied",
      result: passed(sys(1)),
      driftBefore: Hosts.driftSince(want, [again, b, applied], undefined),
    });

    const c = switched(6, {
      kind: "trial",
      system: sys(6),
      status: "applied",
      result: passed(sys(6)),
      driftBefore: Hosts.driftSince(want, [a, again, b, applied], undefined),
    });

    expect([a.driftBefore, c.driftBefore]).toEqual([b.startedAt, null]);
    expect(Hosts.driftSince(want, [c, a, again, b, applied], undefined)).toBe(c.startedAt);
    expect(
      Hosts.driftSince(
        want,
        [c, a, again, b, applied],
        kept(sys(6), { pending: false, settled: ["job-6"] }),
      ),
    ).toBe(c.startedAt);
    expect(Hosts.driftSince(want, [a, again, b, applied], undefined)).toBeNull();
  });

  it("takes a trial that put the host back on what it should run as the end of a departure, not one", () => {
    // A applied; trial B; bringing A back died; a trial of A put the host on A; a trial of C is under way.
    const b = switched(3, {
      kind: "trial",
      system: sys(5),
      status: "applied",
      result: passed(sys(5)),
      driftBefore: Hosts.driftSince(want, [applied], undefined),
    });

    const died = switched(4, { status: "died", reason: "the agent lost its worker", result: null });

    const a = switched(5, {
      kind: "trial",
      system: sys(1),
      status: "applied",
      result: passed(sys(1)),
      driftBefore: Hosts.driftSince(want, [died, b, applied], undefined),
    });

    const c = switched(6, {
      kind: "trial",
      system: sys(6),
      status: "applied",
      result: passed(sys(6)),
      driftBefore: Hosts.driftSince(want, [a, died, b, applied], undefined),
    });

    // The trial of A was placed while the host drifted since B, and found it back on A once it ended.
    expect([a.driftBefore, c.driftBefore]).toEqual([b.startedAt, null]);
    expect(Hosts.driftSince(want, [c, a, died, b, applied], undefined)).toBeNull();
  });

  it("counts a drill on a host its generation failed on as drifting, since nothing brings it back", () => {
    const again = switched(4, { status: "failed", result: failed(sys(1), true) });

    const after = switched(5, {
      kind: "trial",
      system: sys(9),
      status: "applied",
      result: passed(sys(9)),
    });

    expect(Hosts.driftSince(want, [after, again, applied], undefined)).toBe(after.startedAt);
  });

  it("goes by the newest switch that ended while one runs", () => {
    // A trial that went back to what the host should run, and the apply that runs after it.
    const went = trial({ status: "failed", result: failed(sys(1), true) });
    const again = switched(4, { status: "applying", result: null });

    expect(
      Hosts.driftSince(
        want,
        [again, went, applied],
        kept(sys(1), { pending: true, settled: ["job-3"] }),
      ),
    ).toBeNull();
  });

  it("counts a host whose newest switch says nothing as drifting until a reading after it", () => {
    const lost = switched(3, { status: "died", reason: "the agent lost its worker", result: null });
    expect(
      Hosts.driftSince(want, [lost, applied], kept(sys(1), { pending: true, settled: ["job-2"] })),
    ).toBe(lost.startedAt);

    expect(
      Hosts.driftSince(want, [lost, applied], kept(sys(1), { pending: false, settled: ["job-3"] })),
    ).toBeNull();
  });

  it("starts at the promotion for a generation the host never ran", () => {
    const newer = { ...want, generation: 8, system: sys(3), at: 50_000 };

    const back = switched(4, {
      generation: 8,
      system: sys(3),
      status: "failed",
      result: failed(sys(1), true),
    });

    expect(
      Hosts.driftSince(
        newer,
        [back, applied],
        kept(sys(1), { pending: false, settled: ["job-4"] }),
      ),
    ).toBe(50_000);
    expect(Hosts.driftSince(newer, [back, applied], undefined)).toBe(50_000);
    expect(
      Hosts.driftSince(newer, [applied], kept(sys(1), { pending: false, settled: ["job-2"] })),
    ).toBe(50_000);
  });

  it("keeps the start of a drift that began before a newer promotion the host never ran", () => {
    // The host fell behind at 20_000 and was still behind as generation 8 was promoted at 50_000.
    const newer = { ...want, generation: 8, system: sys(3), at: 50_000, driftBefore: 20_000 };

    expect(Hosts.driftSince(newer, [applied], undefined)).toBe(20_000);
    expect(
      Hosts.driftSince(newer, [applied], kept(sys(2), { pending: false, settled: ["job-2"] })),
    ).toBe(20_000);

    // Running what it should ends the drift; leaving it again starts anew from then.
    const caught = switched(8, {
      generation: 8,
      system: sys(3),
      status: "applied",
      result: passed(sys(3)),
    });

    expect(Hosts.driftSince(newer, [caught, applied], undefined)).toBeNull();
    expect(
      Hosts.driftSince(
        newer,
        [caught, applied],
        kept(sys(2), { pending: false, settled: ["job-8"] }),
      ),
    ).toBe(caught.endedAt);
  });

  it("keeps the start through a revert to a system the host left while it was already behind", () => {
    // Behind since generation 8's promotion at 50_000: its apply at 60_000 failed and couldn't go back, so the
    // host runs sys(5). Generation 9 reverts to sys(1), which the host left only at 60_000.
    const broken = switched(6, {
      generation: 8,
      system: sys(3),
      status: "failed",
      result: failed(sys(5), false),
    });

    const revert = { ...want, generation: 9, system: sys(1), at: 90_000, driftBefore: 50_000 };

    expect(Hosts.driftSince(revert, [broken, applied], undefined)).toBe(50_000);
    expect(
      Hosts.driftSince(
        revert,
        [broken, applied],
        kept(sys(5), { pending: false, settled: ["job-6"] }),
      ),
    ).toBe(50_000);
  });

  it("counts a host that boots something else as drifting", () => {
    const boots: Hosts.Kept = {
      ...kept(sys(1), { pending: false, settled: ["job-2"] }),
      system: { running: sys(1), profile: sys(4), pending: false, settled: ["job-2"] },
    };

    expect(Hosts.driftSince(want, [applied], boots)).toBe(applied.endedAt);
    expect(
      Hosts.driftSince(
        want,
        [switched(2, { status: "failed", result: failed(sys(1), false) })],
        undefined,
      ),
    ).toBe(want.at);
  });

  it("goes by the switches' outcomes alone for an agent that sends no record, as one older than this", () => {
    expect(Hosts.driftSince(want, [applied], kept(sys(2)))).toBeNull();
    expect(Hosts.driftSince(want, [], kept(sys(1)))).toBe(want.at);
  });

  it("takes a reading of a host no switch of Calder's ran on yet", () => {
    expect(Hosts.driftSince(want, [], kept(sys(1), { pending: false, settled: [] }))).toBeNull();
    expect(Hosts.driftSince(want, [], kept(sys(2), { pending: false, settled: [] }, 4_000))).toBe(
      4_000,
    );
  });

  it("takes a reading that names no switch only while the newest was taken by an agent that keeps no record", () => {
    // The deploy that installed this Calder ran on the worker before it, which records nothing.
    const installed = { ...applied, records: false };
    expect(
      Hosts.driftSince(want, [installed], kept(sys(1), { pending: false, settled: [] })),
    ).toBeNull();
    expect(
      Hosts.driftSince(want, [installed], kept(sys(2), { pending: false, settled: [] }, 80_000)),
    ).toBe(80_000);

    // Once this Calder's worker took a switch, a reading from before it, however late, says nothing.
    expect(
      Hosts.driftSince(want, [applied, installed], kept(sys(2), { pending: false, settled: [] })),
    ).toBeNull();
  });

  it("is none before any promotion", () => {
    expect(
      Hosts.driftSince(undefined, [applied], kept(sys(2), { pending: false, settled: ["job-2"] })),
    ).toBeNull();
  });
});

describe("a host's row", () => {
  const now = 200_000;

  const row = (driftSince: number | null | undefined) =>
    Cli.wanted(
      {
        host: "tower",
        agent: "tower",
        connected: true,
        leftAt: null,
        running: sys(1),
        profile: sys(1),
        reportedAt: now,
        desired: { generation: 7, system: sys(1), run: "fleet-1", step: "deploy-tower", at: 1_000 },
        ...(driftSince === undefined ? {} : { driftSince }),
      },
      now,
    );

  it("says whether the host runs its newest promotion, since when it hasn't, or what it wants from an older controller", () => {
    expect(row(null)).toBe("runs fleet-1");
    expect(row(now - 180_000)).toBe("behind fleet-1 for 3m");
    expect(row(undefined)).toBe("wants fleet-1");
  });
});
