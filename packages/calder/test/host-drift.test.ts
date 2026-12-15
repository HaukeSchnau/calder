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
};

// As JSON, the way the controller reads a worker's result back: this file never makes a Deployed first.
const passed = (current: string): JobResult => ({
  _tag: "Passed",
  value: {
    $calder: "@calder-ci/core/Deployed",
    value: {
      _tag: "Deployed",
      host: "tower",
      previous: "",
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
  ...fields,
});

const applied = switched(2, { status: "applied", result: passed(sys(1)) });

const kept = (
  running: string,
  record: { readonly pending?: boolean; readonly settled?: string | null } = {},
  unchangedSince: number | null = null,
): Hosts.Kept => {
  const system: HostSystem = { running, profile: running, ...record };

  return { host: "tower", agent: "tower", system, reportedAt: 90_000, unchangedSince };
};

describe("a host's drift", () => {
  it("is none while a reading from before the newest switch ended, however late, shows another system", () => {
    expect(
      Hosts.driftSince(want, [applied], kept(sys(2), { pending: false, settled: "job-1" })),
    ).toBeNull();
    expect(
      Hosts.driftSince(want, [applied], kept(sys(2), { pending: true, settled: "job-1" })),
    ).toBeNull();
    expect(
      Hosts.driftSince(want, [applied], kept(sys(2), { pending: true, settled: "job-2" })),
    ).toBeNull();
  });

  it("shows a system changed after the newest switch ended, by no clock of the host's or the controller's", () => {
    const after = kept(sys(2), { pending: false, settled: "job-2" }, applied.endedAt! - 3_600_000);
    expect(Hosts.driftSince(want, [applied], after)).toBe(applied.endedAt);

    expect(
      Hosts.driftSince(want, [applied], kept(sys(2), { pending: false, settled: "job-2" }, 80_000)),
    ).toBe(80_000);
  });

  it("is none once the host's reading after the newest switch shows what it should run", () => {
    expect(
      Hosts.driftSince(want, [applied], kept(sys(1), { pending: false, settled: "job-2" })),
    ).toBeNull();
  });

  it("goes by the newest switch that ended while one runs, and by its outcome without a reading after it", () => {
    const applying = switched(3, {
      kind: "trial",
      system: sys(9),
      status: "applying",
      result: null,
    });

    expect(
      Hosts.driftSince(
        want,
        [applying, applied],
        kept(sys(9), { pending: true, settled: "job-2" }),
      ),
    ).toBeNull();

    const trial = switched(3, {
      kind: "trial",
      system: sys(9),
      status: "applied",
      result: passed(sys(9)),
    });

    expect(
      Hosts.driftSince(want, [trial, applied], kept(sys(1), { pending: false, settled: "job-2" })),
    ).toBe(trial.startedAt);
    expect(
      Hosts.driftSince(want, [trial, applied], kept(sys(9), { pending: false, settled: "job-3" })),
    ).toBe(trial.startedAt);
  });

  it("counts a host whose newest switch says nothing as drifting until a reading after it", () => {
    const lost = switched(3, { status: "died", reason: "the agent lost its worker", result: null });
    expect(
      Hosts.driftSince(want, [lost, applied], kept(sys(1), { pending: true, settled: "job-2" })),
    ).toBe(lost.startedAt);

    expect(
      Hosts.driftSince(want, [lost, applied], kept(sys(1), { pending: false, settled: "job-3" })),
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
      Hosts.driftSince(newer, [back, applied], kept(sys(1), { pending: false, settled: "job-4" })),
    ).toBe(50_000);
    expect(Hosts.driftSince(newer, [back, applied], undefined)).toBe(50_000);
    expect(
      Hosts.driftSince(newer, [applied], kept(sys(1), { pending: false, settled: "job-2" })),
    ).toBe(50_000);
  });

  it("counts a host that boots something else as drifting", () => {
    const boots: Hosts.Kept = {
      ...kept(sys(1), { pending: false, settled: "job-2" }),
      system: { running: sys(1), profile: sys(4), pending: false, settled: "job-2" },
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
    expect(Hosts.driftSince(want, [], kept(sys(1), { pending: false, settled: null }))).toBeNull();
    expect(Hosts.driftSince(want, [], kept(sys(2), { pending: false, settled: null }, 4_000))).toBe(
      4_000,
    );
  });

  it("takes a reading that names no switch only while the newest was taken by an agent that keeps no record", () => {
    // The deploy that installed this Calder ran on the worker before it, which records nothing.
    const installed = { ...applied, records: false };
    expect(
      Hosts.driftSince(want, [installed], kept(sys(1), { pending: false, settled: null })),
    ).toBeNull();
    expect(
      Hosts.driftSince(want, [installed], kept(sys(2), { pending: false, settled: null }, 80_000)),
    ).toBe(80_000);

    // Once this Calder's worker took a switch, a reading from before it, however late, says nothing.
    expect(
      Hosts.driftSince(want, [applied, installed], kept(sys(2), { pending: false, settled: null })),
    ).toBeNull();
  });

  it("keeps the start of a drift a trial left when going back failed too, once a reading confirms it", () => {
    const stuck = switched(3, {
      kind: "trial",
      system: sys(9),
      status: "failed",
      result: failed(sys(9), false),
    });

    expect(
      Hosts.driftSince(
        want,
        [stuck, applied],
        kept(sys(9), { pending: false, settled: "job-3" }, 80_000),
      ),
    ).toBe(stuck.startedAt);
  });

  it("keeps the start of a drift a switch made once a reading confirms what it left", () => {
    const trial = switched(3, {
      kind: "trial",
      system: sys(9),
      status: "applied",
      result: passed(sys(9)),
    });

    expect(
      Hosts.driftSince(
        want,
        [trial, applied],
        kept(sys(9), { pending: false, settled: "job-3" }, 80_000),
      ),
    ).toBe(trial.startedAt);
  });

  it("is none before any promotion", () => {
    expect(
      Hosts.driftSince(undefined, [applied], kept(sys(2), { pending: false, settled: "job-2" })),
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
