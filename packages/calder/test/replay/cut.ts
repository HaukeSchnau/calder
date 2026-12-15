// Cuts a replay trace (Trace.ts) from dumps of the controller's UI RPC: JSONL with one RunDetail per line,
// as calder-bench's dump scripts write them. Of two dumps that hold a run, the later one given wins. Every
// dump given feeds the steps' duration and memory history; the window takes the runs created in it, and those created
// up to `--warmup` hours before as warm-up. The dump has no build evaluations: `--evaluations` adds those
// calder-bench's evaluations.ts read from the runs' logs.
//
//   node packages/calder/test/replay/cut.ts --from 2026-12-12T00:00+01:00 --to 2026-12-14T14:00+01:00 \
//     [--warmup 2] [--overview overview.json] [--evaluations evaluations.jsonl] runs.jsonl ... > trace.json
import type { Domain } from "@calder-ci/api";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { Evaluation, Kind, Run, Step, Trace } from "./Trace.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    from: { type: "string" },
    to: { type: "string" },
    warmup: { type: "string", default: "2" },
    overview: { type: "string" },
    evaluations: { type: "string" },
  },
});

if (values.from === undefined || values.to === undefined || positionals.length === 0) {
  console.error(
    "usage: cut.ts --from <time> --to <time> [--warmup <hours>] [--overview <json>] [--evaluations <jsonl>] <dump.jsonl>...",
  );
  process.exit(2);
}

const from = Date.parse(values.from);
const to = Date.parse(values.to);
const warmup = from - Number(values.warmup) * 3_600_000;

// The overview's last line names each project's default branch, which decides a trusted run's pool.
const branches = new Map<string, string>(
  values.overview === undefined
    ? []
    : (
        JSON.parse(
          readFileSync(values.overview, "utf8").trim().split("\n").at(-1)!,
        ) as Domain.Overview
      ).projects.map((p) => [p.name, p.defaultBranch]),
);

const details = new Map<string, Domain.RunDetail>();

for (const path of positionals)
  for (const line of readFileSync(path, "utf8").split("\n"))
    if (line !== "") {
      const detail = JSON.parse(line) as Domain.RunDetail;
      details.set(detail.run.id, detail);
    }

/** Values measured over time by key, oldest first, as Estimates reads them from the journal. */
type History = Map<string, Array<{ readonly at: number; readonly value: number }>>;

const record = (history: History, key: string, at: number, value: number) =>
  history.set(key, [...(history.get(key) ?? []), { at, value }]);

/** The last ten values of `key` measured before `at`. */
const lastTen = (history: History, key: string, at: number) => {
  const list = history.get(key) ?? [];
  let end = 0;

  while (end < list.length && list[end]!.at < at) end++;

  return list.slice(Math.max(0, end - 10), end).map((p) => p.value);
};

const durations: History = new Map();
const peaks: History = new Map();
const stepsOf = new Map<string, Set<string>>();

for (const { run, steps } of details.values())
  for (const s of steps) {
    const key = `${run.project}\0${s.name}`;

    if (
      s.startedAt !== null &&
      s.finishedAt !== null &&
      (s.status === "passed" || s.status === "failed")
    )
      record(durations, key, s.finishedAt, s.finishedAt - s.startedAt);

    if (s.finishedAt !== null && (s.memoryPeakBytes ?? 0) > 0) {
      record(peaks, key, s.finishedAt, s.memoryPeakBytes!);
      stepsOf.set(run.project, (stepsOf.get(run.project) ?? new Set()).add(s.name));
    }
  }

for (const history of [durations, peaks])
  for (const list of history.values()) list.sort((a, b) => a.at - b.at);

/** What Estimates `of` gave when the step queued: the median of its last ten, or 10 minutes for a new one. */
const expectedOf = (project: string, step: string, at: number) => {
  const last = lastTen(durations, `${project}\0${step}`, at).toSorted((a, b) => a - b);

  return last.length === 0 ? 10 * 60_000 : last[Math.floor(last.length / 2)]!;
};

const most = (values: ReadonlyArray<number>) => (values.length === 0 ? null : Math.max(...values));

/** What Runs `expectedMemory` gives: the step's own, or for a step never measured, the project's largest. */
const memoryOf = (project: string, step: string, at: number) =>
  most(lastTen(peaks, `${project}\0${step}`, at)) ??
  most(
    [...(stepsOf.get(project) ?? [])].flatMap(
      (s) => most(lastTen(peaks, `${project}\0${s}`, at)) ?? [],
    ),
  );

/** An evaluation as calder-bench's evaluations.ts read it from the log of the build that ran it. */
interface Logged {
  readonly run: string;
  readonly step: string;
  readonly queuedAt: number | null;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
  readonly peak: number | null;
  readonly buildStartedAt: number | null;
}

const logged = new Map<string, Logged>(
  values.evaluations === undefined
    ? []
    : readFileSync(values.evaluations, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Logged)
        .map((e) => [e.run, e]),
);

// Each project's evaluation peaks (Estimates `evaluations`).
const evaluationPeaks: History = new Map();

for (const e of logged.values()) {
  const project = details.get(e.run)?.run.project;

  if (project !== undefined && e.finishedAt !== null && (e.peak ?? 0) > 0)
    record(evaluationPeaks, project, e.finishedAt, e.peak!);
}

for (const list of evaluationPeaks.values()) list.sort((a, b) => a.at - b.at);

/** The logged evaluations of the window's runs the trace leaves out, and why. */
const dropped: Array<string> = [];

const evaluationOf = (
  run: Domain.Run,
  steps: ReadonlyArray<Domain.StepRun>,
  traced: ReadonlyArray<Step>,
): Evaluation | null => {
  const e = logged.get(run.id);

  if (e === undefined) return null;

  if (e.queuedAt === null || e.startedAt === null || e.finishedAt === null) {
    dropped.push(`${run.id} ${e.step}: its log has no queue, start or end`);

    return null;
  }

  if (!traced.some((s) => s.name === e.step && s.kind === "build")) {
    dropped.push(`${run.id} ${e.step}: the trace has no such build`);

    return null;
  }

  return {
    step: e.step,
    queuedAt: e.queuedAt,
    startedAt: e.startedAt,
    finishedAt: e.finishedAt,
    memory: most(lastTen(evaluationPeaks, run.project, e.queuedAt)),
    peak: e.peak,
    critical: steps.some((s) => s.kind === "build" && s.critical === true),
    build: e.buildStartedAt,
  };
};

const kinds: ReadonlySet<string> = new Set(["build", "task", "setup", "action", "deploy"]);
const systems = /\b(x86_64-linux|aarch64-linux|aarch64-darwin|x86_64-darwin|i686-linux)\b/;

const poolOf = (run: Domain.Run): Run["pool"] =>
  run.trust === "trusted"
    ? run.event._tag === "Schedule" ||
      ((run.event._tag === "Push" || run.event._tag === "Manual") &&
        run.event.branch === (branches.get(run.project) ?? "main"))
      ? "default-branch"
      : "trusted"
    : run.event._tag === "PullRequest" && run.event.fork === true
      ? "fork"
      : "pr";

const runs: Array<Run> = [];

for (const { run, steps } of details.values()) {
  if (run.createdAt < warmup || run.createdAt > to) continue;

  const ran = steps.filter(
    (s) =>
      kinds.has(s.kind) && s.queuedAt !== null && s.startedAt !== null && s.finishedAt !== null,
  );

  const names = new Set(ran.map((s) => s.name));
  const byName = new Map(steps.map((s) => [s.name, s]));

  // A step waits for the task behind an output it reads: the output settles once that task ended.
  const depsOf = (s: Domain.StepRun): ReadonlyArray<string> =>
    [...s.needs, ...s.after, ...s.exits].flatMap((d) =>
      names.has(d) ? [d] : byName.get(d)?.kind === "output" ? depsOf(byName.get(d)!) : [],
    );

  // Resolve.ts `portable`, as far as the dump tells it: a pull request's critical task is on a preview's
  // path, and outputs or a deploy lease depend on where the task ran.
  const portable = (s: Domain.StepRun) =>
    s.kind === "task" &&
    s.platform === null &&
    s.outputs.length === 0 &&
    !s.deploys &&
    !(s.critical === true && run.trust === "pr");

  // The dump gives no setup a platform (Rows.ts `step`): a setup prepares the workspace its tasks start
  // from, so it runs on their platform, and goes where they may go (Runs.ts's setup branch).
  const tasksOf = (setup: string) =>
    steps.filter((s) => s.kind === "task" && s.needs.includes(setup));

  const platformOf = (s: Domain.StepRun) => {
    if (s.kind !== "setup") return s.platform;
    const platforms = new Set(tasksOf(s.name).map((t) => t.platform));

    return platforms.size === 1 ? [...platforms][0]! : null;
  };

  const traced = ran.map((s): Step => ({
    name: s.name,
    kind: s.kind as Kind,
    status: s.status,
    queuedAt: s.queuedAt!,
    startedAt: s.startedAt!,
    finishedAt: s.finishedAt!,
    expected: expectedOf(run.project, s.name, s.queuedAt!),
    memory: memoryOf(run.project, s.name, s.queuedAt!),
    peak: (s.memoryPeakBytes ?? 0) > 0 ? s.memoryPeakBytes : null,
    system: s.kind === "build" ? (systems.exec(s.detail)?.[1] ?? null) : platformOf(s),
    portable:
      s.kind === "setup" ? platformOf(s) === null && tasksOf(s.name).some(portable) : portable(s),
    critical: s.critical === true,
    deps: [...new Set(depsOf(s))],
  }));

  if (traced.length === 0) {
    const e = logged.get(run.id);

    if (e !== undefined) dropped.push(`${run.id} ${e.step}: its run has no step the trace replays`);
    continue;
  }

  const evaluation = evaluationOf(run, steps, traced);

  runs.push({
    id: run.id,
    project: run.project,
    event: run.event._tag,
    pool: poolOf(run),
    background: run.event._tag === "Check" && run.event.background === true,
    createdAt: run.createdAt,
    plannedAt: run.plannedAt ?? null,
    status: run.status,
    steps: traced.toSorted((a, b) => a.queuedAt - b.queuedAt),
    evaluation,
  });
}

const trace: Trace = { from, to, runs: runs.toSorted((a, b) => a.createdAt - b.createdAt) };

process.stdout.write(`${JSON.stringify(trace)}\n`);

const undumped = [...logged.keys()].filter((id) => !details.has(id));

// A left-out evaluation stays inside its build's job, so the replay charges it to build slots.
console.error(
  [
    `evaluations left out: ${dropped.length}`,
    ...dropped,
    ...(undumped.length === 0 ? [] : [`evaluations of runs no dump holds: ${undumped.join(" ")}`]),
  ].join("\n"),
);

console.error(
  `${trace.runs.length} runs, ${trace.runs.reduce((n, r) => n + r.steps.length, 0)} steps from ${new Date(from).toISOString()} to ${new Date(to).toISOString()}`,
);
