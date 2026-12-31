import { Domain } from "@calder-ci/api";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { Calder } from "@calder-ci/core";
import { appAttr, type PlannedStep, type PlanSpec, type Pool, type Records } from "#/Protocol.ts";
import * as Values from "#/Values.ts";
import type { Away } from "./Agents.ts";
import * as Trust from "./Trust.ts";

/**
 * The controller's one SQLite connection runs a statement at a time (Sqlite.ts). Large writes go in pieces
 * with this pause between them, so other fibers' statements, such as a worker's RPC's, get through.
 */
export const pause = Effect.sleep("50 millis");

/** Writes `rows` a thousand at a time, or `size`, pausing in between. */
export const inChunks = <A, E, R>(
  rows: ReadonlyArray<A>,
  write: (chunk: ReadonlyArray<A>) => Effect.Effect<unknown, E, R>,
  size = 1000,
) =>
  Effect.forEach(
    Arr.chunksOf(rows, size),
    (chunk, i) => Effect.andThen(i === 0 ? Effect.void : pause, write(chunk)),
    { discard: true },
  );

export interface RunRow {
  readonly id: string;
  readonly project: string;
  readonly number: number;
  readonly event: string;
  readonly sha: string;
  readonly branch: string | null;
  readonly pr: number | null;
  readonly title: string | null;
  readonly commit_title: string;
  readonly author: string;
  readonly change_id: string | null;
  readonly commit_time: number;
  readonly trust: Domain.Trust;
  readonly status: Domain.RunStatus;
  readonly created_at: number;
  readonly started_at: number | null;
  readonly finished_at: number | null;
  readonly error: string | null;
  readonly trace_id: string;
  readonly span_id: string;
  /** A fork's pull request, or a run of a bot's branch, which runs like one (Workflow.ts `RunInput.fork`). */
  readonly fork: number;
  /** Absent in rows read before migration 0016. */
  readonly planned_at?: number | null;
  /** Why the run planned a second time, if it did; absent in rows read before migration 0058. */
  readonly plan_died?: string | null;
  readonly tree?: string | null;
  /** The run this one reruns, unless forced; absent in rows read before migration 0019. */
  readonly rerun_of?: string | null;
  /** How often the run ran its failed steps again in place; absent in rows read before migration 0023. */
  readonly retries?: number;
  /**
   * What its steps need of its plan, which lives in `run_plans`, up to 1.4 MB: its `reuse`, its `app` and its
   * dev shells' derivations by attribute, as JSON. Null before it planned; a run that planned before
   * migration 0033 gets them as it is driven again (Runs.ts `plan`).
   */
  readonly reuse?: PlanSpec["reuse"] | null;
  readonly app?: string | null;
  readonly shells?: string | null;
}

export interface StepRow {
  readonly run_id: string;
  readonly name: string;
  readonly kind: Domain.StepKind;
  readonly status: Domain.StepStatus;
  readonly spec: string;
  readonly position: number;
  readonly key: string | null;
  readonly reused_from: string | null;
  /** A keyed digest of the secrets the step was granted (Runs.ts `secretsDigest`); absent before migration 0019. */
  readonly secrets_digest?: string | null;
  readonly queued_at: number | null;
  readonly started_at: number | null;
  readonly finished_at: number | null;
  readonly attempts: number;
  readonly value: string | null;
  readonly outputs: string | null;
  readonly error_tag: string | null;
  readonly error_message: string | null;
  readonly error_json: string | null;
  readonly excerpt: string | null;
  readonly cpu_seconds: number | null;
  readonly memory_peak: number | null;
  readonly publish_error: string | null;
  readonly span_id: string;
  readonly tests_passed: number | null;
  readonly tests_failed: number | null;
  readonly tests_skipped: number | null;
  readonly tests_flaky: number | null;
  readonly contradicts: string | null;
  /** Absent in rows read before migration 0008. */
  readonly files_total?: number | null;
  readonly files_ran?: number | null;
  readonly files_flaky?: number | null;
  /** Absent in rows read before migration 0016. */
  readonly waiting?: string | null;
}

export const terminal = (status: Domain.StepStatus) =>
  status === "passed" ||
  status === "reused" ||
  status === "failed" ||
  status === "died" ||
  status === "blocked" ||
  status === "cancelled" ||
  status === "skipped";

export const succeeded = (status: Domain.StepStatus) => status === "passed" || status === "reused";

type Task = NonNullable<PlannedStep["task"]>;

type Build = NonNullable<PlannedStep["build"]>;

/**
 * Steps planned before setups or per-file tasks existed lack those fields. The task of a run that ended may lack
 * its lists of files, `inputs` and `each` (`thin`), so nothing may read them there.
 */
export const spec = (row: StepRow): PlannedStep => {
  const planned = JSON.parse(row.spec) as Omit<PlannedStep, "setup" | "task" | "build"> & {
    readonly setup?: PlannedStep["setup"];
    readonly task: (Omit<Task, "each"> & { readonly each?: Task["each"] }) | null;
    readonly build: (Omit<Build, "system"> & { readonly system?: Build["system"] }) | null;
  };

  return {
    ...planned,
    setup: planned.setup ?? null,
    task: planned.task === null ? null : { ...planned.task, each: planned.task.each ?? null },
    build:
      planned.build === null ? null : { ...planned.build, system: planned.build.system ?? null },
  };
};

/**
 * The setups a task starts from. A task asks for them only once it knows it runs, so the workflow
 * doesn't wait for them before the task's step starts.
 */
export const setupsOf = (
  step: { readonly kind: Domain.StepKind; readonly needs: ReadonlyArray<string> },
  kindOf: (name: string) => Domain.StepKind | undefined,
) => (step.kind === "task" ? step.needs.filter((name) => kindOf(name) === "setup") : []);

/**
 * Whether a task, or a file of a task with `each`, may take an earlier result with its key.
 * `reuse: "builds"` runs tasks without outputs again.
 */
export const reusable = (
  step: {
    readonly neverReuse: boolean;
    readonly task: { readonly outputs: ReadonlyArray<string> } | null;
  },
  reuse: PlanSpec["reuse"],
) =>
  !step.neverReuse &&
  (reuse === "all" || (reuse === "builds" && (step.task?.outputs.length ?? 0) > 0));

export const run = (row: RunRow, counts: Record<string, number> = {}): Domain.Run => ({
  id: row.id,
  project: row.project,
  number: row.number,
  event: JSON.parse(row.event) as Domain.Event,
  commit: {
    sha: row.sha,
    changeId: row.change_id,
    title: row.commit_title,
    author: row.author,
    timestamp: row.commit_time,
  },
  title: row.title,
  trust: row.trust,
  status: row.status,
  createdAt: row.created_at,
  startedAt: row.started_at,
  plannedAt: row.planned_at ?? null,
  planDied: row.plan_died ?? null,
  finishedAt: row.finished_at,
  error: row.error,
  traceId: row.trace_id,
  counts,
});

const value = (json: string | null): Domain.Value | null => {
  if (json === null) return null;
  const parsed = JSON.parse(json) as unknown;

  if (parsed === null) return null;

  const id =
    typeof parsed === "object" && parsed !== null && "$calder" in parsed
      ? String((parsed as { $calder: unknown }).$calder)
      : null;

  const render = id === null ? undefined : Calder.registry.get(id)?.render;

  return {
    type: id,
    render: render?.render ?? null,
    label: render?.label ?? null,
    text: Values.describe(parsed),
    json: parsed,
  };
};

/** Run ids are `<project>-<number>`. */
export const runNumber = (id: string) => Number(id.slice(id.lastIndexOf("-") + 1));

export const step = (row: StepRow, expectedMs: number | null = null): Domain.StepRun => {
  const s = spec(row);

  return {
    runId: row.run_id,
    name: row.name,
    kind: row.kind,
    status: row.status,
    key: row.key,
    reusedFrom:
      row.reused_from === null ? null : { id: row.reused_from, number: runNumber(row.reused_from) },
    contradicts:
      row.contradicts === null ? null : { id: row.contradicts, number: runNumber(row.contradicts) },
    needs: s.needs,
    exits: s.exits,
    after: s.after,
    required: [],
    target: s.target,
    deploys: s.action?.deploy ?? false,
    detail: s.detail,
    queuedAt: row.queued_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    expectedMs,
    platform: s.task?.platform ?? null,
    attempts: row.attempts,
    shards: s.task?.shards ?? null,
    value: value(row.value),
    error:
      row.error_tag === null
        ? null
        : { tag: row.error_tag, message: row.error_message ?? "", excerpt: row.excerpt ?? "" },
    publishError: row.publish_error,
    cpuSeconds: row.cpu_seconds,
    memoryPeakBytes: row.memory_peak,
    spanId: row.span_id,
    tests:
      row.tests_passed === null
        ? null
        : {
            passed: row.tests_passed,
            failed: row.tests_failed ?? 0,
            skipped: row.tests_skipped ?? 0,
            flaky: row.tests_flaky ?? 0,
          },
    files:
      row.files_total === null || row.files_total === undefined
        ? null
        : { total: row.files_total, ran: row.files_ran ?? 0, flaky: row.files_flaky ?? 0 },
    outputs: Object.entries(JSON.parse(row.outputs ?? "{}") as Record<string, string>).map(
      ([name, path]) => ({ name, path }),
    ),
    waiting: terminal(row.status) ? null : (row.waiting ?? null),
    critical: s.critical ?? false,
  };
};

/**
 * Fills in what pending steps wait for, the steps they depend on that haven't settled, where the journal
 * holds no reason of its own: those it runs after whatever their outcome (`exits`) to end, the others to pass.
 */
export const withReasons = (
  steps: ReadonlyArray<Domain.StepRun>,
): ReadonlyArray<Domain.StepRun> => {
  const byName = new Map(steps.map((s) => [s.name, s]));

  const open = (names: ReadonlyArray<string>) =>
    names.filter((name) => {
      const dep = byName.get(name);

      return dep !== undefined && !terminal(dep.status) && dep.kind !== "setup";
    });

  return steps.map((step) => {
    if (step.status !== "pending" || (step.waiting ?? null) !== null) return step;
    const pass = open([...step.needs, ...step.after]);
    const end = open(step.exits).filter((name) => !pass.includes(name));

    const reasons = [
      ...(pass.length === 0 ? [] : [`${pass.join(", ")} to pass`]),
      ...(end.length === 0 ? [] : [`${end.join(", ")} to end`]),
    ];

    return reasons.length === 0 ? step : { ...step, waiting: reasons.join("; ") };
  });
};

/** Whether a task holds a deploy lease: the project's (`true`), or one of the project's named leases. */
export const leased = (task: PlannedStep["task"] | undefined) => (task?.lease ?? false) !== false;

/** Whether a step deploys: holds a lease, has a deploy grant, or is a preview's. A trial deploys nothing. */
export const deploys = (step: PlannedStep) =>
  ((step.deploy ?? null) !== null && step.deploy?.trial !== true) ||
  leased(step.task) ||
  step.task?.preview === true ||
  step.action?.deploy === true ||
  step.action?.preview === true;

/**
 * Marks the steps that deploy, those whose values they read, and those they are gated on (a task's
 * `gate`, such as a preview's smoke test) as `critical`: they take the latency lane. Checks a deploy
 * only waits for (`after`) are not, or a push's every check would be. Steps that wait for a deploy, by
 * any edge and through other steps, and aren't critical are `afterDeploy`. The controller decides both
 * rather than taking the plan's word, and a fork's run has neither.
 */
export const criticalPath = (
  steps: ReadonlyArray<PlannedStep>,
  fork: boolean,
): ReadonlyArray<PlannedStep> => {
  const byName = new Map(steps.map((s) => [s.name, s]));
  const critical = new Set<string>();

  const visit = (name: string) => {
    const step = byName.get(name);

    if (step === undefined || critical.has(name)) return;
    critical.add(name);

    for (const dep of [...step.needs, ...(step.gates ?? [])]) visit(dep);
  };

  if (!fork) for (const step of steps) if (deploys(step)) visit(step.name);

  const waits = new Map<string, boolean>();

  const follows = (name: string): boolean => {
    const known = waits.get(name);

    if (known !== undefined) return known;
    const step = byName.get(name);
    waits.set(name, false);

    const found =
      step !== undefined &&
      [...step.needs, ...step.after, ...step.exits].some((dep) => {
        const d = byName.get(dep);

        return d !== undefined && (deploys(d) || follows(dep));
      });

    waits.set(name, found);

    return found;
  };

  return steps.map(({ afterDeploy: _, ...step }) => ({
    ...step,
    critical: critical.has(step.name),
    ...(!fork && !critical.has(step.name) && follows(step.name) ? { afterDeploy: true } : {}),
  }));
};

/**
 * The newest plan of another commit with the run's tree that the run takes (Trust `planned`), with the
 * attributes of it a trusted run may take (`trusted`, `appAttr` among them for the app's name). Of a
 * same-repo pull request's plan those are the attributes the controller marked (`trustedAttrs`): with the
 * same tree, the pull request ran the default branch's ci.ts, in a pool no fork's job writes to. A check's
 * has none.
 *
 * No run takes a plan that took a record an audit found wrong. Of the plans a run takes, the newest a trusted
 * run would take whole comes first, so a pull request's plan that reuses it stays one a trusted run takes.
 */
export const earlierPlan = (run: RunRow, defaultBranch: string | undefined) =>
  Effect.gen(function* () {
    if (run.tree === null || run.tree === undefined) return null;
    const sql = yield* SqlClient.SqlClient;
    const reader = provenanceOf(run, defaultBranch);

    const rows = yield* sql<{
      id: string;
      sha: string;
      plan: string;
      event: string;
      trust: Domain.Trust;
      fork: number;
      provenance: Pool | null;
    }>`select id, sha, plan, event, trust, fork, run_plans.provenance
      from runs join run_plans on run_plans.run_id = runs.id where project = ${run.project} and tree = ${run.tree} and sha != ${run.sha}
        and not exists (select 1 from run_records r join audit_mismatches m on m.project = runs.project
          and json_extract(m.detail, '$.record') = r.evaluation where r.run_id = runs.id)
      order by created_at desc limit 20`;

    const candidates = rows.flatMap((row) => {
      const spec = JSON.parse(row.plan) as PlanSpec;
      // A plan from before migration 0037 has none: its run's pool as the project's default branch is now.
      const writer = row.provenance ?? provenanceOf(row, defaultBranch);
      const takes = Trust.planned(reader, writer);

      if (spec.derivations === undefined || takes === "none") return [];
      const all = [...Object.keys(spec.derivations), appAttr];

      const trusted =
        writer === "default-branch"
          ? all
          : (JSON.parse(row.event) as Domain.Event)._tag === "PullRequest"
            ? (spec.trusted ?? [])
            : [];

      const whole = all.every((attr) => trusted.includes(attr));
      const plan = { run: row.id, revision: row.sha, trusted, whole };

      if (takes === "whole") return [{ ...plan, derivations: spec.derivations, app: spec.app }];

      const derivations = Object.fromEntries(
        Object.entries(spec.derivations).filter(([attr]) => trusted.includes(attr)),
      );

      return Object.keys(derivations).length === 0
        ? []
        : [{ ...plan, derivations, ...(trusted.includes(appAttr) ? { app: spec.app } : {}) }];
    });

    return candidates.find((c) => c.whole) ?? candidates[0] ?? null;
  }).pipe(Effect.orDie);

/**
 * The attributes of a same-repo pull request's plan that a trusted run of its tree may take (`earlierPlan`),
 * `appAttr` among them for the app's name: those the plan evaluated, those it took from trusted footprint
 * records (`fromRecords`), which are trusted runs' (`keepRecords`), and those it took
 * from the earlier plan it was handed that a trusted run may take of that one. It took one when it says so
 * (`reused`) or when its value is that plan's, since a worker could leave an attribute out of `reused`. The
 * worker that planned ran the pull request's ci.ts, so only the controller says this.
 */
export const trustedAttrs = (
  project: string,
  plan: Pick<PlanSpec, "app" | "derivations" | "fromRecords" | "reused">,
  earlier:
    | (Pick<PlanSpec, "derivations"> & {
        readonly revision: string;
        readonly trusted: ReadonlyArray<string>;
        readonly app?: string | null;
      })
    | null,
) =>
  Effect.gen(function* () {
    const taken = plan.fromRecords ?? {};
    const ids = [...new Set(Object.values(taken))];
    const sql = yield* SqlClient.SqlClient;

    const trustedIds = new Set(
      ids.length === 0
        ? []
        : (yield* sql<{ id: number }>`select id from evaluations where project = ${project}
      and ${sql.in("provenance", Trust.reusable("trusted", "record"))} and ${sql.in("id", ids)}`).map(
            (row) => row.id,
          ),
    );

    const { reused } = plan;
    const derivations = plan.derivations ?? {};

    const earlierHas = (attr: string) =>
      earlier !== null &&
      (attr === appAttr
        ? earlier.app !== undefined && earlier.app === plan.app
        : earlier.derivations !== undefined &&
          attr in earlier.derivations &&
          sameDerivation(derivations[attr] ?? null, earlier.derivations[attr] ?? null));

    const fromEarlier = (attr: string) =>
      reused?.attrs.includes(attr) === true
        ? earlier !== null && reused.revision === earlier.revision && earlier.trusted.includes(attr)
        : earlierHas(attr)
          ? earlier!.trusted.includes(attr)
          : undefined;

    return [...new Set([...Object.keys(derivations), appAttr])]
      .filter((attr) =>
        attr in taken ? trustedIds.has(taken[attr]!) : (fromEarlier(attr) ?? true),
      )
      .toSorted();
  }).pipe(Effect.orDie);

type Derivation = NonNullable<NonNullable<PlanSpec["derivations"]>[string]>;

const sameDerivation = (a: Derivation | null, b: Derivation | null) =>
  a === null || b === null ? a === b : a.drv === b.drv && a.out === b.out && a.system === b.system;

/** The footprint records a run may trust (`trustedOnly`), newest first, with their footprints. */
export const records = (run: Pick<RunRow, "project">, reader: Pool) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* sql<{
      id: number;
      attr: string;
      footprint: number;
      count: number;
      digest: string;
      derivation: string | null;
      app: string | null;
    }>`
      select id, attr, footprint, count, digest, derivation, app from evaluations
      where project = ${run.project} and ${sql.in("provenance", Trust.reusable(reader, "record"))}
      order by created_at desc, id desc`;

    if (rows.length === 0) return undefined;
    const ids = [...new Set(rows.map((r) => r.footprint))];

    const footprints = yield* sql<{
      id: number;
      revision: string;
      entries: string;
    }>`select id, revision, entries from footprints
      where ${sql.in("id", ids)}`;

    return {
      footprints: footprints.map((f) => ({
        id: String(f.id),
        revision: f.revision,
        entries: JSON.parse(f.entries),
      })),
      evaluations: rows.map((r) => ({
        id: r.id,
        attr: r.attr,
        footprint: String(r.footprint),
        count: r.count,
        digest: r.digest,
        derivation: r.derivation === null ? null : JSON.parse(r.derivation),
        ...(r.app === null ? {} : { app: JSON.parse(r.app) as string | null }),
      })),
    } as Records;
  }).pipe(Effect.orDie);

/**
 * Whether a run is the default branch's: its pushes, schedules and manual runs, which run the ci.ts of the
 * default branch's head. A push or manual run of another branch runs that branch's ci.ts in the trusted worker,
 * and so may a manual run from before manual runs named their branch.
 */
export const ofDefaultBranch = (event: Domain.Event, defaultBranch: string | undefined) =>
  event._tag === "Schedule" ||
  ((event._tag === "Manual" || event._tag === "Push") &&
    event.branch !== undefined &&
    event.branch === defaultBranch);

/**
 * Who could have written what a run's jobs make (Trust.ts): the pool its jobs run in. A trusted run of the
 * default branch (`ofDefaultBranch`) runs in the default branch's, one of another branch in the trusted pool,
 * a same-repo pull request in the pull requests', and a fork's, or a bot branch's, in the forks'.
 */
export const provenanceOf = (
  run: Pick<RunRow, "fork" | "trust" | "event">,
  defaultBranch: string | undefined,
): Pool =>
  run.trust === "trusted"
    ? ofDefaultBranch(JSON.parse(run.event) as Domain.Event, defaultBranch)
      ? "default-branch"
      : "trusted"
    : run.fork === 1
      ? "fork"
      : "pr";

/**
 * Keeps what a plan or build of a run of `provenance`'s pool recorded, if that pool records (Trust `records`), except records an
 * audit blocked, and the newest records per attribute of the project with them: three, whose footprints may
 * take a megabyte, or 20 of an attribute that read little, as dev shells do. A plan without a dev shell's
 * record evaluates it itself, and the branches a project has open at once easily bring more than three versions.
 */
export const keepRecords = (
  run: Pick<RunRow, "project" | "trust" | "id">,
  provenance: Pool,
  recorded: Records,
) =>
  Effect.gen(function* () {
    if (!Trust.records(provenance) || recorded.evaluations.length === 0) return;
    const sql = yield* SqlClient.SqlClient;
    const now = Date.now();

    yield* sql.withTransaction(
      Effect.gen(function* () {
        // In the transaction, so an audit's block of a digest can't land between this read and the write.
        const blocked = new Set(
          (yield* sql<{ attr: string; digest: string }>`select attr, digest from record_blocks
          where project = ${run.project}`).map((b) => `${b.attr}\0${b.digest}`),
        );

        const ids = new Map<string, number>();

        for (const footprint of recorded.footprints) {
          const [row] = yield* sql<{
            id: number;
          }>`insert into footprints (project, revision, entries, created_at)
          values (${run.project}, ${footprint.revision}, ${JSON.stringify(footprint.entries)}, ${now}) returning id`;

          ids.set(footprint.id, row!.id);
        }

        for (const e of recorded.evaluations) {
          const footprint = ids.get(e.footprint);

          if (footprint === undefined || blocked.has(`${e.attr}\0${e.digest}`)) continue;
          yield* sql`insert into evaluations (project, attr, footprint, count, digest, derivation, app, trust, run_id, created_at,
            provenance)
          values (${run.project}, ${e.attr}, ${footprint}, ${e.count}, ${e.digest},
            ${e.derivation === null ? null : JSON.stringify(e.derivation)}, ${e.app === undefined ? null : JSON.stringify(e.app)},
            ${run.trust}, ${run.id}, ${now}, ${provenance})`;
        }

        yield* sql`delete from evaluations where project = ${run.project} and id not in (select id from (
        select evaluations.id, octet_length(entries) as size,
          row_number() over (partition by attr order by evaluations.created_at desc, evaluations.id desc) as n
        from evaluations join footprints on footprints.id = footprint
        where evaluations.project = ${run.project}) where n <= 3 or (n <= 20 and size <= 2000))`;
        yield* sql`delete from footprints where project = ${run.project} and id not in (select footprint from evaluations
        where project = ${run.project})`;
      }),
    );
  }).pipe(Effect.orDie);

export const loadRun = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<RunRow>`select * from runs where id = ${id}`;

    return rows[0];
  }).pipe(Effect.orDie);

/**
 * Drops the journal rows of the run's jobs whose results it committed (Jobs `finished`): the step's, or of
 * the step's `shard` only (null for an unsharded step's), the plan's (`"plan"`), or with neither, all of
 * the run's.
 */
export const forgetJobs = (
  runId: string,
  of?: { readonly step: string; readonly shard?: number | null } | "plan",
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    if (of === undefined)
      yield* sql`delete from jobs where result is not null and json_extract(spec, '$.run.id') = ${runId}`;
    else if (of === "plan")
      yield* sql`delete from jobs where result is not null and json_extract(spec, '$.run.id') = ${runId}
        and json_extract(spec, '$._tag') = 'Plan'`;
    else if (of.shard === undefined)
      yield* sql`delete from jobs where result is not null and json_extract(spec, '$.run.id') = ${runId}
        and json_extract(spec, '$._tag') = 'Step' and json_extract(spec, '$.step') = ${of.step}`;
    else
      yield* sql`delete from jobs where result is not null and json_extract(spec, '$.run.id') = ${runId}
        and json_extract(spec, '$._tag') = 'Step' and json_extract(spec, '$.step') = ${of.step}
        and coalesce(json_extract(spec, '$.shard.index'), 0) = ${of.shard ?? 0}`;
  });

/** A run's plan, read only where a run plans or its evaluation changes it. */
export const loadPlan = (runId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ plan: string }>`select plan from run_plans where run_id = ${runId}`;

    return rows[0] === undefined ? undefined : (JSON.parse(rows[0].plan) as PlanSpec);
  }).pipe(Effect.orDie);

/**
 * Takes the lists of files (`task.inputs`, `task.each`) out of the steps of a run that ended at `finishedAt`: most
 * of what a run keeps, up to 1.2 MB, twice, since its plan has them too. Only a rerun in place reads them again
 * (`thicken`). A step whose spec isn't the plan's word for word keeps its own, as all do when the plan can't be
 * read. Such a run counts as done all the same, or the ones before it would never get their turn.
 */
export const thin = (runId: string, finishedAt: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    // Read before the transaction, so other queries get in between the reads and the writes.
    const rows = yield* sql<{ plan: string }>`select plan from run_plans where run_id = ${runId}`;

    // Only a plan that is broken counts as unreadable. A database that didn't answer ends this instead, so the
    // run gets another turn.
    const planned = yield* Effect.try(
      () =>
        new Map(
          rows.flatMap((r) =>
            (JSON.parse(r.plan) as PlanSpec).steps.map((s) => [s.name, JSON.stringify(s)] as const),
          ),
        ),
    ).pipe(
      Effect.catch((e) =>
        Effect.logWarning(`could not read ${runId}'s plan, so its steps keep their files`, e).pipe(
          Effect.as(new Map<string, string>()),
        ),
      ),
    );

    const steps = yield* sql<{
      name: string;
      spec: string;
    }>`select name, spec from steps where run_id = ${runId} and kind = 'task'`;

    const same = steps.filter((s) => planned.get(s.name) === s.spec).map((s) => s.name);

    yield* sql.withTransaction(
      Effect.gen(function* () {
        // Not one that a rerun opened meanwhile, also when it ended again.
        const ended = yield* sql`update runs set thinned = 1
          where id = ${runId} and finished_at = ${finishedAt} returning id`;

        if (ended.length > 0 && same.length > 0)
          yield* sql`update steps set spec = json_remove(spec, '$.task.inputs', '$.task.each')
            where run_id = ${runId} and ${sql.in("name", same)}`;
      }),
    );
  }).pipe(Effect.orDie);

/** Gives the steps of a run that runs again the lists `thin` took, from its plan. */
export const thicken = (runId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const thinned =
      yield* sql`update runs set thinned = null where id = ${runId} and thinned is not null returning id`;

    if (thinned.length === 0) return;

    const lacks = sql`json_type(spec, '$.task.inputs') is null and json_type(spec, '$.task.each') is null`;

    // None where the plan couldn't be read, so it isn't read here either.
    const slim =
      yield* sql`select 1 from steps where run_id = ${runId} and kind = 'task' and ${lacks} limit 1`;

    if (slim.length === 0) return;

    for (const step of (yield* loadPlan(runId))?.steps ?? [])
      if (step.kind === "task")
        yield* sql`update steps set spec = ${JSON.stringify(step)}
          where run_id = ${runId} and name = ${step.name} and ${lacks}`;
  }).pipe(Effect.orDie);

/** Whether a run planned, from its plan's key alone. */
export const hasPlan = (runId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return (yield* sql`select 1 from run_plans where run_id = ${runId}`).length > 0;
  }).pipe(Effect.orDie);

/** The dev shells a plan evaluated, by attribute, which a task or setup enters without evaluating the flake. */
export const shellsOf = (plan: Pick<PlanSpec, "derivations">) =>
  Object.fromEntries(
    Object.entries(plan.derivations ?? {}).flatMap(([attr, d]) =>
      attr.startsWith("devShells.") && d !== null ? [[attr, d.drv]] : [],
    ),
  );

/** What the steps of a run that planned need of its plan. */
export const planned = (run: RunRow) => ({
  reuse: run.reuse ?? "all",
  shells: JSON.parse(run.shells ?? "{}") as Record<string, string>,
});

export const loadSteps = (runId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql<StepRow>`select * from steps where run_id = ${runId} order by position`;
  }).pipe(Effect.orDie);

/**
 * The run the project's merge queue waits for: a train's, or that of a pull request Calder brought up to date
 * with its base (Merges `update`), the oldest. While none runs, the first request's own run that hasn't ended,
 * where nothing else holds the request: the next merge waits for it. Never one with a newer run, such as after
 * a push, also when only the older one still goes on. At most one, also where the project
 * merges into two branches.
 */
export const mergeHead = (project: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    // The `+` keep SQLite from walking all of the project's runs: few haven't ended (`runs_status`).
    const rows = yield* sql<{ readonly id: string }>`select runs.id from runs
      left join merges on merges.project = runs.project and merges.pr = runs.pr
        and runs.event like ${'{"_tag":"PullRequest",%'} and json_extract(runs.event, '$.base') = merges.base
      where runs.status in ('queued', 'planning', 'running') and +runs.project = ${project}
        and ((runs.event like ${'{"_tag":"Check",%'} and runs.branch like 'calder/check/train-%')
          or (merges.aside is null
            and (merges.status = 'updating' or (merges.status = 'waiting' and merges.message is null))))
        and not exists (select 1 from runs as newer where newer.project = ${project}
          and newer.event = runs.event and newer.created_at > runs.created_at)
        and not exists (select 1 from runs as newer where newer.status in ('queued', 'planning', 'running')
          and +newer.project = ${project} and newer.pr = merges.pr and +newer.created_at > runs.created_at)
      order by merges.status is 'waiting',
        case when merges.status = 'waiting' then merges.requested_at else runs.created_at end limit 1`;

    return rows[0]?.id ?? null;
  }).pipe(Effect.orDie);

export const loadStep = (runId: string, name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows =
      yield* sql<StepRow>`select * from steps where run_id = ${runId} and name = ${name}`;

    return rows[0];
  }).pipe(Effect.orDie);

/**
 * What the runs that go on build: the derivations of active runs' unsettled builds, of any project, and
 * whether an active run of `project` may still add to them, since it hasn't planned yet or has builds left
 * to evaluate. A superseded run is cancelled and builds nothing.
 */
export const liveBuilds = (project: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* sql<{
      readonly project: string;
      readonly status: string;
      readonly kind: string | null;
      readonly drv: string | null;
    }>`
      select r.project, r.status, s.kind, json_extract(s.spec, '$.build.drv') as drv from runs r
      left join steps s on s.run_id = r.id and s.kind = 'build' and s.status in ('pending', 'queued', 'running')
      where r.status in ('queued', 'planning', 'running')`;

    return {
      unknown: rows.some(
        (r) =>
          r.project === project &&
          (r.status !== "running" || (r.kind === "build" && r.drv === null)),
      ),
      drvs: [...new Set(rows.flatMap((r) => (r.drv === null ? [] : [r.drv])))],
    };
  }).pipe(Effect.orDie);

/**
 * Whether a superseded run's deploy of step `name` with `key` should stop: another active run of its
 * branch or pull request builds that step with another key, and no active run of the project has a step
 * that hasn't ended, may take an earlier result (`reusable`) and has this key. A newer run that fails before it knows its key, or still plans,
 * stops nothing.
 */
export const builtInstead = (run: RunRow, name: string, key: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* sql<{ readonly other: number; readonly same: number }>`
      select
        exists (select 1 from runs r join steps s on s.run_id = r.id
          where r.project = ${run.project} and r.id != ${run.id} and r.status in ('queued', 'planning', 'running')
            and r.branch is ${run.branch} and r.pr is ${run.pr} and s.name = ${name} and s.status in ('pending', 'queued', 'running') and s.key != ${key}) as other,
        exists (select 1 from runs r join steps s on s.run_id = r.id
          where r.project = ${run.project} and r.id != ${run.id} and r.status in ('queued', 'planning', 'running')
            and s.key = ${key} and s.status in ('pending', 'queued', 'running')
            and json_extract(s.spec, '$.neverReuse') = 0
            and (r.reuse = 'all'
              or (r.reuse = 'builds' and json_array_length(s.spec, '$.task.outputs') > 0))) as same`;

    return rows[0]?.other === 1 && rows[0]?.same === 0;
  }).pipe(Effect.orDie);

/**
 * The active runs a new run of `sha` replaces, oldest first, since a newer revision makes them pointless: runs of older
 * revisions of the same pull request, or of the same branch for a push or a check. A push also replaces
 * scheduled runs of older revisions of its branch. Their deploys would skip anyway once the branch moved on,
 * and infra-589's hourly run built srv-1's old closure for hours next to the push that replaced it. A
 * revision is as old as its first run there, so a rerun or a trigger of an older one replaces nothing. A release
 * check replaces every other one of its project, whatever it checks, since they go before all other work. On the
 * default branch, a run of its head (`landing`) replaces those of other revisions with a lower number, and one
 * of an older revision, such as of a push the forge told late, none.
 */
export const replaced = (run: {
  readonly project: string;
  readonly number: number;
  readonly event: Domain.Event;
  readonly branch: string | null;
  readonly pr: number | null;
  readonly sha: string;
  readonly landing?: { readonly head: boolean };
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { project, number, event, branch, pr, sha, landing } = run;
    const tag = (name: string) => sql`event like ${`{"_tag":"${name}"%`}`;

    const same =
      pr !== null
        ? sql`pr = ${pr}`
        : event._tag === "Push"
          ? sql`branch = ${branch} and pr is null and (${tag("Push")} or ${tag("Schedule")})`
          : event._tag === "Check"
            ? sql`branch = ${branch} and pr is null and ${tag("Check")}`
            : null;

    if (same === null || landing?.head === false) return [];

    const before = Domain.isRelease(event)
      ? sql`number < ${number}`
      : landing === undefined
        ? sql`sha in (select sha from runs where project = ${project} and ${same} and created_at < (
            select min(created_at) from runs where project = ${project} and ${same} and sha = ${sha}))`
        : sql`sha != ${sha} and number < ${number}`;

    const older = yield* sql<{ readonly id: string }>`select id from runs
      where project = ${project} and ${same} and status in ('queued', 'planning', 'running') and ${before}
      order by +number`;

    return older.map((r) => r.id);
  }).pipe(Effect.orDie);

export const counts = (runIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (runIds.length === 0) return new Map<string, Record<string, number>>();
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* sql<{ run_id: string; status: string; n: number }>`select run_id,
        case when status = 'reused' and files_total = 0 then 'no-files' else status end as status, count(*) as n from steps
      where ${sql.in("run_id", runIds)} and kind != 'output' group by 1, 2`;

    const out = new Map<string, Record<string, number>>();

    for (const r of rows) {
      const c = out.get(r.run_id) ?? {};
      c[r.status] = r.n;
      out.set(r.run_id, c);
    }

    return out;
  }).pipe(Effect.orDie);

/**
 * The error tag of a step whose task said with its `skipCode` that not doing its work is no failure, or that
 * depends only on such skipped steps. Any other skip, such as a stale deploy's, has the tag `Skipped` and says
 * nothing about the step.
 */
export const skippedByTask = "SkippedByTask";

export const runsWithCounts = (rows: ReadonlyArray<RunRow>) =>
  Effect.map(counts(rows.map((r) => r.id)), (c) => rows.map((r) => run(r, c.get(r.id) ?? {})));

/**
 * The deploys `run` waits for when they are all it waits for and their hosts' agents are away, such as a
 * deploy of a laptop that sleeps for days, or null: it runs, and each of its queued and running steps is a
 * deploy of such a host. Its pending steps wait for those, or as setups for the tasks that would ask for
 * them. One whose upstream just ended is queued within a few statements.
 */
export const awayOnly = (
  run: { readonly id: string; readonly status: string },
  awaySince: (host: string) => Effect.Effect<Away | null>,
) =>
  Effect.gen(function* () {
    if (run.status !== "running") return null;
    const sql = yield* SqlClient.SqlClient;

    const steps = yield* sql<{
      name: string;
      host: string | null;
    }>`select name, json_extract(spec, '$.deploy.host') as host
      from steps where run_id = ${run.id} and status in ('queued', 'running') order by position`;

    const away: Array<Domain.AwayDeploy> = [];

    for (const { name, host } of steps) {
      const since = host === null ? null : yield* awaySince(host);

      if (host === null || since === null) return null;
      away.push({ step: name, host, ...since });
    }

    return away.length === 0 ? null : away;
  }).pipe(Effect.orDie);

/** `runsWithCounts`, each running run with the deploys it only waits for while their hosts are away (`awayOnly`). */
export const runsWithAway = (
  rows: ReadonlyArray<RunRow>,
  awaySince: (host: string) => Effect.Effect<Away | null>,
) =>
  Effect.flatMap(runsWithCounts(rows), (runs) =>
    Effect.forEach(runs, (run) =>
      Effect.map(awayOnly(run, awaySince), (away) => (away === null ? run : { ...run, away })),
    ),
  );

export interface TestRow {
  readonly run_id: string;
  readonly step: string;
  readonly suite: string;
  readonly name: string;
  readonly file: string | null;
  readonly status: Domain.TestResult["status"];
  readonly duration_ms: number;
  readonly message: string | null;
}

export const testResult = (row: TestRow, flaky: boolean): Domain.TestResult => ({
  runId: row.run_id,
  step: row.step,
  suite: row.suite,
  name: row.name,
  file: row.file,
  status: row.status,
  durationMs: row.duration_ms,
  message: row.message,
  flaky,
});

/** Failing tests of a step, without flakiness (that needs history; the run page computes it). */
export const failingTests = (runId: string, step: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* sql<TestRow>`select * from tests where run_id = ${runId} and step = ${step}
      and status in ('failed', 'timeout') and superseded = 0 limit 200`;

    return rows.map((r) => testResult(r, false));
  }).pipe(Effect.orDie);

// oxlint-disable-next-line typescript/consistent-type-definitions -- `sql.insert` takes a `Record<string, unknown>`, which an interface doesn't satisfy
export type DeploymentRow = {
  readonly project: string;
  readonly host: string;
  readonly revision: string;
  readonly store_path: string;
  readonly run_id: string;
  readonly at: number;
};

export const deployment = (row: DeploymentRow): Domain.DeploymentRecord => ({
  project: row.project,
  host: row.host,
  revision: row.revision,
  storePath: row.store_path,
  runId: row.run_id,
  runNumber: runNumber(row.run_id),
  at: row.at,
});
