import { BunSocketServer } from "@effect/platform-bun";
import type { Domain } from "@calder-ci/api";
import { Event } from "@calder-ci/core";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Scope from "effect/Scope";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as SqlClient from "effect/sql/SqlClient";
import { chmodSync, chownSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as Exec from "#/Exec.ts";
import {
  type EvaluatedBuilds,
  FleetRejected,
  type JobResult,
  type Pool,
  type RunInfo,
  Unauthorized,
  WorkerRpcs,
} from "#/Protocol.ts";
import * as Cache from "./Cache.ts";
import { Comments } from "./Comments.ts";
import { Config } from "./Config.ts";
import { Estimates } from "./Estimates.ts";
import * as Fleet from "./Fleet.ts";
import { Hosting, type Pull, Pulls } from "./Forge.ts";
import { type ActiveJob, Jobs, notStarted, workersGroup } from "./Jobs.ts";
import * as Landing from "./Landing.ts";
import { Leases } from "./Leases.ts";
import { Live } from "./Live.ts";
import { Mirror } from "./Mirror.ts";
import * as Outputs from "./Outputs.ts";
import { fetchWithin } from "#/StorePaths.ts";
import { Projects } from "./Projects.ts";
import * as Rows from "./Rows.ts";
import { named, tracked } from "./Stopping.ts";

/**
 * Which lease a deploy takes, and what its run must still be current against when its turn comes. A
 * task deploys its branch's head, so a run of another revision gives way, a rerun of an older one
 * included, but for a push's run of the default branch with the project's lease (Landing `current`). A
 * manual run is of the branch it was triggered on, a scheduled one of the default branch. A
 * task with a named lease (`lease: "testflight"`) takes the project's lease of that name, so it neither
 * waits for the project's other deploys nor holds them up. What another branch than the default one deploys
 * takes a lease of the branch's own, `<project>@<branch>`, or `<project>@<branch>:<name>`, so it never
 * replaces a deploy of the default branch or holds one up. No branch's name has a `:`. A pull
 * request's previews and their removal take the pull request's own lease, so they take turns without
 * waiting for the project's deploys; a preview deploys only while the pull request is open and its head
 * is the run's revision, so none follows the stage's removal, and removing it checks nothing. Actions
 * (`Release.promote`) check the head themselves; the default branch's also before they hold the lease.
 */
export const leaseOf = (
  run: Pick<RunInfo, "project" | "branch" | "event">,
  lease: boolean | string | undefined,
  defaultBranch: string | undefined,
) => {
  const event = run.event;

  if (lease === undefined || lease === false) return { key: run.project, current: null };

  if (event._tag === "PullRequest")
    return { key: `${run.project}#pr-${event.number}`, current: { pullRequest: event.number } };

  if (event._tag === "PullRequestClosed")
    return { key: `${run.project}#pr-${event.number}`, current: null };

  const [own, separator] = Rows.ofDefaultBranch(event, defaultBranch)
    ? [run.project, "#"]
    : [`${run.project}@${run.branch}`, ":"];

  const key = lease === true ? own : `${own}${separator}${lease}`;

  return { key, current: run.branch === null ? null : { branch: run.branch } };
};

/**
 * Why a run may not deploy `host` or try a system on it, or undefined when it may: only the projects the
 * controller's config lists for the host (`agents.deploys`) may, and only from their default branch in a run
 * Calder trusts, the default branch's pool (Rows `provenanceOf`), whose runs get its secrets. A host deploy
 * runs the system it names as root, so no other pipeline may name one.
 */
export const deployRefusal = (
  deploys: Readonly<Record<string, { readonly projects: ReadonlyArray<string> }>>,
  run: { readonly project: string; readonly provenance: Pool },
  host: string,
) =>
  deploys[host] === undefined
    ? `the controller's config lists no agent that deploys ${host}`
    : !deploys[host].projects.includes(run.project)
      ? `${run.project} may not deploy ${host} (agents.deploys in the controller's config)`
      : run.provenance === "trusted"
        ? `only ${run.project}'s default branch deploys ${host}`
        : run.provenance !== "default-branch"
          ? `a run Calder doesn't trust deploys no host, ${host} included`
          : undefined;

/** Why a preview of `revision` no longer deploys: its pull request closed, or moved on to another head. */
export const pullRequestStale = (
  number: number,
  pull: Pick<Pull, "state" | "sha">,
  revision: string,
) =>
  pull.state !== "open"
    ? `pull request #${number} is ${pull.state}`
    : pull.sha !== revision
      ? `pull request #${number} moved on to ${pull.sha.slice(0, 12)}`
      : undefined;

/** A step's job, which the calls of steps take. */
type StepJob = ActiveJob & { spec: Extract<ActiveJob["spec"], { readonly _tag: "Step" }> };

const isStep = (active: ActiveJob): active is StepJob => active.spec._tag === "Step";

/**
 * Takes the builds a run's evaluation reports before it ends (`evaluated`, Runs `layerCore`), and returns
 * the reported derivations it holds roots of.
 */
export class Reported extends Context.Service<
  Reported,
  {
    readonly reported: (
      runId: string,
      builds: EvaluatedBuilds,
      pool: Pool,
    ) => Effect.Effect<ReadonlyArray<string>>;
  }
>()("calder/controller/WorkerServer/Reported") {}

/** Lists each worker call in a stopping controller's report while the call runs. */
export class Tracked extends RpcMiddleware.Service<Tracked>()(
  "calder/controller/WorkerServer/Tracked",
) {}

/** The worker calls, each tracked; the worker socket and agents' `/worker` WebSocket serve them. */
export const TrackedRpcs = WorkerRpcs.middleware(Tracked);

export const tracking = Layer.succeed(Tracked)((effect, { rpc }) => tracked(rpc._tag, effect));

export const handlers = WorkerRpcs.toLayer(
  Effect.gen(function* () {
    const config = yield* Config;
    const jobs = yield* Jobs;
    const leases = yield* Leases;
    const fleet = yield* Fleet.Fleet;
    const live = yield* Live;
    const estimates = yield* Estimates;
    const hosting = yield* Hosting;
    const pulls = yield* Pulls;
    const sql = yield* SqlClient.SqlClient;
    const projects = yield* Projects;
    const cache = yield* Cache.Cache;
    const comments = yield* Comments;
    const spawner = yield* Exec.SpawnerTag;
    const { reported } = yield* Reported;
    const mirror = yield* Mirror;

    const db = <A>(effect: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
      effect.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

    /** Whether a default branch's run still deploys with `step` (Landing `current`). */
    const landing = (run: RunInfo, branch: string, step: string) => {
      const { stale, unsure, begin, head } = Landing.current(
        { ...run, sha: run.revision, branch, step },
        { hosting, mirror, repo: projects.get(run.project)!.repo },
      );

      return {
        stale: stale.pipe(Effect.provideService(SqlClient.SqlClient, sql)),
        unsure: unsure.pipe(Effect.provideService(SqlClient.SqlClient, sql)),
        begin: begin.pipe(Effect.provideService(SqlClient.SqlClient, sql)),
        head: head.pipe(Effect.provideService(SqlClient.SqlClient, sql)),
      };
    };

    const refuse = (reason: string) => Effect.fail(Unauthorized.make({ reason }));

    /** The job and its run, for calls only steps of trusted runs may make. */
    const trusted = (job: string, token: string) =>
      Effect.gen(function* () {
        const active = yield* jobs.authorize(job, token);

        if (!isStep(active) || active.spec.run.trust !== "trusted")
          return yield* refuse("only steps of trusted runs may do this");

        return active;
      });

    /**
     * A host deploy's worker from before promotions that asks for the host's lease, before it switches
     * anything, so its job never started: its step promotes instead (Runs' deploy branch). One that held the
     * lease before the restart goes on (`cachePublish`).
     */
    const promotesInstead = (active: StepJob) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(active.result, notStarted);

        return yield* refuse(`${active.spec.step} deploys its host through the host's reconciler`);
      });

    /** An action of a trusted run that declared `grants: { deploy: true }`, or a task that holds a lease. */
    const deployer = (job: string, token: string) =>
      Effect.gen(function* () {
        const active = yield* trusted(job, token);

        if (active.spec.deploy !== undefined) return yield* promotesInstead(active);
        const row = yield* db(Rows.loadStep(active.spec.run.id, active.spec.step));
        const spec = row === undefined ? undefined : Rows.spec(row);

        if (spec?.action?.deploy !== true && !Rows.leased(spec?.task))
          return yield* refuse(`${active.spec.step} has no deploy grant`);

        return active;
      });

    const runOf = (active: StepJob) => active.spec.run;

    const holding = (active: ActiveJob) => {
      const lease = active.lease;

      if (lease === undefined)
        return refuse("deploy calls need the project's lease (Fleet.deploying)");

      if (lease.targets === null) return refuse("a task's lease has no promotion endpoints");

      return Effect.succeed({
        ...lease,
        targets: lease.targets,
        fence: leases.fenceOf(lease.project, active.id),
      });
    };

    const targetUrl = (targets: ReadonlyArray<string>, host: string) =>
      targets.find((t) => Fleet.hostOf(t) === host);

    return {
      job: ({ job, token }) =>
        Effect.gen(function* () {
          const active = yield* jobs.authorize(job, token);

          // A worker fetches its job once, as it starts. The journal keeps no secrets or records, so one that
          // asks only after a restart can't have them: it runs again.
          if (active.adopted === true) {
            // An apply keeps it past the next restart, which then knows its switch never ran (Hosts.ts).
            if (active.spec._tag === "Apply")
              yield* db(
                sql`update jobs set result = ${JSON.stringify(notStarted)} where id = ${job} and result is null`,
              );
            yield* Deferred.succeed(active.result, notStarted);

            return yield* refuse("the controller restarted before this worker fetched its job");
          }

          return active.spec;
        }),
      events: ({ job, token, events, batch }) =>
        Effect.gen(function* () {
          const active = yield* jobs.authorize(job, token);
          // A worker whose connection dropped before the answer sends the batch again, and the first try may
          // have arrived: on srv-2, while the controller stalled, heartbeats reached the log up to four times.
          // The drop also interrupts this handler, so a batch it took is logged whole or the retry would lose the rest.
          // One batch at a time, so the retry is answered only once the first try's events are in.
          yield* active.delivering.withPermits(1)(
            Effect.uninterruptible(
              Effect.gen(function* () {
                if (batch !== undefined && batch <= (active.batch ?? 0)) return;

                const before = active.said;

                for (const event of events)
                  if (event._tag === "Log")
                    active.said = Math.max(active.said ?? event.timestamp, event.timestamp);

                const minute = (at: number | undefined) =>
                  at === undefined ? -1 : Math.floor(at / 60_000);

                // What the step's outcome reads of them, such as which of an `each` task's files failed, the
                // controller that adopts the worker replays.
                const kept = events.filter(
                  (e) => e._tag === "Tests" || e._tag === "Attempt" || e._tag === "Nix",
                );

                if (active.persisted && kept.length > 0)
                  yield* db(
                    // None once its job's row went, as a cleanup that didn't wait for this batch drops it.
                    sql`insert into job_events (job_id, batch, events)
                      select ${job}, ${batch ?? null}, ${JSON.stringify(kept)}
                      where exists (select 1 from jobs where id = ${job})`,
                  );

                yield* Effect.forEach(events, active.onEvent, { discard: true });

                // A persisted worker's journal row keeps its latest line to the minute, for the controller
                // that adopts it however this one stops: srv-2's controller has run until systemd's SIGKILL.
                if (active.persisted && minute(active.said) !== minute(before))
                  yield* sql`update jobs set said = ${active.said!} where id = ${job}`.pipe(
                    Effect.provideService(SqlClient.SqlClient, sql),
                    Effect.ignore,
                  );

                // Taken once it is in, which a retry of it waits for.
                if (batch !== undefined) active.batch = batch;
              }),
            ),
          );
        }),
      finish: ({ job, token, result: reported, memoryPeakBytes }) =>
        Effect.gen(function* () {
          const active = yield* jobs.authorize(job, token);

          // That a worker is gone only the controller says (Jobs `diedWith`): the job may run again for it, so
          // one that claimed it would run beside its next.
          const result: JobResult =
            reported._tag === "Died" ? { _tag: "Died", message: reported.message } : reported;

          // A job's own code shares its worker's unit, so it may send anything; only a size counts.
          if (
            memoryPeakBytes !== undefined &&
            Number.isSafeInteger(memoryPeakBytes) &&
            memoryPeakBytes > 0
          )
            active.memoryPeak = memoryPeakBytes;

          // The worker exits once it has the answer: a restart after that finds its result in the journal.
          if (active.keepsResult === true)
            yield* db(sql`update jobs set result = ${JSON.stringify(result)} where id = ${job}`);
          yield* Deferred.succeed(active.result, result);
        }),
      evaluated: ({ job, token, derivations, uses }) =>
        Effect.gen(function* () {
          const { spec, pool } = yield* jobs.authorize(job, token);

          if (spec._tag !== "Step") return [];
          // A worker reports only its own evaluation's builds, which an audit's and other jobs' have none of.
          const own = new Set((spec.evaluate?.builds ?? []).map((b) => b.name));

          const of = <A>(byName: Readonly<Record<string, A>>) =>
            Object.fromEntries(Object.entries(byName).filter(([name]) => own.has(name)));

          return yield* reported(
            spec.run.id,
            { derivations: of(derivations), uses: of(uses) },
            pool,
          );
        }),
      gitHead: ({ job, token, branch }) =>
        Effect.gen(function* () {
          const active = yield* trusted(job, token);

          const run = runOf(active);
          const { repo, defaultBranch } = projects.get(run.project)!;

          // A job that holds the project's lease asks whether its run still deploys (Landing `current`).
          if (
            branch === defaultBranch &&
            run.branch === branch &&
            active.lease?.project === run.project
          ) {
            const step = active.spec._tag === "Step" ? active.spec.step : "";

            return yield* landing(run, branch, step).head;
          }

          return yield* hosting.head(repo, branch);
        }),
      cachePublish: ({ job, token, path, artifact, system }) =>
        Effect.gen(function* () {
          const active = yield* trusted(job, token);

          // Its system is in the cache already, as the controller before promotions answered: it goes on to
          // the switch it holds the host for (Hosts `deploying`).
          if (active.spec.deploy !== undefined)
            return path === active.spec.deploy.system
              ? undefined
              : yield* refuse(`a deploy of ${active.spec.deploy.host} publishes only its system`);

          if (Cache.hashOf(path) === undefined)
            return yield* Effect.die(new Error(`not a store path: ${path}`));
          const lease = active.lease;

          if (lease === undefined)
            return yield* refuse(
              "publishing a release needs the project's lease (Fleet.deploying)",
            );

          // A task's stack decides where it deploys, so the artifacts it declares always go to the cache,
          // each kept as that artifact's release of the step in a run of the default branch; another branch's
          // and a pull request's keep none. A promotion's targets say whether a host other than this one
          // substitutes the release.
          const task = lease.targets === null;

          if (system !== undefined && (task || !(lease.systems ?? []).includes(system))) {
            return yield* refuse(`no target of the lease runs ${system}`);
          }

          if (!task && !Cache.leavesHost(lease.targets!, config.host)) return;
          const project = active.spec.run.project;

          // A promotion keeps a release per system: the controller's as the project's, others with the system.
          const pin = !task
            ? system === undefined || system === config.system
              ? project
              : Cache.pinName(`${project}-${system}`)
            : lease.project === project &&
                artifact !== undefined &&
                Rows.ofDefaultBranch(active.spec.run.event, projects.get(project)!.defaultBranch)
              ? Cache.pinName(`${project}-${active.spec.step}-${artifact}`)
              : undefined;

          // Whether this host reads the path too: a task here does as its command runs, and so does a promotion's
          // deploy to this host.
          const here = task
            ? !active.remote
            : (system ?? config.system) === config.system &&
              lease.targets!.some((target) => Fleet.hostOf(target) === config.host);

          // What another host built is in the binary cache and was never here, or this store collected it. Fetching
          // it would only copy it back, so the cache keeps it as the release, and nothing more.
          if ((pin === undefined || !here) && !existsSync(path) && (yield* cache.has(path))) {
            if (pin !== undefined)
              yield* cache.pin(pin, path).pipe(
                Effect.mapError(
                  (e) => new Error(`keeping ${path} in the binary cache failed: ${e.reason}`),
                ),
                Effect.orDie,
              );

            return;
          }

          // Publishing signs what this store holds. A build reused from the binary cache, such as one this store
          // lost to its nightly collection, comes back from there first and stays until the run ends. The job holds
          // its deploy lease meanwhile, so a fetch doesn't go on for good (`fetchWithin`). A stop signal
          // ends the fetch without failing it, as it does a publish (Cache `publish`).
          if (!existsSync(path)) {
            yield* Outputs.realiseBuilt(config.stateDir, active.spec.run.id, path).pipe(
              Effect.provideService(Exec.SpawnerTag, spawner),
              Effect.catchIf(Exec.stopped, () => Effect.interrupt),
              Effect.timeoutOrElse({
                duration: fetchWithin,
                orElse: () =>
                  Effect.fail(
                    Exec.CommandFailed.make({
                      command: `nix-store --realise ${path}`,
                      exitCode: -1,
                      stderr: `timed out after ${fetchWithin}`,
                    }),
                  ),
              }),
              Effect.mapError(
                (e) =>
                  new Error(
                    `${path} isn't in this store, and fetching it from the binary cache failed; \`calder rerun ${active.spec.run.id}\` builds it again: ${e.message}`,
                  ),
              ),
              Effect.orDie,
            );
          }

          yield* cache.publish(path, { ...(pin === undefined ? {} : { pin }), urgent: task }).pipe(
            Effect.mapError(
              (e) => new Error(`publishing ${path} to the binary cache failed: ${e.message}`),
            ),
            Effect.orDie,
          );

          if (!(yield* cache.has(path)))
            return yield* Effect.die(
              new Error(`${path} is not in the binary cache after publishing`),
            );
        }),
      // A derivation's closure holds derivations and sources, which are content-addressed, so whoever asks for
      // it gets nothing the agent's Nix would take on trust; only its own build's, so a job can't fill the cache.
      cacheDerivation: ({ job, token }) =>
        Effect.gen(function* () {
          const active = yield* jobs.authorize(job, token);

          if (!active.remote || active.spec._tag !== "Step" || active.spec.derivation === null)
            return yield* refuse("only a build on an agent publishes its derivation");
          const drv = active.spec.derivation;

          if (Cache.hashOf(drv) === undefined)
            return yield* Effect.die(new Error(`not a store path: ${drv}`));

          // Its build waits for it, so it doesn't queue behind outputs that only share their builds.
          yield* cache.publish(drv, { urgent: true }).pipe(
            Effect.mapError(
              (e) => new Error(`publishing ${drv} to the binary cache failed: ${e.message}`),
            ),
            Effect.orDie,
          );
        }),
      pullRequestComment: ({ job, token, markdown }) =>
        Effect.gen(function* () {
          const active = yield* jobs.authorize(job, token);

          if (!isStep(active)) return yield* refuse("not a step");
          const run = runOf(active);
          const event = run.event as Domain.Event;

          if (event._tag !== "PullRequest") return yield* refuse("not a pull-request run");
          yield* comments.note(run.id, active.spec.step, markdown);
        }),
      stoppable: ({ job, token }) =>
        Effect.map(jobs.authorize(job, token), (active) => active.gate?.stoppable()),
      pass: ({ job, token }) =>
        Effect.map(jobs.authorize(job, token), (active) => active.gate?.pass() ?? true),
      fleetAcquire: ({ job, token, project }) =>
        Effect.gen(function* () {
          const active = yield* deployer(job, token);
          const { run, step } = active.spec;

          if (project !== run.project)
            return yield* refuse(`a run of ${run.project} can't deploy ${project}`);
          const row = yield* db(Rows.loadStep(run.id, step));
          const lease = row === undefined ? undefined : Rows.spec(row).task?.lease;
          const task = Rows.leased(row === undefined ? undefined : Rows.spec(row).task);
          const { repo, defaultBranch } = projects.get(project)!;

          // The lease of a promotion, which has target hosts. A task's has none, such as a preview's.
          if (!task && !Rows.ofDefaultBranch(run.event, defaultBranch)) {
            return yield* refuse(
              `${project} releases only from ${defaultBranch} (its pushes, schedules and manual runs), not from this ${Event.describe(run.event)}`,
            );
          }

          const { key, current } = leaseOf(run, lease, defaultBranch);

          // A default branch's run may deploy though the branch moved on, but never after a newer one began
          // (Landing). A promotion asks too, though it looks at the head again: a rerun of an old revision that
          // held the lease would count as the step's newest deploy.
          const lands =
            key === project && Rows.ofDefaultBranch(run.event, defaultBranch)
              ? landing(run, defaultBranch, step)
              : undefined;

          // Why the run no longer deploys what it was for; Leases treats a slow or failing Gitea as current.
          const stale =
            lands !== undefined
              ? lands.stale
              : current === null
                ? undefined
                : "branch" in current
                  ? hosting
                      .head(repo, current.branch)
                      .pipe(
                        Effect.map((head) =>
                          head === run.revision
                            ? undefined
                            : `${current.branch} moved on to ${head.slice(0, 12)}`,
                        ),
                      )
                  : pulls
                      .get(repo, current.pullRequest)
                      .pipe(
                        Effect.map((pull) =>
                          pullRequestStale(current.pullRequest, pull, run.revision),
                        ),
                      );

          const holder = leases.holder(key);

          const reason =
            holder === undefined || holder.job === active.id
              ? null
              : `the deploy lease, which #${holder.run} ${holder.step} holds`;

          // Said to the run's viewers too, as Runs' own waits are.
          const waits = (text: string | null) =>
            Effect.gen(function* () {
              const [changed] = yield* db(sql<Rows.StepRow>`update steps set waiting = ${text}
                where run_id = ${run.id} and name = ${step} returning *`);

              if (changed === undefined) return;
              const expected = (yield* estimates.steps(run.project)).get(step) ?? null;
              yield* live.publish({
                _tag: "StepChanged",
                step: Rows.step(changed, expected),
                failingTests: [],
              });
            });

          if (reason !== null) yield* waits(reason);

          const grant = yield* Effect.uninterruptibleMask((restore) =>
            restore(
              leases.acquire(key, {
                job: active.id,
                run: run.number,
                step,
                ...(stale === undefined ? {} : { stale }),
                ...(lands === undefined ? {} : { unsure: lands.unsure, begin: lands.begin }),
              }),
            ).pipe(
              // Released when the job ends, however it ends, and at once if it already has.
              Effect.tap((grant) =>
                grant._tag === "Held"
                  ? Scope.addFinalizer(active.scope, leases.release(key, active.id))
                  : Effect.void,
              ),
            ),
          );

          if (reason !== null) yield* waits(null);

          if (grant._tag !== "Held" && lands !== undefined) yield* db(Landing.giveWay(run.id));

          // An action hears that a newer run replaced it, the one reason to give way it knows.
          if (grant._tag === "Stale" && !task) return { _tag: "Replaced" as const, by: run.number };

          if (grant._tag !== "Held") return grant;

          // A task deploys through its own tool, such as an Alchemy stack, so the promotion endpoints don't
          // matter to it: asking them would wait up to a minute for one that doesn't answer.
          if (task) {
            active.lease = { project: key, app: project, targets: null };
            yield* leases.keep(key, active.id, active.lease);

            return { _tag: "Held" as const, fence: grant.fence, targets: [], unreachable: [] };
          }

          const { targets, unreachable } = yield* fleet.deployTargets(projects.get(project)!);

          active.lease = {
            project,
            app: project,
            targets: targets.map((t) => t.url),
            systems: [...new Set(targets.map((t) => t.system))],
          };
          yield* leases.keep(key, active.id, active.lease);

          return {
            _tag: "Held" as const,
            fence: grant.fence,
            targets: targets.map((t) => ({ host: Fleet.hostOf(t.url), system: t.system })),
            unreachable: unreachable.map(Fleet.hostOf),
          };
        }),
      fleetRelease: ({ job, token }) =>
        Effect.gen(function* () {
          const active = yield* jobs.authorize(job, token);

          if (active.lease !== undefined) yield* leases.release(active.lease.project, active.id);
          active.lease = undefined;
        }),
      fleetPreflight: ({ job, token, target, descriptor }) =>
        Effect.gen(function* () {
          const active = yield* deployer(job, token);
          const { project, app, targets } = yield* holding(active);
          const url = targetUrl(targets, target);

          if (url === undefined)
            return yield* FleetRejected.make({
              target,
              status: 0,
              reason: `${target} is not a target of ${project}`,
            });
          const run = runOf(active);
          const parent = yield* stepSpan(run.id, active);
          yield* fleet.preflight(url, app, descriptor, parent);
        }),
      fleetDeploy: ({ job, token, target, revision, storePath }) =>
        Effect.gen(function* () {
          const active = yield* deployer(job, token);
          const { project, app, targets, fence } = yield* holding(active);

          if (fence === undefined) return yield* refuse("the lease was lost");
          const url = targetUrl(targets, target);

          if (url === undefined)
            return yield* FleetRejected.make({
              target,
              status: 0,
              reason: `${target} is not a target of ${project}`,
            });
          const run = runOf(active);

          if (revision !== run.revision)
            return yield* refuse("a run may only deploy its own revision");
          const parent = yield* stepSpan(run.id, active);
          yield* fleet.deploy(url, app, { revision, storePath, fence }, parent);

          const row: Rows.DeploymentRow = {
            project,
            host: target,
            revision,
            store_path: storePath,
            run_id: run.id,
            at: Date.now(),
          };

          yield* db(sql`insert into deployments ${sql.insert(row)}`);
          yield* live.publish({ _tag: "DeploymentRecorded", record: Rows.deployment(row) });
        }),
      fleetStatus: ({ job, token, target }) =>
        Effect.gen(function* () {
          const active = yield* deployer(job, token);
          const { project, app, targets } = yield* holding(active);
          const url = targetUrl(targets, target);

          if (url === undefined)
            return yield* FleetRejected.make({
              target,
              status: 0,
              reason: `${target} is not a target of ${project}`,
            });

          return yield* fleet.status(url, app);
        }),
    };

    function stepSpan(runId: string, active: ActiveJob) {
      return Effect.gen(function* () {
        const run = yield* db(Rows.loadRun(runId));

        const step =
          active.spec._tag === "Step"
            ? yield* db(Rows.loadStep(runId, active.spec.step))
            : undefined;

        return { traceId: run?.trace_id ?? "", spanId: step?.span_id ?? run?.span_id ?? "" };
      });
    }
  }),
);

/**
 * The worker calls' RPC server, over the protocol of the worker socket or of agents' `/worker` WebSocket. A
 * call that dies fails alone: Effect's server otherwise sends the defect to the whole connection, and the
 * worker's client fails its next calls with it too. On 8 Dec a publish that died that way failed its tower
 * deploy's lease release and result as well, so the worker exited without reporting, and the controller
 * counted the deploy lost and started it again.
 */
export const server = RpcServer.layer(TrackedRpcs, { disableFatalDefects: true }).pipe(
  Layer.provide(handlers),
  Layer.provide(tracking),
);

/**
 * Effect's socket protocol, except that a stop or a lost worker can interrupt an answer's write. Effect
 * 4.0's RpcServer writes a call's answer uninterruptibly once the handler ends, and its stop waits for
 * every such write. The socket's write waits for `drain` while the worker doesn't take the answer, and
 * forever once the socket has closed (Node's and Bun's `write` then returns false and emits nothing). From
 * 2026-11-11 on, srv-2's controller hung on this server at every stop during its own deploy, with no call
 * in flight, until systemd killed it. A write is interruptible only while it waits for `drain`, after the
 * socket took the whole answer, so a worker never gets part of one. This goes once Effect's write fails on
 * a closed socket and its RpcServer stops without waiting for answers.
 */
export const protocol = Layer.effect(RpcServer.Protocol)(
  Effect.map(RpcServer.makeProtocolSocketServer, (socket) => ({
    ...socket,
    send: (clientId, response, transferables) =>
      Effect.interruptible(socket.send(clientId, response, transferables)),
  })),
);

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* Config;
    const path = join(config.runtimeDir, "worker.sock");

    if (existsSync(path)) rmSync(path);

    const permissions = Layer.effectDiscard(
      Effect.sync(() => {
        chmodSync(path, 0o660);
        const group = workersGroup(config.jobs.mode);

        if (group !== undefined) chownSync(path, process.getuid!(), group);
      }),
    );

    const served = named("WorkerServer's RPC server", server).pipe(
      Layer.provide(protocol),
      Layer.provide(RpcSerialization.layerNdjson),
    );

    // Workers exit right after reporting, which resets their connection; that's not worth an error log.
    return Layer.provideMerge(permissions, served).pipe(
      Layer.provide(named("WorkerServer's socket", BunSocketServer.layer({ path }))),
      Layer.provide(Layer.succeed(References.UnhandledLogLevel, "Debug")),
    );
  }),
);
