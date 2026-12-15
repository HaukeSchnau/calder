import type { Outcome } from "./Replay.ts";
import { ended, type Trace } from "./Trace.ts";

/** Time steps waited and ran, in ms, recorded and replayed. */
export interface Waits {
  readonly steps: number;
  readonly running: number;
  readonly recorded: number;
  readonly simulated: number;
}

export interface Summary {
  /** Waits by step kind, then by `<project> <kind>`, of the steps of runs created in the window that ended. */
  readonly kinds: ReadonlyMap<string, Waits>;
  readonly projects: ReadonlyMap<string, Waits>;
  /** Fleet's pull requests that ended: median minutes from the plan to the last build that started. */
  readonly fleetPlanToLastBuild: {
    readonly runs: number;
    readonly recorded: number;
    readonly simulated: number;
  };
  /** Steps of the window the replay never ran to the end. */
  readonly unfinished: number;
  /** Steps left out of the waits because the dump has them start before they queued, as a retry's queue stamp does. */
  readonly restamped: number;
}

const add = (
  map: Map<string, Waits>,
  key: string,
  recorded: number,
  simulated: number,
  running: number,
) => {
  const w = map.get(key) ?? { steps: 0, running: 0, recorded: 0, simulated: 0 };
  map.set(key, {
    steps: w.steps + 1,
    running: w.running + running,
    recorded: w.recorded + recorded,
    simulated: w.simulated + simulated,
  });
};

const median = (values: ReadonlyArray<number>) => {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = sorted.length >> 1;

  return sorted.length === 0
    ? Number.NaN
    : sorted.length % 2 === 1
      ? sorted[mid]!
      : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

export const summarize = (trace: Trace, outcomes: ReadonlyArray<Outcome>): Summary => {
  const kinds = new Map<string, Waits>();
  const projects = new Map<string, Waits>();
  const window = outcomes.filter((o) => o.run.createdAt >= trace.from && ended(o.step));
  const measured = window.filter((o) => o.step.startedAt >= o.step.queuedAt);

  for (const { run, step, queuedAt, startedAt } of measured) {
    const recorded = step.startedAt - step.queuedAt;
    const simulated = startedAt - queuedAt;
    const running = step.finishedAt - step.startedAt;
    add(kinds, step.kind, recorded, simulated, running);
    add(projects, `${run.project} ${step.kind}`, recorded, simulated, running);
  }

  const builds = new Map<string, { recorded: number; simulated: number }>();

  // Starts only, so a step's queue stamp doesn't matter here.
  for (const { run, step, startedAt } of window)
    if (run.project === "fleet" && run.event === "PullRequest" && step.kind === "build") {
      const last = builds.get(run.id) ?? { recorded: 0, simulated: 0 };
      builds.set(run.id, {
        recorded: Math.max(last.recorded, step.startedAt),
        simulated: Math.max(last.simulated, startedAt),
      });
    }

  const fleet = trace.runs.filter(
    (r) =>
      builds.has(r.id) &&
      r.plannedAt !== null &&
      r.createdAt >= trace.from &&
      (r.status === "passed" || r.status === "failed"),
  );

  const minutes = (pick: "recorded" | "simulated") =>
    median(fleet.map((r) => (builds.get(r.id)![pick] - r.plannedAt!) / 60_000));

  const finished = new Set(outcomes.map((o) => `${o.run.id}\0${o.step.name}`));

  return {
    kinds,
    projects,
    fleetPlanToLastBuild: {
      runs: fleet.length,
      recorded: minutes("recorded"),
      simulated: minutes("simulated"),
    },
    unfinished: trace.runs
      .filter((r) => r.createdAt >= trace.from)
      .reduce((n, r) => n + r.steps.filter((s) => !finished.has(`${r.id}\0${s.name}`)).length, 0),
    restamped: window.length - measured.length,
  };
};

/** Hours waited per hour of running. */
export const perHour = (w: Waits, pick: "recorded" | "simulated") => w[pick] / w.running;

/** How far the replay is off the recorded number, as a share of it. */
export const error = (recorded: number, simulated: number) => (simulated - recorded) / recorded;

const pct = (x: number) => `${x >= 0 ? "+" : ""}${Math.round(x * 100)}%`;
const h = (ms: number) => (ms / 3_600_000).toFixed(1);

export const format = (summary: Summary) => {
  const row = (name: string, w: Waits) =>
    `${name.padEnd(28)} ${String(w.steps).padStart(5)} ${h(w.running).padStart(7)} ${perHour(w, "recorded").toFixed(2).padStart(8)} ${perHour(w, "simulated").toFixed(2).padStart(9)} ${pct(error(w.recorded, w.simulated)).padStart(7)}`;

  const header = `${"wait per hour of running".padEnd(28)} ${"steps".padStart(5)} ${"run h".padStart(7)} ${"recorded".padStart(8)} ${"simulated".padStart(9)} ${"error".padStart(7)}`;
  const f = summary.fleetPlanToLastBuild;

  return [
    header,
    ...[...summary.kinds].map(([k, w]) => row(k, w)),
    "",
    header,
    ...[...summary.projects]
      .filter(([, w]) => w.recorded > 3_600_000 || w.simulated > 3_600_000)
      .toSorted(([, a], [, b]) => b.recorded - a.recorded)
      .map(([k, w]) => row(k, w)),
    "",
    `fleet pull requests, plan to last build start, median of ${f.runs}: recorded ${f.recorded.toFixed(1)} min, simulated ${f.simulated.toFixed(1)} min, ${pct(error(f.recorded, f.simulated))}`,
    `steps the replay didn't finish: ${summary.unfinished}`,
    `steps left out because the dump has them start before they queued: ${summary.restamped}`,
  ].join("\n");
};
