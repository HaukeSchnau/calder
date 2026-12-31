import { Domain } from "@calder-ci/api";
import { Event } from "@calder-ci/core";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { Agents } from "./Agents.ts";
import { Config } from "./Config.ts";
import * as Counters from "./Counters.ts";
import { Hosting, Pulls } from "./Forge.ts";
import * as Landing from "./Landing.ts";
import { Live } from "./Live.ts";
import { Mirror } from "./Mirror.ts";
import { type Project, Projects } from "./Projects.ts";
import * as Rows from "./Rows.ts";
import { RunsCore } from "./Runs.ts";
import * as Telemetry from "./Telemetry.ts";
import * as Trust from "./Trust.ts";
import { steps, Waits } from "./Waits.ts";

export class RunError extends Schema.TaggedError<RunError>("calder/RunError")("RunError", {
  message: Schema.String,
}) {}

export interface RunInput {
  readonly project: string;
  readonly event: Domain.Event;
  readonly sha: string;
  /**
   * A pull request whose head lives in another repository, or code that runs like one: `create` adds the
   * branches a bot pushes (Trust.ts `untrusted`).
   */
  readonly fork?: boolean;
  /** The run this one reruns, whose passed steps it takes instead of running them again. */
  readonly rerunOf?: string;
}

/** Starting, cancelling and repeating runs. */
export class Runs extends Context.Service<
  Runs,
  {
    readonly create: (input: RunInput) => Effect.Effect<Domain.Run, RunError>;
    readonly cancel: (runId: string, reason: string) => Effect.Effect<void>;
    /**
     * Runs what failed in a run again, in the same run, also while it still runs: its failed and died steps
     * and what they blocked. A run with nothing that failed, without a plan or cancelled gets a new run of
     * its revision and event that takes what passed in it; with `force`, a new run that runs everything.
     */
    readonly rerun: (
      runId: string,
      options?: { readonly force?: boolean; readonly reason?: string },
    ) => Effect.Effect<Domain.Run, RunError>;
    /**
     * `create`, unless a run of the same project, revision and event exists: what the webhook and the
     * catch-up after a restart use, so one push never starts two runs.
     */
    readonly ensure: (input: RunInput) => Effect.Effect<Domain.Run, RunError>;
    /** Audits a project's footprint records (RunsCore's `audit`). */
    readonly audit: (project: string) => Effect.Effect<ReadonlyArray<Domain.AuditMismatch>>;
    /** Runs a job on this host that takes no slot once its memory has room for it (RunsCore's `local`). */
    readonly local: RunsCore["Service"]["local"];
  }
>()("calder/controller/Runs") {}

/**
 * The branch a run is of, which its deploy lease checks the revision against (WorkerServer `leaseOf`): a
 * manual run's is the branch it was triggered on, a schedule's the default branch.
 */
export const branchOf = (event: Domain.Event, defaultBranch: string) =>
  event._tag === "Push"
    ? event.branch
    : event._tag === "PullRequest"
      ? event.head
      : event._tag === "PullRequestClosed"
        ? event.base
        : event._tag === "Check"
          ? event.ref
          : event._tag === "Manual"
            ? (event.branch ?? defaultBranch)
            : defaultBranch;

/**
 * How long Calder waits for Gitea to say whether a run's commit is on the default branch (`within`), of the 5
 * minutes Gitea's own retries take, and how long after a restart's check found no answer it asks again
 * (`again`). `within` stays below the 10 minutes after which Jobs stops the adopted workers no step reattached.
 */
export const GiteaPatience = Context.Reference<{
  readonly within: Duration.Input;
  readonly again: Duration.Input;
}>("calder/controller/GiteaPatience", {
  defaultValue: () => ({ within: "2 minutes", again: "1 minute" }),
});

export const layer = Layer.effect(Runs)(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const core = yield* RunsCore;
    const mirror = yield* Mirror;
    const agents = yield* Agents;
    const hosting = yield* Hosting;
    const pulls = yield* Pulls;
    const live = yield* Live;
    const projects = yield* Projects;
    const waits = yield* Waits;
    const config = yield* Config;
    const patience = yield* GiteaPatience;

    const db = <A>(effect: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
      effect.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

    /** Per run, what keeps a retry (`rerun`) from slipping past the end of the run's driver. */
    const locks = new Map<string, Semaphore.Semaphore>();

    const lock = (runId: string) => {
      let one = locks.get(runId);

      if (one === undefined) {
        one = Semaphore.makeUnsafe(1);
        locks.set(runId, one);
      }

      return one;
    };

    /**
     * What the driver of a run being driven runs, by step: a step it started, until its `step` returned.
     * A retry takes the steps it reset out of `started`, so the driver starts them again.
     */
    interface Driver {
      readonly started: Set<string>;
      readonly running: Map<string, Deferred.Deferred<void>>;
      /**
       * Whether a build's output exists, as asked of the output path it had since a retry last reset it:
       * null until it answers.
       */
      readonly built: Map<string, { answer: boolean | null; readonly out: string }>;
    }

    /** Lets the driver start the steps a retry reset again, and ask anew whether their outputs exist. */
    const reset = (driver: Driver, names: ReadonlyArray<string>) => {
      for (const n of names) {
        driver.started.delete(n);
        driver.built.delete(n);
      }
    };

    /** Runs being driven. */
    const driving = new Map<string, Driver>();

    /** Waits until the `step`s of the run's steps `names` returned, which still report after their rows ended. */
    const returned = (driver: Driver, names: ReadonlyArray<string>) =>
      Effect.forEach(
        names.flatMap((n) => driver.running.get(n) ?? []),
        (done) => Deferred.await(done),
        { discard: true },
      );

    /**
     * Drives a run: its plan, then the steps by their rows. Whenever a step of the run changes, it starts
     * each step whose row hasn't ended and whose dependencies' rows ended and `step`s returned (a task asks
     * for its setups itself once it knows it runs), and once none runs and none can start, it runs again
     * the blocked steps whose dependencies passed on a retry, or it finishes the run. Every stage reads and
     * writes the journal and skips what already finished, so driving a run again after a restart continues
     * where it stopped, and a retry only resets rows.
     */
    const drive = (runId: string, driver: Driver) =>
      Effect.gen(function* () {
        const run = yield* db(Rows.loadRun(runId));

        // A run whose project is gone runs nothing, such as one created while Projects dropped it (`moved`).
        if (run !== undefined && projects.get(run.project) === undefined)
          yield* core.cancel(runId, `${run.project} is no longer a project`);
        const plan = yield* core.plan(runId);

        if (plan === null) {
          // Outside the lock: an adopted deploy may take a while.
          yield* core.settleAdopted(runId);
          yield* lock(runId).withPermits(1)(
            Effect.gen(function* () {
              const row = yield* db(Rows.loadRun(runId));

              if (row?.status === "cancelled") yield* core.finish(runId);
              driving.delete(runId);
            }),
          );

          return;
        }

        const kinds = new Map(plan.steps.map((s) => [s.name, s.kind]));

        // What each step waits for before it starts, which edges its run's evaluation adds later aren't
        // part of: `step` waits for those itself.
        const deps = new Map(
          plan.steps.map((s) => {
            const setups = Rows.setupsOf(s, (n) => kinds.get(n));

            return [
              s.name,
              [...s.needs, ...s.exits, ...s.after].filter((d) => !setups.includes(d)),
            ];
          }),
        );

        // A build whose output exists settles at once, without waiting for the builds it uses. Asked once
        // per attempt and output path, beside the driver's rounds, which the answer wakes: the store or the
        // cache may take seconds. One the run's evaluation leaves to later has its path once it's in.
        const ready = (
          name: string,
          ended: (n: string) => boolean,
          out: string | null,
          ask: (n: string, probe: { answer: boolean | null }) => void,
        ) => {
          if (deps.get(name)!.every(ended)) return true;

          if (out === null) return false;
          let probe = driver.built.get(name);

          if (probe?.out !== out) {
            probe = { answer: null, out };
            driver.built.set(name, probe);
            ask(name, probe);
          }

          return probe.answer === true;
        };

        const fibers = yield* FiberSet.make();
        // Steps the driver ran again because what blocked them passed, so a step blocked for another reason runs once.
        const reconciled = new Set<string>();
        /** What ends the wait of each step that waits for its dependencies. */
        const held = new Map<string, () => void>();

        const go = (name: string) => {
          held.get(name)?.();
          held.delete(name);
        };

        yield* Effect.addFinalizer(() => Effect.sync(() => [...held.keys()].forEach(go)));

        while (true) {
          const change = core.changes(runId);

          const next = yield* lock(runId).withPermits(1)(
            Effect.gen(function* () {
              // A step that returns while the rows are read leaves them behind (`ended`).
              const active = new Set(driver.running.keys());

              const rows = yield* db(
                sql<{
                  name: string;
                  status: Domain.StepStatus;
                  out: string | null;
                }>`select name, status, json_extract(spec, '$.build.out') as out from steps where run_id = ${runId}`,
              );

              const statuses = new Map(rows.map((r) => [r.name, r.status]));
              const outs = new Map(rows.map((r) => [r.name, r.out]));

              const ended = (n: string) =>
                Rows.terminal(statuses.get(n) ?? "blocked") && !driver.running.has(n);

              let launched = false;
              const asks: Array<[string, { answer: boolean | null }]> = [];

              for (const s of plan.steps) {
                if (driver.started.has(s.name) || ended(s.name)) {
                  go(s.name);
                  continue;
                }

                if (
                  !ready(s.name, ended, outs.get(s.name) ?? null, (n, probe) =>
                    asks.push([n, probe]),
                  )
                ) {
                  if (!held.has(s.name))
                    held.set(
                      s.name,
                      waits.begin(steps, () => "dependency"),
                    );
                  continue;
                }

                go(s.name);
                launched = true;
                const done = Deferred.makeUnsafe<void>();
                driver.started.add(s.name);
                driver.running.set(s.name, done);

                yield* FiberSet.run(
                  fibers,
                  core.step(runId, s.name).pipe(
                    Effect.ensuring(
                      Effect.suspend(() => {
                        if (driver.running.get(s.name) === done) driver.running.delete(s.name);

                        return Deferred.succeed(done, undefined).pipe(
                          Effect.andThen(core.changed(runId)),
                        );
                      }),
                    ),
                  ),
                );
              }

              // An answer to a probe that a retry replaced since goes nowhere.
              for (const [n, probe] of asks)
                yield* FiberSet.run(
                  fibers,
                  core.built(runId, n).pipe(
                    Effect.tap((answer) => Effect.sync(() => (probe.answer = answer))),
                    Effect.andThen(core.changed(runId)),
                  ),
                );

              // A step it started may have ended already, and so may one that ran as it read the rows: the
              // rows read above are behind.
              if (launched || [...active].some((n) => !driver.running.has(n)))
                return "again" as const;

              if (driver.running.size > 0) return "wait" as const;

              const again = (yield* core.unblocked(runId)).filter((n) => !reconciled.has(n));

              if (again.length > 0) {
                for (const n of again) reconciled.add(n);

                const names = yield* core.retry(runId, "what blocked it passed when it ran again", {
                  only: again,
                  quiet: true,
                });

                reset(driver, names);

                return "again" as const;
              }

              yield* core.finish(runId);
              driving.delete(runId);

              return "done" as const;
            }),
          );

          if (next === "done") return;

          if (next === "wait") yield* change;
        }
      }).pipe(
        Effect.scoped,
        Effect.catchCause((cause) =>
          Effect.logError(`driving ${runId} failed`, cause).pipe(
            Effect.andThen(Effect.sync(() => driving.delete(runId))),
          ),
        ),
      );

    const drivers = yield* FiberMap.make<string>();

    /** Drives `runId` unless a driver already does. A driver that has finished but not exited yet is replaced. */
    const start = (runId: string) =>
      Effect.suspend(() => {
        if (driving.has(runId)) return Effect.void;

        const driver: Driver = { started: new Set(), running: new Map(), built: new Map() };
        driving.set(runId, driver);

        return FiberMap.run(drivers, runId, drive(runId, driver)).pipe(Effect.asVoid);
      });

    /**
     * Why a run of the default branch at `sha` isn't one, null when it is or when `event` isn't of that branch,
     * and whether `sha` is the branch's `head`.
     * A run of the default branch may get its secrets and runs in its pool, so its commit must be the branch's
     * head at Gitea or one it descends from, not only where a webhook says: one signed with a leaked secret
     * could name any commit. Fails with why Calder can't tell, such as a Gitea that doesn't answer within
     * `GiteaPatience`'s `within`.
     */
    const offDefaultBranch = (project: Project, event: Domain.Event, sha: string) =>
      Effect.gen(function* () {
        if (!Rows.ofDefaultBranch(event, project.defaultBranch)) return { why: null, head: null };

        // A ref, or in a SHA-1 repository a longer name of hex digits, could name another commit by the time
        // the run plans than the one checked here; git reads 40 hex digits as a commit, never as a ref.
        if (!/^[0-9a-f]{40}$/.test(sha)) return { why: `${sha} is no full commit id`, head: null };
        const head = yield* hosting.head(project.repo, project.defaultBranch);

        const why = (yield* Landing.onBranch(mirror, project.name, head, sha))
          ? null
          : `${Event.describe(event)} of ${project.name} names ${sha.slice(0, 12)}, which isn't on ${project.defaultBranch} at Gitea (its head is ${head.slice(0, 12)})`;

        return { why, head: head === sha ? 1 : 0 };
      }).pipe(
        // git's fetch has no timeout of its own.
        Effect.timeout(patience.within),
        Effect.catchCause(() =>
          Effect.fail(
            `Calder couldn't ask Gitea whether ${sha.slice(0, 12)} is on ${project.defaultBranch}`,
          ),
        ),
      );

    /** `offDefaultBranch`, where not knowing is reason enough, as for a new run. */
    const notOnDefaultBranch = (project: Project, event: Domain.Event, sha: string) =>
      offDefaultBranch(project, event, sha).pipe(
        Effect.catch((why) => Effect.succeed({ why, head: null })),
      );

    /**
     * Why Calder wouldn't trust a run it trusted when it started (`create`), such as a run of renovate's
     * branch from before `untrustedBranches` named it; null when it still would.
     */
    const distrusted = (row: Rows.RunRow) => {
      const project = projects.get(row.project);

      if (row.fork === 1 || project === undefined) return null;
      const event = JSON.parse(row.event) as Domain.Event;
      const branch = branchOf(event, project.defaultBranch);

      return Trust.untrusted(config.untrustedBranches, event, branch, project.defaultBranch)
        ? `Calder no longer trusts ${branch} (untrustedBranches)`
        : null;
    };

    /** Cancels a run Calder no longer trusts, and stops what still runs for it. */
    const distrust = (runId: string, why: string) =>
      core.cancel(runId, why).pipe(Effect.andThen(core.settleAdopted(runId, { stop: true })));

    /**
     * Drives a run a restart interrupted, unless Calder no longer trusts the run's code or its commit isn't on
     * the default branch it claims, as a run from before Calder checked that might not be: those stop what
     * still runs for them. One that Gitea can't vouch for within `GiteaPatience` starts nothing new until it
     * does, such as for a branch that became the default since, while its workers run on and their steps take
     * their results: stopped, a host's deploy would stop mid-switch, and left alone, Jobs would stop it 10
     * minutes after the restart.
     */
    const resume = (r: Rows.RunRow) =>
      Effect.gen(function* () {
        const project = projects.get(r.project);
        const event = JSON.parse(r.event) as Domain.Event;
        const untrusted = distrusted(r);

        const ask =
          untrusted !== null ||
          r.status === "cancelled" ||
          r.trust !== "trusted" ||
          project === undefined
            ? Effect.succeed(untrusted)
            : offDefaultBranch(project, event, r.sha).pipe(
                Effect.tap(({ head }) => (head === 1 ? db(Landing.isHead(r.id)) : Effect.void)),
                Effect.map(({ why }) => why),
              );

        const first = yield* Effect.result(ask);
        let why = first._tag === "Success" ? first.success : null;

        if (first._tag === "Failure") {
          yield* Effect.logWarning(`${first.failure}, so ${r.id} waits for it`);

          // Asked again until it answers, unless the run is cancelled meanwhile, which needs no answer.
          const answered = Effect.gen(function* () {
            while (true) {
              yield* Effect.sleep(patience.again);

              if ((yield* db(Rows.loadRun(r.id)))?.status === "cancelled") return null;
              const again = yield* Effect.result(ask);

              if (again._tag === "Success") return again.success;
            }
          });

          [, why] = yield* Effect.all([core.settleAdopted(r.id), answered], { concurrency: 2 });
        }

        if (why !== null) yield* distrust(r.id, why);
        yield* start(r.id);
      }).pipe(Effect.catchCause((cause) => Effect.logError(`resuming ${r.id} failed`, cause)));

    yield* db(Landing.catchUp);

    // Each run on its own and beside the controller's start: Gitea, which the check asks, may take minutes,
    // and neither the agents connecting nor other runs' adopted workers wait for it.
    const unfinished = yield* db(sql<Rows.RunRow>`select * from runs
    where status in ('queued', 'planning', 'running') or (status = 'cancelled' and finished_at is null) order by created_at`);

    yield* Effect.forEach(unfinished, resume, { concurrency: "unbounded", discard: true }).pipe(
      Effect.forkScoped,
    );

    const create: Runs["Service"]["create"] = (input) =>
      Effect.gen(function* () {
        const project = projects.get(input.project);

        if (project === undefined)
          return yield* RunError.make({ message: `unknown project ${input.project}` });

        const commit = yield* mirror.commit(input.project, input.sha).pipe(
          Effect.catch(() =>
            mirror
              .fetch(input.project)
              .pipe(Effect.andThen(mirror.commit(input.project, input.sha))),
          ),
          Effect.mapError((e) =>
            RunError.make({ message: `revision ${input.sha} not found: ${e.message}` }),
          ),
        );

        const event = input.event;
        const branch = branchOf(event, project.defaultBranch);

        // Before the forge is asked: of two pushes told at once, the later number is of the later head (Landing).
        const number = yield* db(Counters.next(`run:${input.project}`));
        const { why: off, head } = yield* notOnDefaultBranch(project, event, input.sha);

        if (off !== null) return yield* RunError.make({ message: off });

        const fork =
          input.fork === true ||
          Trust.untrusted(config.untrustedBranches, event, branch, project.defaultBranch);

        const trust: Domain.Trust =
          event._tag === "PullRequest" || event._tag === "Check" || fork ? "pr" : "trusted";

        if (fork && input.fork !== true)
          yield* Effect.logInfo(
            `${Event.describe(event)} of ${input.project} at ${input.sha.slice(0, 12)} runs like a fork's pull request: Calder doesn't trust ${branch} (untrustedBranches)`,
          );

        const pr =
          event._tag === "PullRequest" || event._tag === "PullRequestClosed" ? event.number : null;

        // A run doesn't need its title, so a forge that can't say it doesn't keep it from starting.
        const title =
          pr === null
            ? null
            : yield* pulls.get(project.repo, pr).pipe(
                Effect.map((pull): string | null => pull.title),
                Effect.catchDefect(() => Effect.succeed(null)),
              );

        const id = `${input.project}-${number}`;
        const now = Date.now();
        // From the run's row to its driver as one: a run without a driver would wait for good, also when the
        // caller goes away meanwhile.
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* db(sql`insert into runs (id, project, number, event, sha, branch, pr, title, commit_title, author, change_id, commit_time,
              trust, status, created_at, trace_id, span_id, fork, tree, rerun_of, head)
            values (${id}, ${input.project}, ${number}, ${JSON.stringify(event)}, ${input.sha}, ${branch}, ${pr}, ${title}, ${commit.title},
              ${commit.author}, ${commit.changeId}, ${commit.timestamp}, ${trust}, 'queued', ${now}, ${Telemetry.traceId()}, ${Telemetry.spanId()},
              ${fork ? 1 : 0}, ${commit.tree === "" ? null : commit.tree}, ${input.rerunOf ?? null}, ${head})`);

            const older = yield* db(
              Rows.replaced({
                project: input.project,
                number,
                event,
                branch,
                pr,
                sha: input.sha,
                ...(head === null ? {} : { landing: { head: head === 1 } }),
              }),
            );

            // The default branch's oldest run that still deploys goes on beside this one, or nothing would
            // reach the deployment while something merges more often than a run takes.
            const landing =
              event._tag === "Push" && event.branch === project.defaultBranch
                ? yield* db(
                    Landing.oldest(older, agents.awaySince, (sha) =>
                      mirror.contains(project.name, input.sha, sha),
                    ),
                  )
                : undefined;

            yield* Effect.forEach(
              older.filter((one) => one !== landing),
              (one) => core.supersede(one, `superseded by #${number}`),
              { discard: true },
            );

            yield* start(id);
          }),
        );
        const row = yield* db(Rows.loadRun(id));
        const run = Rows.run(row!);
        yield* live.publish({ _tag: "RunChanged", run });

        return run;
      });

    const ensuring = new Set<string>();

    const ensure: Runs["Service"]["ensure"] = (input) =>
      Effect.gen(function* () {
        const event = JSON.stringify(input.event);
        const key = `${input.project}|${input.sha}|${event}`;

        const existing =
          yield* db(sql<Rows.RunRow>`select * from runs where project = ${input.project} and sha = ${input.sha}
        and event = ${event} order by created_at desc limit 1`);

        if (existing[0] !== undefined) return Rows.run(existing[0]);

        if (ensuring.has(key))
          return yield* RunError.make({ message: `a run of ${key} is starting` });
        ensuring.add(key);

        return yield* create(input).pipe(Effect.ensuring(Effect.sync(() => ensuring.delete(key))));
      });

    return {
      create,
      ensure,
      cancel: core.cancel,
      local: core.local,
      audit: (project) =>
        Effect.map(core.audit(project), (mismatches) =>
          mismatches.map((m) => ({
            attr: m.attr,
            revision: "",
            at: Date.now(),
            recorded: m.recorded?.drv ?? null,
            evaluated: m.evaluated?.drv ?? null,
            missed: m.missed,
          })),
        ),
      rerun: (runId, options = {}) =>
        Effect.gen(function* () {
          const row = yield* db(Rows.loadRun(runId));

          if (row === undefined) return yield* RunError.make({ message: `no run ${runId}` });
          const project = projects.get(row.project);

          // Checked also for a retry in place, which `create` doesn't see.
          if (project === undefined)
            return yield* RunError.make({ message: `${row.project} is no longer a project` });

          if (row.trust === "trusted") {
            const { why: off, head } = yield* notOnDefaultBranch(
              project,
              JSON.parse(row.event) as Domain.Event,
              row.sha,
            );

            if (off !== null) return yield* RunError.make({ message: off });

            if (head === 1) yield* db(Landing.isHead(runId));
          }

          // A run whose code Calder no longer trusts doesn't run again as it was: a new run of it does.
          if (
            options.force !== true &&
            (yield* db(Rows.hasPlan(runId))) &&
            row.status !== "cancelled" &&
            distrusted(row) === null
          ) {
            const reason = options.reason ?? "calder rerun";

            // The steps it reset run again even when the caller goes away, such as a CLI interrupted while
            // Gitea is slow to take the statuses that say so: left pending, they would only end cancelled.
            const retried = yield* Effect.uninterruptible(
              lock(runId).withPermits(1)(
                Effect.gen(function* () {
                  const driver = driving.get(runId);

                  const names = yield* core.retry(runId, reason, {
                    settled: (names) =>
                      driver === undefined ? Effect.void : returned(driver, names),
                  });

                  if (names.length === 0) return names;

                  // The run's driver starts them again; one that ended starts anew.
                  if (driver !== undefined) reset(driver, names);
                  else yield* start(runId);

                  return names;
                }),
              ),
            );

            if (retried.length > 0) return Rows.run((yield* db(Rows.loadRun(runId)))!);

            if (!Domain.ended.has(row.status))
              return yield* RunError.make({
                message: `nothing of ${runId} failed so far, so there is nothing to run again yet`,
              });
          }

          return yield* create({
            project: row.project,
            event: JSON.parse(row.event) as Domain.Event,
            sha: row.sha,
            fork: row.fork === 1,
            ...(options.force === true ? {} : { rerunOf: runId }),
          });
        }),
    };
  }),
);
