// Cuts a replay trace (Trace.ts) from dumps of the controller's UI RPC: JSONL with one RunDetail per line,
// as calder-bench's dump scripts write them. Of two dumps that hold a run, the later one given wins. Every
// dump given feeds the steps' memory history; the window takes the runs created in it, and those created
// up to `--warmup` hours before as warm-up. The dump has no build evaluations: `--evaluations` adds those
// calder-bench's evaluations.ts read from the runs' logs.
//
//   node packages/calder/test/replay/cut.ts --from 2026-12-12T00:00+01:00 --to 2026-12-14T14:00+01:00 \
//     [--warmup 2] [--overview overview.json] [--evaluations evaluations.jsonl] runs.jsonl ... > trace.json
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { Evaluation, Kind, Run, Step, Trace } from "./Trace.ts";

interface DumpStep {
  readonly name: string;
  readonly kind: string;
  readonly status: string;
  readonly needs: ReadonlyArray<string>;
  readonly after: ReadonlyArray<string>;
  readonly exits: ReadonlyArray<string>;
  readonly deploys: boolean;
  readonly detail: string;
  readonly queuedAt: number | null;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
  readonly expectedMs: number | null;
  readonly platform: string | null;
  readonly memoryPeakBytes: number | null;
  readonly outputs: ReadonlyArray<unknown>;
  readonly critical?: boolean | null;
}

interface Detail {
  readonly run: {
    readonly id: string;
    readonly project: string;
    readonly event: {
      readonly _tag: string;
      readonly branch?: string;
      readonly fork?: boolean;
      readonly background?: boolean;
    };
    readonly trust: string;
    readonly status: string;
    readonly createdAt: number;
    readonly plannedAt?: number | null;
  };
  readonly steps: ReadonlyArray<DumpStep>;
}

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
        JSON.parse(readFileSync(values.overview, "utf8").trim().split("\n").at(-1)!) as {
          projects: ReadonlyArray<{ name: string; defaultBranch: string }>;
        }
      ).projects.map((p) => [p.name, p.defaultBranch]),
);

const details = new Map<string, Detail>();

for (const path of positionals)
  for (const line of readFileSync(path, "utf8").split("\n"))
    if (line !== "") {
      const detail = JSON.parse(line) as Detail;
      details.set(detail.run.id, detail);
    }

// Each step's measured peaks, oldest first, as Estimates reads them from the journal.
const peaks = new Map<string, Array<{ readonly at: number; readonly peak: number }>>();
const stepsOf = new Map<string, Set<string>>();

for (const { run, steps } of details.values())
  for (const s of steps)
    if (s.finishedAt !== null && (s.memoryPeakBytes ?? 0) > 0) {
      const key = `${run.project}\0${s.name}`;
      peaks.set(key, [...(peaks.get(key) ?? []), { at: s.finishedAt, peak: s.memoryPeakBytes! }]);
      stepsOf.set(run.project, (stepsOf.get(run.project) ?? new Set()).add(s.name));
    }

for (const list of peaks.values()) list.sort((a, b) => a.at - b.at);

const lastTen = (project: string, step: string, at: number) => {
  const list = peaks.get(`${project}\0${step}`) ?? [];
  let end = 0;

  while (end < list.length && list[end]!.at < at) end++;

  return end === 0 ? null : Math.max(...list.slice(Math.max(0, end - 10), end).map((p) => p.peak));
};

/** What Runs `expectedMemory` gives: the step's own, or for a step never measured, the project's largest. */
const memoryOf = (project: string, step: string, at: number) => {
  const own = lastTen(project, step, at);

  if (own !== null) return own;
  const others = [...(stepsOf.get(project) ?? [])].flatMap((s) => lastTen(project, s, at) ?? []);

  return others.length === 0 ? null : Math.max(...others);
};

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

// Each project's evaluation peaks, oldest first (Estimates `evaluations`).
const evaluationPeaks = new Map<string, Array<{ readonly at: number; readonly peak: number }>>();

for (const e of logged.values())
  if (e.finishedAt !== null && (e.peak ?? 0) > 0) {
    const project = details.get(e.run)?.run.project;

    if (project !== undefined)
      evaluationPeaks.set(project, [
        ...(evaluationPeaks.get(project) ?? []),
        { at: e.finishedAt, peak: e.peak! },
      ]);
  }

for (const list of evaluationPeaks.values()) list.sort((a, b) => a.at - b.at);

const evaluationOf = (run: Detail["run"], steps: ReadonlyArray<DumpStep>): Evaluation | null => {
  const e = logged.get(run.id);

  if (e === undefined || e.queuedAt === null || e.startedAt === null || e.finishedAt === null)
    return null;
  const asked = e.queuedAt;
  const before = (evaluationPeaks.get(run.project) ?? []).filter((p) => p.at < asked);

  return {
    step: e.step,
    queuedAt: asked,
    startedAt: e.startedAt,
    finishedAt: e.finishedAt,
    memory: before.length === 0 ? null : Math.max(...before.slice(-10).map((p) => p.peak)),
    peak: e.peak,
    critical: steps.some((s) => s.kind === "build" && s.critical === true),
    build: e.buildStartedAt,
  };
};

const kinds: ReadonlySet<string> = new Set(["build", "task", "setup", "action", "deploy"]);
const systems = /\b(x86_64-linux|aarch64-linux|aarch64-darwin|x86_64-darwin|i686-linux)\b/;

const poolOf = (run: Detail["run"]): Run["pool"] =>
  run.trust === "trusted"
    ? run.event._tag === "Schedule" ||
      ((run.event._tag === "Push" || run.event._tag === "Manual") &&
        run.event.branch === (branches.get(run.project) ?? "main"))
      ? "default-branch"
      : "trusted"
    : run.event.fork === true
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

  // Resolve.ts `portable`, as far as the dump tells it: a pull request's critical task is on a preview's
  // path, and outputs or a deploy lease depend on where the task ran.
  const portable = (s: DumpStep) =>
    s.kind === "task" &&
    s.platform === null &&
    s.outputs.length === 0 &&
    !s.deploys &&
    !(s.critical === true && run.trust === "pr");

  // The dump gives no setup a platform (Rows.ts `step`): a setup prepares the workspace its tasks start
  // from, so it runs on their platform, and goes where they may go (Runs.ts's setup branch).
  const tasksOf = (setup: string) =>
    steps.filter((s) => s.kind === "task" && s.needs.includes(setup));

  const platformOf = (s: DumpStep) => {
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
    expected: s.expectedMs ?? 0,
    memory: memoryOf(run.project, s.name, s.queuedAt!),
    peak: (s.memoryPeakBytes ?? 0) > 0 ? s.memoryPeakBytes : null,
    system: s.kind === "build" ? (systems.exec(s.detail)?.[1] ?? null) : platformOf(s),
    portable:
      s.kind === "setup" ? platformOf(s) === null && tasksOf(s.name).some(portable) : portable(s),
    critical: s.critical === true,
    deps: [...new Set([...s.needs, ...s.after, ...s.exits])].filter((d) => names.has(d)),
  }));

  if (traced.length === 0) continue;
  const evaluation = evaluationOf(run, steps);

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

console.error(
  `${trace.runs.length} runs, ${trace.runs.reduce((n, r) => n + r.steps.length, 0)} steps from ${new Date(from).toISOString()} to ${new Date(to).toISOString()}`,
);
