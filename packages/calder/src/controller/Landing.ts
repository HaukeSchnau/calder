import type { Domain } from "@calder-ci/api";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { Away } from "./Agents.ts";
import type { Hosting, Repo } from "./Forge.ts";
import type { Mirror } from "./Mirror.ts";
import type { PlannedStep } from "#/Protocol.ts";
import * as Rows from "./Rows.ts";

// How what a default branch merged reaches its deployment however often something merges. A push doesn't
// supersede the branch's oldest run that still deploys (`oldest`), and that run may deploy although the branch
// moved on meanwhile (`current`), but never after a newer revision's run began to. A run's row says whether its
// revision was the branch's head once the run had its number (`head`), which orders revisions, whether it began to
// deploy (`began`), and whether it gave a deploy up (`gave_way`), which is for good.

/**
 * Whether a step deploys under the project's own lease or to a host. A step with a lease of its own, such as a
 * store upload that takes hours, isn't what a push waits for.
 */
const deploys = (step: PlannedStep) =>
  step.task?.lease === true ||
  step.action?.deploy === true ||
  ((step.deploy ?? null) !== null && step.deploy?.trial !== true);

const open = (step: Rows.StepRow | undefined) =>
  step !== undefined && ["pending", "queued", "running"].includes(step.status);

type Steps = ReadonlyMap<string, Rows.StepRow>;

/** The step's direct dependencies that have to pass, as Runs `step` asks them. */
const upstream = (step: Rows.StepRow) => {
  const spec = Rows.spec(step);

  return [...spec.needs, ...spec.after];
};

/** Whether the step may start now: what it needs passed, and what it only waits for ended. */
const ready = (step: Rows.StepRow, steps: Steps) =>
  upstream(step).every((name) => Rows.succeeded(steps.get(name)?.status ?? "blocked")) &&
  Rows.spec(step).exits.every((name) => !open(steps.get(name)));

/** Whether a step the given one waits for, through others too, ended without passing, so it never starts. */
const blocked = (step: Rows.StepRow, steps: Steps) => {
  const seen = new Set(upstream(step));

  for (const name of seen) {
    const of = steps.get(name);

    if (of === undefined || (!open(of) && !Rows.succeeded(of.status))) return true;

    if (open(of)) for (const dep of upstream(of)) seen.add(dep);
  }

  return false;
};

/** A run of the default branch that asks whether it still deploys. */
export interface Asking {
  readonly id: string;
  readonly project: string;
  readonly number: number;
  readonly sha: string;
  readonly branch: string;
  readonly event: Domain.Event;
  /** The deploy it asks for. */
  readonly step: string;
}

/** The runs that name the branch. Only its own ever have `head`: a pull request's and a check's don't. */
const ofBranch = (sql: SqlClient.SqlClient, run: Pick<Asking, "project" | "branch">) =>
  sql`project = ${run.project} and branch = ${run.branch}`;

/** What a run's row says of whether it deploys. */
interface Facts {
  readonly id: string;
  readonly number: number;
  readonly sha: string;
  readonly event: string;
  readonly status: string;
  readonly head: number | null;
  readonly began: string | null;
  readonly gave_way: number | null;
  readonly retries: number;
  readonly rerun_of: string | null;
}

const facts = (sql: SqlClient.SqlClient) =>
  sql`select id, number, sha, event, status, head, began, gave_way, retries, rerun_of from runs`;

/** Undefined once Calder forgot the run, as it does one that planned and matched no rule. */
const own = (run: Pick<Asking, "id">) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<Facts>`${facts(sql)} where id = ${run.id}`;

    return row;
  }).pipe(Effect.orDie);

/**
 * The later runs of revisions newer than the run's, newest first: those that were the branch's head after the
 * run's revision last was, or, where nothing says that it was, than the run came. By number, since a clock may
 * stand still or step back. A rerun of an old revision, or a run whose push the forge told late, wasn't the head,
 * so it is no newer for its number.
 */
const newer = (run: Asking) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const mine = ofBranch(sql, run);

    return yield* sql<Facts>`${facts(sql)} where ${mine} and head = 1 and sha != ${run.sha}
        and number > coalesce((select max(number) from runs where ${mine} and head = 1 and sha = ${run.sha}), ${run.number})
        and (began is not null or status in ('queued', 'planning', 'running'))
      order by number desc`;
  }).pipe(Effect.orDie);

/** Why the run must not deploy any more, wherever its branch is, or undefined. */
const over = (run: Asking) =>
  Effect.gen(function* () {
    const row = yield* own(run);

    if (row === undefined) return `#${run.number} matched no rule`;

    if (row.status === "cancelled") return `#${run.number} was cancelled`;

    if (row.gave_way !== null) return `#${run.number} gave a deploy up before`;

    // A forge that says it is the head now may answer late. After a force-push back to it, a forced rerun deploys it.
    if (row.head === 0) return `${run.branch} was past #${run.number}'s revision as it came`;
    const by = (yield* newer(run)).find((r) => r.began !== null);

    return by === undefined
      ? undefined
      : `#${by.number} of a newer revision began to deploy with ${by.began}`;
  });

/**
 * Whether a run may deploy although its branch moved on: a push's run of what was the branch's head, that is no
 * rerun and never ran failed steps again.
 */
const follows = (row: Facts | undefined) =>
  row !== undefined &&
  row.event.startsWith('{"_tag":"Push"') &&
  row.head === 1 &&
  row.retries === 0 &&
  row.rerun_of === null;

/**
 * The newer run that has only the same deploy left, and may do it with the branch at `head`. It goes instead, so a
 * host doesn't switch twice within minutes.
 */
const about = (run: Asking, head: string) =>
  Effect.gen(function* () {
    for (const row of yield* newer(run)) {
      if (row.status !== "running" || row.gave_way !== null) continue;

      if (row.sha !== head && !follows(row)) continue;
      const steps = new Map((yield* Rows.loadSteps(row.id)).map((s) => [s.name, s]));
      const same = steps.get(run.step);

      if (same !== undefined && deploys(Rows.spec(same)) && open(same) && ready(same, steps))
        return `#${row.number} of a newer revision is about to deploy ${run.step}`;
    }

    return undefined;
  });

/**
 * Whether a run still brings its revision to the deployment: it planned, may deploy, and one of its deploys is
 * still to come, waits for no step that ended without passing, and not only for a host whose agent is away.
 */
const lands = (
  run: Asking,
  awaySince: (host: string) => Effect.Effect<Away | null>,
): Effect.Effect<boolean, never, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    if (!follows(yield* own(run)) || (yield* over(run)) !== undefined) return false;
    const rows = yield* Rows.loadSteps(run.id);
    const steps = new Map(rows.map((s) => [s.name, s]));

    for (const step of rows) {
      const spec = Rows.spec(step);

      if (!deploys(spec) || !open(step) || blocked(step, steps)) continue;

      // A promotion doesn't wait for the host.
      const host =
        step.status === "pending" || spec.deploy?.promote === true ? undefined : spec.deploy?.host;

      if (host === undefined || (yield* awaySince(host)) === null) return true;
    }

    return false;
  }).pipe(Effect.orDie);

/**
 * The first of `runs`, a default branch's older runs from the oldest, that still `lands`, and whose revision the
 * branch still has.
 */
export const oldest = (
  runs: ReadonlyArray<string>,
  awaySince: (host: string) => Effect.Effect<Away | null>,
  has: (sha: string) => Effect.Effect<boolean>,
) =>
  Effect.gen(function* () {
    for (const id of runs) {
      const run = yield* Rows.loadRun(id);

      if (run === undefined || run.branch === null) continue;
      const event = JSON.parse(run.event) as Domain.Event;

      const asking = { ...run, branch: run.branch, event, step: "" };

      if ((yield* lands(asking, awaySince)) && (yield* has(run.sha))) return id;
    }

    return undefined;
  });

/** Whether `sha` is on the branch whose head is `head`, which the mirror may not have yet. */
export const onBranch = (mirror: Mirror["Service"], project: string, head: string, sha: string) =>
  Effect.gen(function* () {
    const contains = Effect.suspend(() => mirror.contains(project, head, sha));

    return (
      head === sha ||
      (yield* contains) ||
      (yield* mirror.fetch(project).pipe(Effect.andThen(contains)))
    );
  });

/**
 * Notes that the run gave a deploy up to a newer one or its branch. It passes all the same, but deploys nothing
 * more and doesn't count as deployed (Delivery `deployedRun`).
 */
export const giveWay = (run: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`update runs set gave_way = 1 where id = ${run}`,
  ).pipe(Effect.orDie, Effect.asVoid);

/** Notes that the run gives way with the reason not to deploy, before anyone acts on it. */
const noted =
  (run: Asking) =>
  <R>(why: Effect.Effect<string | undefined, never, R>) =>
    Effect.tap(why, (why) => (why === undefined ? Effect.void : giveWay(run.id)));

/** Why the run doesn't deploy where the branch is at `head`, or undefined while it does. */
const refusal = <E>(run: Asking, head: string, on: Effect.Effect<boolean, E>) =>
  Effect.gen(function* () {
    const why = yield* over(run);

    if (why !== undefined) return why;

    if (head === run.sha) return yield* Effect.as(isHead(run.id), undefined);
    const moved = `${run.branch} moved on to ${head.slice(0, 12)}`;

    if (!follows(yield* own(run))) return moved;
    const soon = yield* about(run, head);

    if (soon !== undefined) return soon;

    // A force-push may have taken the revision off the branch. What git can't tell in time counts as that.
    const still = yield* on.pipe(
      Effect.timeout("5 seconds"),
      Effect.catchCause(() => Effect.succeed(false)),
    );

    return still ? undefined : moved;
  }).pipe(noted(run));

/** The newest revision Calder saw as the branch's head. */
const newest = (run: Asking) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const [row] = yield* sql<{ readonly sha: string }>`select sha from runs
      where ${ofBranch(sql, run)} and head = 1 order by number desc limit 1`;

    return row?.sha ?? run.sha;
  }).pipe(Effect.orDie);

/**
 * Notes that the run begins to deploy, or says why it doesn't after all. For the transaction that records the
 * deploy: a newer run may have begun one since the check, such as a host's, which takes no lease.
 */
export const begin = (run: Asking) =>
  Effect.gen(function* () {
    const why = yield* over(run);

    if (why !== undefined) return why;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`update runs set began = coalesce(began, ${run.step}) where id = ${run.id}`;

    return undefined;
  }).pipe(Effect.orDie, noted(run));

/** How git names no commit. */
const none = "0".repeat(40);

/** Whether a run of the project's default branch still deploys: why not, or undefined. */
export const current = (
  run: Asking,
  from: {
    readonly hosting: Hosting["Service"];
    readonly mirror: Mirror["Service"];
    readonly repo: Repo;
  },
) => {
  const asked = Effect.gen(function* () {
    // Only the forge's own answer: once it named the head, git's not telling in time says no (`refusal`), and
    // both together fit into what whoever hands out the deploy waits (Leases `staleAfter`).
    const head = yield* from.hosting
      .head(from.repo, run.branch)
      .pipe(Effect.timeout("4 seconds"), Effect.orDie);

    return {
      head,
      why: yield* refusal(run, head, onBranch(from.mirror, run.project, head, run.sha)),
    };
  });

  const known = Effect.gen(function* () {
    const head = yield* newest(run);

    return {
      head,
      why: yield* refusal(run, head, from.mirror.contains(run.project, head, run.sha)),
    };
  }).pipe(Effect.orDie);

  return {
    /** Asks the forge, and fails when it doesn't answer. */
    stale: Effect.map(asked, ({ why }) => why),
    /** The same rules without the forge: the newest revision Calder knows counts as the branch's head. */
    unsure: Effect.map(known, ({ why }) => why),
    begin: begin(run),
    /**
     * The branch's head as a job hears it that compares it with its run's revision: that revision while the
     * run still deploys, though the branch moved on, and another one, never it, once it doesn't. The job
     * waits 20 s for it (worker/Steps.ts `deploying`).
     */
    head: asked.pipe(
      Effect.catchCause(() => known),
      Effect.flatMap(({ head, why }) =>
        why === undefined
          ? Effect.succeed(run.sha)
          : head !== run.sha
            ? Effect.succeed(head)
            : // The forge's answer is older than what the run gives way to.
              Effect.map(newest(run), (newer) => (newer === run.sha ? none : newer)),
      ),
    ),
  };
};

/** Notes that the forge says the run's revision is the branch's head, unless its row says whether it was. */
export const isHead = (run: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`update runs set head = 1 where id = ${run} and head is null`,
  ).pipe(Effect.orDie, Effect.asVoid);

/**
 * Fills in what the rows of runs don't say, as a controller from before `began` and `head` left them: at each
 * start, since one may have run in between. A revision's first run counts as of the branch's head if one of the
 * revision's runs began a deploy, or if it may still deploy or came in the last days. A later one doesn't, even if
 * it had the lease: a promotion asked for the head only once it held it.
 */
export const catchUp = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const since = (yield* Clock.currentTimeMillis) - 2 * 86_400_000;
  // One may be of any revision, so it says nothing, nor does it make a push after it a later run.
  const manual = '{"_tag":"Manual"%';
  const leased = sql`select project || '-' || run from lease_steps`;
  const promoted = sql`select run_id from host_generations`;

  const deployed = sql`select same.id from runs as began join runs as same on same.project = began.project
    and same.sha = began.sha where began.id in (${leased}) or began.id in (${promoted})`;

  yield* sql`update runs set began = (select step from lease_steps where project = runs.project and run = runs.number)
    where began is null and id in (${leased})`;
  yield* sql`update runs set began = (select step from host_generations where run_id = runs.id)
    where began is null and id in (${promoted})`;
  // The `+` keeps SQLite on the revisions' index: the branch's would walk all of its earlier runs for each.
  yield* sql`update runs set head = 1 where head is null
    and (created_at > ${since} or status in ('queued', 'planning', 'running') or id in (${deployed}))
    and pr is null and trust = 'trusted' and rerun_of is null and event not like ${manual}
    and not exists (
      select 1 from runs as first where first.project = runs.project and +first.branch = runs.branch
        and first.pr is null and first.trust = 'trusted' and first.sha = runs.sha and first.number < runs.number
        and first.event not like ${manual})`;
}).pipe(Effect.orDie);
