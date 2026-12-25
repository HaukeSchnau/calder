import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Exec from "#/Exec.ts";
import { Jobs } from "#/controller/Jobs.ts";
import { layer as merges, Merges } from "#/controller/Merges.ts";
import { Mirror } from "#/controller/Mirror.ts";
import type { JobResult } from "#/Protocol.ts";
import { type Project, Projects } from "#/controller/Projects.ts";
import * as Statuses from "#/controller/Statuses.ts";
import { Runs } from "#/controller/Workflow.ts";
import { config } from "./config.ts";
import * as forge from "./forge.ts";
import { unused } from "./drive.ts";
import { insertRun as insertRunOf, insertStep, layer as sqlite } from "./sqlite.ts";

const pullRequest = (number: number, base = "main") =>
  JSON.stringify({ _tag: "PullRequest", number, base, head: "feature", fork: false });

/** A run of the pull request its id ends in, into main unless `event` says otherwise. */
const insertRun: typeof insertRunOf = (id, options) =>
  insertRunOf(id, { event: pullRequest(Number(id.slice(id.lastIndexOf("-") + 1))), ...options });

vi.mock("@effect/sql-sqlite-bun", () => ({}));

/**
 * Pull requests of app, up to date with main unless `contained` is false, whose head branch is `pr-<n>`.
 * Returns what Gitea merged and was told, the pull requests Calder updated, the trains it built, pushed and
 * ran, the merges it pushed to pull requests' branches, and the `generated` each of its merges and trains
 * was given.
 */
const setup = (
  options: {
    readonly contained?: boolean;
    readonly conflicts?: ReadonlyArray<number>;
    /** What main's newest push planned as `generated`. */
    readonly generated?: ReadonlyArray<string>;
    /** Pull requests whose head doesn't merge with the base when Calder merges the base into it. */
    readonly updateConflicts?: ReadonlyArray<number>;
    /** What `git merge-tree` of a head and the base says conflicts when `calder merge` asks again. */
    readonly conflictsNow?: { files: ReadonlyArray<string> | null };
    /** Pushes to the pull requests' branches fail, and the head moves to this when set. */
    readonly branchRefused?: { readonly movedTo?: string };
    /** What a generate job answers: each update's merge then builds its first output with it. */
    readonly generate?: JobResult;
    /** Happens while Calder makes a merge or a train. */
    readonly whileMerging?: Effect.Effect<void>;
    /** Happens while a merge job runs. */
    readonly whileJob?: Effect.Effect<void>;
    /** Pull request #1's head moves to this while Calder merges the base into it. */
    readonly movedWhileMerging?: string;
    /** Pull requests whose base is `release` now. */
    readonly retargeted?: ReadonlyArray<number>;
    readonly protected?: boolean;
    /** Pull requests whose head has no .calder/ci.ts. */
    readonly noPipeline?: ReadonlyArray<number>;
    /** Pull requests from a fork. */
    readonly forks?: ReadonlyArray<number>;
    /** Pull requests their forge doesn't offer Calder. */
    readonly unoffered?: ReadonlyArray<number>;
    /** What happens when the queue reads the base's head, which it does after the pull request. */
    readonly onBaseRead?: () => void;
    /** Reading the base's head dies, as a bug or a long Gitea outage makes it. */
    readonly baseDies?: boolean;
    /** Gitea refuses every merge with this message. */
    readonly mergeRefused?: string;
    /** Gitea takes statuses once this completes, and refuses to merge #1 without its head's `calder` success. */
    readonly statusesTaken?: Deferred.Deferred<void>;
  } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const merged: Array<number> = [];
    const comments: Array<string> = [];
    const updated: Array<number> = [];
    const pushed: Array<string> = [];
    const branches: Array<string> = [];
    const cancelled: Array<string> = [];
    const generated: Array<ReadonlyArray<string>> = [];
    /** The jobs Calder ran, and the commands it ran besides git's. */
    const ran: Array<string> = [];
    const link = join(mkdtempSync(join(tmpdir(), "calder-merges-")), "result");

    if (options.generated !== undefined) {
      yield* sql`insert into pipeline_generated (project, branch, generated, run_created_at)
        values ('app', 'main', ${JSON.stringify(options.generated)}, 0)`;
    }

    const state = { base: "main-sha", heads: {} as Record<number, string> };
    /** The commits whose run Gitea knows passed. */
    const green = new Set<string>();
    let built = 0;
    /** The runs Calder reran in place. */
    const reran: Array<string> = [];

    const trains = new Map<
      string,
      { base: string; heads: ReadonlyArray<{ pr: number; sha: string; tip: string }> }
    >();

    const project: Project = {
      name: "app",
      repo: "o/app",
      defaultBranch: "main",
      targets: null,
      secrets: {},
    };

    // `git merge-base --is-ancestor <a> <b>`: a head is in the base once a train with it was pushed there,
    // and the base is in every head unless `contained` is false.
    const landed = new Set<string>();

    const done = (code: number) =>
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });

    const spawner = ChildProcessSpawner.make((command) =>
      ChildProcess.isStandardCommand(command) && command.command === "nix"
        ? Effect.sync(() => {
            ran.push(`nix ${command.args.join(" ")}`);
            // Roots the store path after `--` at the `--out-link`.
            symlinkSync(
              command.args.at(-1)!,
              command.args[command.args.indexOf("--out-link") + 1]!,
            );

            return done(0);
          })
        : ChildProcess.isStandardCommand(command) && command.command === "git"
          ? Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.sync(() => {
                  const ancestor = command.args[command.args.length - 2] ?? "";

                  const yes = ancestor.startsWith("sha-")
                    ? landed.has(ancestor)
                    : options.contained !== false;

                  return ChildProcessSpawner.ExitCode(yes ? 0 : 1);
                }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                stdin: Sink.drain,
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
                unref: Effect.succeed(Effect.void),
              }),
            )
          : Effect.fail(
              PlatformError.systemError({ _tag: "NotFound", module: "test", method: "spawn" }),
            ),
    );

    const layer = merges.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(SqlClient.SqlClient)(sql),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(spawner),
          Layer.succeed(Projects)({
            get: () => project,
            all: () => [project],
            byRepo: unused,
            moved: unused,
          }),
          Layer.succeed(Mirror)({
            path: () => "/mirror",
            fetch: () => Effect.void,
            ref: unused,
            hasPipeline: (_project, sha) =>
              Effect.succeed(!(options.noPipeline ?? []).some((pr) => sha === `sha-${pr}`)),
            mergeBase: unused,
            branches: () => Effect.succeed(null),
            join: unused,
            pipelineTree: unused,
            commit: () => Effect.succeed({} as never),
            between: unused,
            contains: unused,
            pipelineDir: unused,
            flake: (_project, sha) => `git+file:///mirror?rev=${sha}`,
            byUrl: () => ({}),
            merge: (_project, ours, _theirs, _message, { generated: attr, build }) =>
              Effect.gen(function* () {
                generated.push(attr);
                yield* options.whileMerging ?? Effect.void;

                if (options.movedWhileMerging !== undefined)
                  state.heads[1] = options.movedWhileMerging;

                if (options.generate !== undefined) {
                  const failed = yield* build(`merge-${ours}`, attr[0]!, link).pipe(
                    Effect.flip,
                    Effect.option,
                  );

                  if (failed._tag === "Some")
                    return { refused: `generating ${attr[0]} failed: ${failed.value}` };
                }

                return (options.updateConflicts ?? []).some((pr) => ours === `sha-${pr}`)
                  ? { conflicts: ["fleet.ts"] }
                  : { sha: `update-${ours}` };
              }),
            conflicts: () => Effect.sync(() => options.conflictsNow?.files ?? null),
            // Train n's merge of its i-th member is train-n.i, and of its last train-n.
            train: (_project, base, heads, { generated: attr }, start = base) =>
              Effect.map(options.whileMerging ?? Effect.void, () => {
                generated.push(attr);
                const sha = `train-${++built}`;

                const kept = heads
                  .filter((h) => !(options.conflicts ?? []).includes(h.pr))
                  .map((h, i, all) => ({
                    ...h,
                    tip: i === all.length - 1 ? sha : `${sha}.${i + 1}`,
                  }));

                // One that goes on with a train that landed has its members too.
                const before = start === base ? [] : trains.get(base)!.heads;

                for (const [i, h] of kept.entries())
                  trains.set(h.tip, { base: start, heads: [...before, ...kept.slice(0, i + 1)] });

                return {
                  sha: kept.length === 0 ? null : sha,
                  conflicts: heads
                    .filter((h) => !kept.some((k) => k.pr === h.pr))
                    .map((h) => ({ pr: h.pr, refusal: { conflicts: ["fleet.ts"] } })),
                };
              }),
            trainOf: (_project, sha) => Effect.succeed(trains.get(sha) ?? { base: sha, heads: [] }),
            push: (_project, sha, ref, pushOptions) =>
              (options.protected === true && ref === "refs/heads/main") ||
              (options.branchRefused !== undefined && ref.startsWith("refs/heads/pr-"))
                ? Effect.suspend(() => {
                    const moved = options.branchRefused?.movedTo;

                    if (moved !== undefined)
                      state.heads[Number(ref.slice("refs/heads/pr-".length))] = moved;

                    return Effect.fail(
                      Exec.CommandFailed.make({
                        command: "git push",
                        exitCode: 1,
                        stderr: "protected branch",
                      }),
                    );
                  })
                : Effect.sync(() => {
                    const branch = /^refs\/heads\/pr-(\d+)$/.exec(ref);

                    if (branch !== null) {
                      updated.push(Number(branch[1]));

                      return void branches.push(`${sha} ${ref} from ${pushOptions?.lease}`);
                    }

                    pushed.push(`${sha} ${ref}`);

                    if (ref === "refs/heads/main") {
                      state.base = sha;

                      for (const head of trains.get(sha)!.heads) landed.add(head.sha);
                    }
                  }),
          }),
          Layer.succeed(Runs)({
            create: ({ project, event, sha }) =>
              Effect.gen(function* () {
                const id = `${project}-t${pushed.length}`;
                const branch = event._tag === "Check" ? event.ref : null;
                // After the requests, which the tests make at 1, 2, 3.
                yield* sql`insert into runs (id, project, number, event, sha, branch, commit_title, author, commit_time, trust, status, created_at,
              trace_id, span_id) values (${id}, ${project}, 0, ${JSON.stringify(event)}, ${sha}, ${branch}, 'title', 'hauke', 0, 'pr', 'running', ${100 + pushed.length}, 't', 's')`;

                return { id } as never;
              }).pipe(Effect.orDie),
            cancel: (runId) => Effect.sync(() => void cancelled.push(runId)),
            rerun: (runId) =>
              Effect.gen(function* () {
                reran.push(runId);
                yield* sql`update runs set status = 'running', retries = retries + 1 where id = ${runId}`;

                return { id: runId } as never;
              }).pipe(Effect.orDie),
            ensure: unused,
            audit: unused,
            local: (_claim, effect) => effect,
          }),
          forge.giteaWith(
            Statuses.layer.pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient)(sql))),
          )({
            pull: (_repo, pr) =>
              Effect.succeed({
                number: pr,
                title: "title",
                state: merged.includes(pr) ? "merged" : "open",
                sha: state.heads[pr] ?? `sha-${pr}`,
                head: `pr-${pr}`,
                base: (options.retargeted ?? []).includes(pr) ? "release" : "main",
                fork: (options.forks ?? []).includes(pr),
                offered: !(options.unoffered ?? []).includes(pr),
                draft: false,
              }),
            head: () =>
              options.baseDies === true
                ? Effect.die(new Error("reading main failed"))
                : Effect.sync(() => {
                    options.onBaseRead?.();

                    return state.base;
                  }),
            mergePull: (_repo, pr, sha) =>
              Effect.suspend(() => {
                if (options.statusesTaken !== undefined && pr === 1 && !green.has(sha))
                  return Effect.fail(
                    "not ready to merge: Not all required status checks successful",
                  );

                return options.mergeRefused === undefined
                  ? Effect.sync(() => void merged.push(pr))
                  : Effect.fail(options.mergeRefused);
              }),
            comment: (_repo, pr, body) =>
              Effect.sync(() => comments.push(`#${pr}: ${body}`)).pipe(Effect.as(1)),
            status: (_repo, sha, status) =>
              Effect.map(Deferred.await(options.statusesTaken!), () => {
                if (status.context === "calder" && status.state === "success") green.add(sha);
              }),
            repos: unused,
            hasFile: unused,
            repo: unused,
            openPulls: unused,
            closedPulls: unused,
          }),
          Layer.succeed(Jobs)({
            run: (spec, jobOptions) =>
              Effect.map(options.whileJob ?? Effect.void, () => {
                ran.push(
                  spec._tag === "Generate"
                    ? `${jobOptions.pool} ${spec.run.flake}#${spec.attr}`
                    : spec._tag,
                );

                return {
                  result: options.generate ?? { _tag: "Died", message: "no job" },
                  usage: { cpuSeconds: null, memoryPeakBytes: null },
                  id: "job",
                };
              }),
            adopted: () => [],
            reattach: unused,
            settled: unused,
            released: unused,
            abandon: unused,
            authorize: unused,
            get: () => undefined,
            active: () => [],
          }),
          config(),
        ),
      ),
    );

    return {
      sql,
      merged,
      comments,
      updated,
      pushed,
      branches,
      cancelled,
      reran,
      trains,
      generated,
      ran,
      link,
      state,
      layer,
    };
  });

/** Ends a train's run with a check that failed, as a pull request's code fails it. */
const failChecks = (run: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`update runs set status = 'failed' where id = ${run}`;
    yield* insertStep(run, "check", { status: "failed", exitCode: 1, errorTag: "TaskFailed" });
  });

describe("the merge queue", () => {
  it.live("merges a green pull request while one requested before it still runs", () =>
    Effect.gen(function* () {
      const { sql, merged, layer } = yield* setup();
      yield* insertRun("app-1", { at: 1, status: "running", sha: "sha-1" });
      yield* insertRun("app-2", { at: 2, status: "passed", sha: "sha-2" });
      yield* sql`update runs set pr = substr(id, 5)`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'waiting', null, 1), ('app', 2, 'main', 'waiting', null, 2)`;
      yield* Effect.gen(function* () {
        yield* Merges;
        yield* Effect.sleep("200 millis");
      }).pipe(Effect.provide(layer));
      expect(merged).toEqual([2]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.live("keeps a request's place when it is requested again", () =>
    Effect.gen(function* () {
      const { sql, layer } = yield* setup();
      yield* sql`insert into merges (project, pr, base, status, message, requested_at) values ('app', 1, 'main', 'updating', null, 1)`;

      const request = yield* Effect.gen(function* () {
        return yield* (yield* Merges).request("app", 1);
      }).pipe(Effect.provide(layer));

      expect(request).toMatchObject({ status: "updating", requestedAt: 1 });
    }).pipe(Effect.provide(sqlite)),
  );

  it.live(
    "says what Calder last refused when asking again queues a pull request, and keeps what it said of one that waits",
    () =>
      Effect.gen(function* () {
        const { sql, layer } = yield* setup();
        yield* sql`insert into merges (project, pr, base, status, message, requested_at, aside)
        values ('app', 1, 'main', 'failed', 'Gitea refused the merge: not allowed', 1, null),
          ('app', 2, 'main', 'waiting', 'set aside: merged into main alone, it fails app-t1', 2, 'sha-2'),
          ('app', 3, 'main', 'waiting', 'its run app-3 failed; Calder merges this once a rerun of it or a run of a new push passes', 3, null)`;
        // The queue's own pass, which may come first, says the same of it then.
        yield* insertRun("app-3", { at: 1, status: "failed", sha: "sha-3" });

        const requests = yield* Effect.gen(function* () {
          const queue = yield* Merges;

          return yield* Effect.forEach([1, 2, 3], (pr) => queue.request("app", pr));
        }).pipe(Effect.provide(layer));

        expect(requests).toMatchObject([
          { status: "waiting", message: null, refused: "Gitea refused the merge: not allowed" },
          {
            status: "waiting",
            message: null,
            refused: "set aside: merged into main alone, it fails app-t1",
          },
          { status: "waiting", message: expect.stringContaining("its run app-3 failed") },
        ]);
        expect(requests[2]).not.toHaveProperty("refused");
      }).pipe(Effect.provide(sqlite)),
  );

  it.live("refuses a pull request from a fork when it is requested", () =>
    Effect.gen(function* () {
      const { layer } = yield* setup({ forks: [1] });

      const refused = yield* Effect.gen(function* () {
        return yield* Effect.flip((yield* Merges).request("app", 1));
      }).pipe(Effect.provide(layer));

      expect(refused.reason).toBe("Calder merges pull requests from this repository only");
    }).pipe(Effect.provide(sqlite)),
  );

  it.live("refuses a pull request its forge doesn't offer Calder, also one queued before", () =>
    Effect.gen(function* () {
      const { sql, merged, layer } = yield* setup({ unoffered: [1, 2] });
      yield* insertRun("app-2", { at: 1, status: "passed", sha: "sha-2" });
      yield* sql`update runs set pr = 2`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at) values ('app', 2, 'main', 'waiting', null, 1)`;

      const refused = yield* Effect.gen(function* () {
        const queue = yield* Merges;
        yield* Effect.sleep("200 millis");

        return yield* Effect.flip(queue.request("app", 1));
      }).pipe(Effect.provide(layer));

      const reason = "neither the repository's owner nor a collaborator submitted it";
      expect(refused.reason).toBe(reason);
      expect(yield* sql`select pr, status, message from merges`).toEqual([
        { pr: 2, status: "failed", message: reason },
      ]);
      expect(merged).toEqual([]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.live("ends a request whose merge Gitea refuses with a comment that says why", () =>
    Effect.gen(function* () {
      const { sql, comments, layer } = yield* setup({ mergeRefused: "not allowed" });
      yield* insertRun("app-1", { at: 1, status: "passed", sha: "sha-1" });
      yield* sql`update runs set pr = 1`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at) values ('app', 1, 'main', 'waiting', null, 1)`;
      yield* Effect.gen(function* () {
        yield* Merges;
        yield* Effect.sleep("200 millis");
      }).pipe(Effect.provide(layer));
      expect(comments).toEqual([
        "#1: Calder didn't merge this: Gitea refused the merge: not allowed",
      ]);
      expect(yield* sql`select status, message from merges`).toEqual([
        { status: "failed", message: "Gitea refused the merge: not allowed" },
      ]);
    }).pipe(Effect.provide(sqlite)),
  );

  /** #1's run passed `ago` ms ago; the queue looks before Gitea took its result, and again once it has. */
  const beforeResult = ({ mergeRefused, ago = 0 }: { mergeRefused?: string; ago?: number } = {}) =>
    Effect.gen(function* () {
      const statusesTaken = yield* Deferred.make<void>();

      const { sql, merged, comments, layer } = yield* setup({
        statusesTaken,
        ...(mergeRefused === undefined ? {} : { mergeRefused }),
      });

      yield* insertRun("app-1", { at: 1, status: "passed", sha: "sha-1" });
      yield* sql`update runs set pr = 1`;
      yield* sql`insert into statuses (repo, sha, context, state, description, target_url, created_at, due_at)
        values ('o/app', 'sha-1', 'calder/test', 'success', 'passed', 'http://calder.test', ${Date.now() - ago}, 0),
          ('o/app', 'sha-1', 'calder', 'success', 'passed', 'http://calder.test', ${Date.now() - ago}, 0)`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at) values ('app', 1, 'main', 'waiting', null, 1)`;

      return yield* Effect.gen(function* () {
        const queue = yield* Merges;
        yield* TestClock.adjust("1 second");
        const early = { request: (yield* queue.list("app"))[0], comments: [...comments] };

        yield* Deferred.succeed(statusesTaken, undefined);
        yield* TestClock.adjust("30 seconds");

        return { early, request: (yield* queue.list("app"))[0], merged, comments };
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(sqlite));

  it.effect("merges a green pull request only once Gitea has its run's result", () =>
    Effect.gen(function* () {
      const { early, request, merged, comments } = yield* beforeResult();
      expect(early).toEqual({
        request: expect.objectContaining({ status: "waiting", message: null }),
        comments: [],
      });
      expect(request).toMatchObject({ status: "merged" });
      expect(merged).toEqual([1]);
      expect(comments).toEqual([]);
    }),
  );

  it.effect("ends a request Gitea refuses for another reason once it has the run's result", () =>
    Effect.gen(function* () {
      const why = "not ready to merge: Does not have enough approvals";
      const { early, request, merged, comments } = yield* beforeResult({ mergeRefused: why });
      expect(early.comments).toEqual([]);
      expect(request).toMatchObject({
        status: "failed",
        message: `Gitea refused the merge: ${why}`,
      });
      expect(merged).toEqual([]);
      expect(comments).toEqual([`#1: Calder didn't merge this: Gitea refused the merge: ${why}`]);
    }),
  );

  it.effect("waits ten minutes for Gitea to take a result, then says what Gitea refuses", () =>
    Effect.gen(function* () {
      const { early } = yield* beforeResult({ ago: 10 * 60_000 });
      expect(early.request).toMatchObject({
        status: "failed",
        message:
          "Gitea refused the merge: not ready to merge: Not all required status checks successful",
      });
    }),
  );

  it.effect("keeps the base for an updated pull request while Gitea lacks its result", () =>
    Effect.gen(function* () {
      const statusesTaken = yield* Deferred.make<void>();
      const { sql, merged, layer } = yield* setup({ statusesTaken });
      yield* insertRun("app-1", { at: 1, status: "passed", sha: "sha-1" });
      yield* insertRun("app-2", { at: 2, status: "passed", sha: "sha-2" });
      yield* sql`update runs set pr = substr(id, 5)`;
      yield* sql`insert into statuses (repo, sha, context, state, description, target_url, created_at, due_at)
        values ('o/app', 'sha-1', 'calder', 'success', 'passed', 'http://calder.test', ${Date.now()}, 0)`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'updating', null, 1), ('app', 2, 'main', 'waiting', null, 2)`;

      yield* Effect.gen(function* () {
        const queue = yield* Merges;
        yield* TestClock.adjust("1 second");
        expect(merged).toEqual([]);
        expect((yield* queue.queue("app"))[0]?.hold).toMatchObject({ _tag: "Update", pr: 1 });

        yield* Deferred.succeed(statusesTaken, undefined);
        yield* TestClock.adjust("30 seconds");
        expect(merged).toEqual([1, 2]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("ends a request that fails unexpectedly with a comment that says why", () =>
    Effect.gen(function* () {
      const { sql, comments, layer } = yield* setup({ baseDies: true });
      yield* insertRun("app-1", { at: 1, status: "passed", sha: "sha-1" });
      yield* sql`update runs set pr = 1`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at) values ('app', 1, 'main', 'waiting', null, 1)`;

      const request = yield* Effect.gen(function* () {
        const queue = yield* Merges;
        yield* TestClock.adjust("1 second");

        return (yield* queue.list("app"))[0];
      }).pipe(Effect.provide(layer));

      expect(request).toMatchObject({ status: "failed", message: "reading main failed" });
      expect(comments).toEqual(["#1: Calder didn't merge this: reading main failed"]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect(
    "keeps a request whose run failed, without holding its base, and merges it once a rerun passes",
    () =>
      Effect.gen(function* () {
        const { sql, merged, comments, layer } = yield* setup();
        yield* insertRun("app-1", { at: 1, status: "failed", sha: "sha-1" });
        yield* insertRun("app-2", { at: 2, status: "passed", sha: "sha-2" });
        yield* sql`update runs set pr = substr(id, 5)`;
        yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'waiting', null, 1), ('app', 2, 'main', 'waiting', null, 2)`;

        const request = yield* Effect.gen(function* () {
          const queue = yield* Merges;
          yield* TestClock.adjust("1 second");
          // Ticks every 30 s: the request stays, and Calder said why once.
          yield* TestClock.adjust("30 seconds");
          const held = (yield* queue.list("app")).find((r) => r.pr === 1);
          // The rerun in place passed.
          yield* sql`update runs set status = 'passed' where id = 'app-1'`;
          yield* TestClock.adjust("30 seconds");

          return held;
        }).pipe(Effect.provide(layer));

        expect(request).toMatchObject({
          status: "waiting",
          message: expect.stringContaining("its run app-1 failed"),
        });
        expect(merged).toEqual([2, 1]);
        expect(comments).toEqual([
          "#1: Calder didn't merge this yet: its run app-1 failed; Calder merges this once a rerun of it or a run of a new push passes.",
        ]);
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect(
    "doesn't merge the base into a pull request whose run failed, so a rerun of that run can still merge it",
    () =>
      Effect.gen(function* () {
        const { sql, comments, updated, layer } = yield* setup({ contained: false });
        yield* insertRun("app-1", { at: 1, status: "failed", sha: "sha-1" });
        yield* sql`update runs set pr = 1`;
        yield* sql`insert into merges (project, pr, base, status, message, requested_at) values ('app', 1, 'main', 'waiting', null, 1)`;

        const request = yield* Effect.gen(function* () {
          const queue = yield* Merges;
          yield* TestClock.adjust("31 seconds");

          return (yield* queue.list("app"))[0];
        }).pipe(Effect.provide(layer));

        expect(updated).toEqual([]);
        expect(request).toMatchObject({
          status: "waiting",
          message: expect.stringContaining("its run app-1 failed"),
        });
        expect(comments).toHaveLength(1);
      }).pipe(Effect.provide(sqlite)),
  );
  it.effect("lands green pull requests behind their base in one train, with one run", () =>
    Effect.gen(function* () {
      const { sql, merged, comments, updated, pushed, layer } = yield* setup({ contained: false });
      yield* insertRun("app-1", { at: 1, status: "passed", sha: "sha-1" });
      yield* insertRun("app-2", { at: 2, status: "passed", sha: "sha-2" });
      yield* sql`update runs set pr = substr(id, 5)`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'waiting', null, 1), ('app', 2, 'main', 'waiting', null, 2)`;

      const [held, requests] = yield* Effect.gen(function* () {
        const queue = yield* Merges;
        yield* TestClock.adjust("1 second");
        yield* TestClock.adjust("30 seconds");
        const held = (yield* queue.queue("app"))[0]?.hold;
        // The train's run passes.
        yield* sql`update runs set status = 'passed' where id = 'app-t1'`;
        yield* TestClock.adjust("30 seconds");

        return [held, yield* queue.list("app")] as const;
      }).pipe(Effect.provide(layer));

      expect(held).toEqual({
        _tag: "Train",
        run: { id: "app-t1", status: "running", waiting: null },
        prs: [1, 2],
      });
      expect(updated).toEqual([]);
      expect(pushed).toEqual(["train-1 refs/calder/check/train-main", "train-1 refs/heads/main"]);
      expect(merged).toEqual([]);
      expect(requests.map((r) => r.status)).toEqual(["merged", "merged"]);
      expect(comments).toEqual([
        "#1: Calder lands this in a train with #2: run app-t1.",
        "#2: Calder lands this in a train with #1: run app-t1.",
      ]);
    }).pipe(Effect.provide(sqlite)),
  );

  // A train's run posts no status, being a check, and its base may require `calder`. Gitea lets whoever may push
  // to the base push the train there, so neither its commit's statuses nor its members' are waited for.
  it.effect.each([
    { said: "no status", on: ["sha-1", "sha-2"] },
    { said: "statuses still on their way", on: ["sha-1", "sha-2", "train-1"] },
  ])("lands a train whose commit has $said on a base that requires them", ({ on }) =>
    Effect.gen(function* () {
      const { sql, merged, comments, pushed, layer } = yield* setup({
        contained: false,
        // Gitea takes none, and refuses each merge it is asked for.
        statusesTaken: yield* Deferred.make<void>(),
        mergeRefused: "not ready to merge: Not all required status checks successful",
      });

      yield* insertRun("app-1", { at: 1, status: "passed", sha: "sha-1" });
      yield* insertRun("app-2", { at: 2, status: "passed", sha: "sha-2" });
      yield* sql`update runs set pr = substr(id, 5)`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'waiting', null, 1), ('app', 2, 'main', 'waiting', null, 2)`;

      for (const sha of on)
        yield* sql`insert into statuses (repo, sha, context, state, description, target_url, created_at, due_at)
          values ('o/app', ${sha}, 'calder', 'success', 'passed', 'http://calder.test', ${Date.now()}, 0)`;

      const requests = yield* Effect.gen(function* () {
        const queue = yield* Merges;
        yield* TestClock.adjust("1 second");
        yield* sql`update runs set status = 'passed' where id = 'app-t1'`;
        // The queue's next look lands it, and the one after says so.
        yield* TestClock.adjust("30 seconds");
        expect(pushed.at(-1)).toBe("train-1 refs/heads/main");
        yield* TestClock.adjust("30 seconds");

        return yield* queue.list("app");
      }).pipe(Effect.provide(layer));

      expect(requests.map((r) => r.status)).toEqual(["merged", "merged"]);
      expect(merged).toEqual([]);
      expect(comments.filter((c) => c.includes("didn't merge"))).toEqual([]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("says which update holds the base, and what its run waits for", () =>
    Effect.gen(function* () {
      const { sql, layer } = yield* setup({ contained: false });
      yield* insertRun("app-1", { at: 1, status: "running", sha: "sha-1" });
      yield* insertRun("app-2", { at: 2, status: "passed", sha: "sha-2" });
      yield* insertStep("app-1", "check", { status: "queued" });
      // A planned task's spec, which says what the step waits for besides the journal's reason.
      yield* sql`update steps set waiting = 'a task slot: 2 of 2 run app-9',
        spec = '{"task":{},"build":null,"needs":[],"exits":[],"after":[]}' where run_id = 'app-1'`;
      yield* sql`update runs set pr = substr(id, 5)`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'updating', null, 1), ('app', 2, 'main', 'waiting', null, 2)`;

      const queue = yield* Effect.gen(function* () {
        const merges = yield* Merges;
        yield* TestClock.adjust("1 second");

        return yield* merges.queue("app");
      }).pipe(Effect.provide(layer));

      const waits = {
        id: "app-1",
        status: "running",
        waiting: { step: "check", reason: "a task slot: 2 of 2 run app-9" },
      };

      expect(queue).toEqual([
        {
          base: "main",
          hold: { _tag: "Update", pr: 1, run: waits },
          requests: [
            {
              project: "app",
              pr: 1,
              status: "updating",
              message: null,
              requestedAt: 1,
              run: waits,
            },
            {
              project: "app",
              pr: 2,
              status: "waiting",
              message: null,
              requestedAt: 2,
              run: { id: "app-2", status: "passed", waiting: null },
            },
          ],
        },
      ]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect(
    "leaves a pull request that conflicts out of the train, and updates it alone once the others landed",
    () =>
      Effect.gen(function* () {
        const { sql, comments, updated, layer } = yield* setup({
          contained: false,
          conflicts: [2],
        });

        for (const pr of [1, 2, 3])
          yield* insertRun(`app-${pr}`, { at: pr, status: "passed", sha: `sha-${pr}` });
        yield* sql`update runs set pr = substr(id, 5)`;
        yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'waiting', null, 1), ('app', 2, 'main', 'waiting', null, 2), ('app', 3, 'main', 'waiting', null, 3)`;

        const requests = yield* Effect.gen(function* () {
          const queue = yield* Merges;
          yield* TestClock.adjust("1 second");
          yield* sql`update runs set status = 'passed' where id = 'app-t1'`;
          yield* TestClock.adjust("30 seconds");

          return yield* queue.list("app");
        }).pipe(Effect.provide(layer));

        expect(updated).toEqual([2]);
        expect(Object.fromEntries(requests.map((r) => [r.pr, r.status]))).toEqual({
          1: "merged",
          2: "updating",
          3: "merged",
        });
        // It said why once, naming the files.
        expect(comments.filter((c) => c.startsWith("#2"))).toEqual([
          "#2: Calder left this out of train app-t1: it conflicts in fleet.ts after #1; it goes again once those landed.",
        ]);
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect("forgets that a train left a pull request out once a train takes it", () =>
    Effect.gen(function* () {
      const { sql, layer } = yield* setup({ contained: false });

      for (const pr of [1, 2])
        yield* insertRun(`app-${pr}`, { at: pr, status: "passed", sha: `sha-${pr}` });
      yield* sql`update runs set pr = substr(id, 5)`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'waiting', 'a train left it out: it conflicts in fleet.ts after #3; it goes again once those landed', 1),
          ('app', 2, 'main', 'waiting', null, 2)`;

      const requests = yield* Effect.gen(function* () {
        const queue = yield* Merges;
        yield* TestClock.adjust("1 second");

        return yield* queue.list("app");
      }).pipe(Effect.provide(layer));

      expect(requests.map((r) => [r.pr, r.message]).toSorted()).toEqual([
        [1, null],
        [2, null],
      ]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect(
    "after a train fails its checks, runs the train of its first half instead of the same train",
    () =>
      Effect.gen(function* () {
        const { sql, updated, pushed, reran, trains, layer } = yield* setup({ contained: false });
        yield* insertRun("app-1", { at: 1, status: "passed", sha: "sha-1" });
        yield* insertRun("app-2", { at: 2, status: "passed", sha: "sha-2" });
        yield* sql`update runs set pr = substr(id, 5)`;
        yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'waiting', null, 1), ('app', 2, 'main', 'waiting', null, 2)`;
        yield* Effect.gen(function* () {
          yield* Merges;
          yield* TestClock.adjust("1 second");
          yield* failChecks("app-t1");
          yield* TestClock.adjust("30 seconds");
        }).pipe(Effect.provide(layer));
        expect(pushed).toEqual([
          "train-1 refs/calder/check/train-main",
          "train-2 refs/calder/check/train-main",
        ]);
        expect(trains.get("train-2")?.heads.map((h) => h.pr)).toEqual([1]);
        expect(updated).toEqual([]);
        expect(reran).toEqual([]);
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect(
    "lands the first two of a train whose third breaks it, and sets the third aside until it is requested again",
    () =>
      Effect.gen(function* () {
        const { sql, comments, updated, pushed, layer } = yield* setup({ contained: false });

        for (const pr of [1, 2, 3])
          yield* insertRun(`app-${pr}`, { at: pr, status: "passed", sha: `sha-${pr}` });
        yield* sql`update runs set pr = substr(id, 5)`;
        yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'waiting', null, 1), ('app', 2, 'main', 'waiting', null, 2), ('app', 3, 'main', 'waiting', null, 3)`;

        const [held, aside, requests] = yield* Effect.gen(function* () {
          const queue = yield* Merges;
          yield* TestClock.adjust("1 second");
          // #3 breaks the train of all three.
          yield* failChecks("app-t1");
          yield* TestClock.adjust("30 seconds");
          yield* TestClock.adjust("30 seconds");
          const held = (yield* queue.queue("app"))[0]?.hold;
          // The train of #1 and #2 passes, lands, and leaves #3 alone.
          yield* sql`update runs set status = 'passed' where id = 'app-t2'`;
          yield* TestClock.adjust("30 seconds");
          const aside = yield* queue.list("app");
          // Nothing more runs for #3 while it waits.
          yield* TestClock.adjust("30 seconds");
          yield* queue.request("app", 3);
          yield* TestClock.adjust("30 seconds");

          return [held, aside, yield* queue.list("app")] as const;
        }).pipe(Effect.provide(layer));

        expect(held).toMatchObject({ _tag: "Train", run: { id: "app-t2" }, prs: [1, 2] });
        expect(pushed).toEqual([
          "train-1 refs/calder/check/train-main",
          "train-2 refs/calder/check/train-main",
          "train-2 refs/heads/main",
        ]);
        expect(Object.fromEntries(aside.map((r) => [r.pr, [r.status, r.message]]))).toEqual({
          1: ["merged", null],
          2: ["merged", null],
          3: [
            "waiting",
            "set aside: merged after #1 and #2, which landed without it, it fails train run app-t1; a push or `calder merge app 3` queues it again",
          ],
        });
        expect(comments.filter((c) => c.startsWith("#3"))).toEqual([
          "#3: Calder lands this in a train with #1, #2: run app-t1.",
          "#3: Calder took this out of the merge queue: merged after #1 and #2, which landed without it, it fails train run app-t1. A push to it, or `calder merge app 3`, queues it again.",
        ]);
        // Requested again, it goes on its own: the base merged into it.
        expect(updated).toEqual([3]);
        expect(requests.find((r) => r.pr === 3)?.status).toBe("updating");
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect(
    "names a pull request that breaks the train alone, and trains the others without it",
    () =>
      Effect.gen(function* () {
        const { sql, comments, pushed, layer } = yield* setup({ contained: false });

        for (const pr of [1, 2, 3])
          yield* insertRun(`app-${pr}`, { at: pr, status: "passed", sha: `sha-${pr}` });
        yield* sql`update runs set pr = substr(id, 5)`;
        yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'waiting', null, 1), ('app', 2, 'main', 'waiting', null, 2), ('app', 3, 'main', 'waiting', null, 3)`;
        yield* Effect.gen(function* () {
          yield* Merges;
          yield* TestClock.adjust("1 second");
          yield* failChecks("app-t1");
          // #1 and #2 fail, then #1 alone.
          yield* TestClock.adjust("30 seconds");
          yield* failChecks("app-t2");
          yield* TestClock.adjust("30 seconds");
          yield* failChecks("app-t3");
          yield* TestClock.adjust("30 seconds");
        }).pipe(Effect.provide(layer));

        expect(pushed).toEqual([
          "train-1 refs/calder/check/train-main",
          "train-2 refs/calder/check/train-main",
          "train-3 refs/calder/check/train-main",
          // #2 and #3 in a new train, without #1.
          "train-4 refs/calder/check/train-main",
        ]);
        expect(comments.filter((c) => c.startsWith("#1"))).toEqual([
          "#1: Calder lands this in a train with #2, #3: run app-t1.",
          "#1: Calder took this out of the merge queue: merged into main alone, it fails train runs app-t1, app-t2, app-t3. A push to it, or `calder merge app 1`, queues it again.",
        ]);
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect(
    "halves a failed train in a new train once its base moved, rather than running it whole again",
    () =>
      Effect.gen(function* () {
        const { sql, comments, pushed, state, trains, layer } = yield* setup({ contained: false });

        for (const pr of [1, 2, 3])
          yield* insertRun(`app-${pr}`, { at: pr, status: "passed", sha: `sha-${pr}` });
        yield* sql`update runs set pr = substr(id, 5)`;
        yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'waiting', null, 1), ('app', 2, 'main', 'waiting', null, 2), ('app', 3, 'main', 'waiting', null, 3)`;
        yield* Effect.gen(function* () {
          yield* Merges;
          yield* TestClock.adjust("1 second");
          yield* failChecks("app-t1");
          // Something else landed on main meanwhile.
          state.base = "pushed-sha";
          yield* TestClock.adjust("30 seconds");
        }).pipe(Effect.provide(layer));
        // #1 and #2 merged anew onto the moved base, without #3.
        expect(pushed).toEqual([
          "train-1 refs/calder/check/train-main",
          "train-2 refs/calder/check/train-main",
        ]);
        expect(trains.get("train-2")).toMatchObject({
          base: "pushed-sha",
          heads: [{ pr: 1 }, { pr: 2 }],
        });
        expect(comments).toHaveLength(3);
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect(
    "doesn't halve a train that failed for its hosts once its base moved, but trains its members anew",
    () =>
      Effect.gen(function* () {
        const { sql, pushed, state, trains, layer } = yield* setup({ contained: false });
        yield* insertRun("app-1", { at: 1, status: "passed", sha: "sha-1" });
        yield* insertRun("app-2", { at: 2, status: "passed", sha: "sha-2" });
        yield* sql`update runs set pr = substr(id, 5)`;
        yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'waiting', null, 1), ('app', 2, 'main', 'waiting', null, 2)`;
        yield* Effect.gen(function* () {
          yield* Merges;
          yield* TestClock.adjust("1 second");
          yield* sql`update runs set status = 'errored', error_tag = 'Died' where id = 'app-t1'`;
          state.base = "pushed-sha";
          yield* TestClock.adjust("30 seconds");
        }).pipe(Effect.provide(layer));
        expect(pushed).toEqual([
          "train-1 refs/calder/check/train-main",
          "train-2 refs/calder/check/train-main",
        ]);
        expect(trains.get("train-2")?.heads.map((h) => h.pr)).toEqual([1, 2]);
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect("halves a train whose merged pipeline doesn't plan, without planning it again", () =>
    Effect.gen(function* () {
      const { sql, pushed, reran, layer } = yield* setup({ contained: false });
      yield* insertRun("app-1", { at: 1, status: "passed", sha: "sha-1" });
      yield* insertRun("app-2", { at: 2, status: "passed", sha: "sha-2" });
      yield* sql`update runs set pr = substr(id, 5)`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'waiting', null, 1), ('app', 2, 'main', 'waiting', null, 2)`;
      yield* Effect.gen(function* () {
        yield* Merges;
        yield* TestClock.adjust("1 second");
        yield* sql`update runs set status = 'errored', error_tag = 'PlanFailed' where id = 'app-t1'`;
        yield* TestClock.adjust("30 seconds");
      }).pipe(Effect.provide(layer));
      expect(reran).toEqual([]);
      expect(pushed).toEqual([
        "train-1 refs/calder/check/train-main",
        "train-2 refs/calder/check/train-main",
      ]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect(
    "runs a train that failed for its hosts again as a whole, and halves it after its third try",
    () =>
      Effect.gen(function* () {
        const { sql, pushed, reran, layer } = yield* setup({ contained: false });
        yield* insertRun("app-1", { at: 1, status: "passed", sha: "sha-1" });
        yield* insertRun("app-2", { at: 2, status: "passed", sha: "sha-2" });
        yield* sql`update runs set pr = substr(id, 5)`;
        yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'waiting', null, 1), ('app', 2, 'main', 'waiting', null, 2)`;

        const [held] = yield* Effect.gen(function* () {
          const queue = yield* Merges;
          yield* TestClock.adjust("1 second");
          // Its evaluation was killed: the step died, and a check that passed doesn't count.
          yield* insertStep("app-t1", "build", {
            status: "died",
            error: "the worker ran out of memory and was killed",
          });
          yield* insertStep("app-t1", "check", { status: "blocked" });
          yield* sql`update steps set spec = '{"task":{},"build":null,"needs":[],"exits":[],"after":[]}'`;
          yield* sql`update runs set status = 'failed' where id = 'app-t1'`;
          yield* TestClock.adjust("30 seconds");
          const held = (yield* queue.queue("app"))[0]?.hold;
          // Its second try fails the same way.
          yield* sql`update runs set status = 'failed' where id = 'app-t1'`;
          yield* TestClock.adjust("30 seconds");
          yield* sql`update runs set status = 'failed' where id = 'app-t1'`;
          yield* TestClock.adjust("30 seconds");

          return [held] as const;
        }).pipe(Effect.provide(layer));

        expect(held).toMatchObject({ _tag: "Train", run: { id: "app-t1" }, prs: [1, 2] });
        expect(reran).toEqual(["app-t1", "app-t1"]);
        expect(pushed).toEqual([
          "train-1 refs/calder/check/train-main",
          "train-2 refs/calder/check/train-main",
        ]);
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect("cancels a train whose base moved and builds a new one on the new base", () =>
    Effect.gen(function* () {
      const { sql, cancelled, comments, pushed, state, layer } = yield* setup({ contained: false });
      yield* insertRun("app-1", { at: 1, status: "passed", sha: "sha-1" });
      yield* insertRun("app-2", { at: 2, status: "passed", sha: "sha-2" });
      yield* sql`update runs set pr = substr(id, 5)`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'waiting', null, 1), ('app', 2, 'main', 'waiting', null, 2)`;
      yield* Effect.gen(function* () {
        yield* Merges;
        yield* TestClock.adjust("1 second");
        state.base = "pushed-sha";
        yield* TestClock.adjust("30 seconds");
      }).pipe(Effect.provide(layer));
      expect(cancelled).toEqual(["app-t1"]);
      expect(pushed).toEqual([
        "train-1 refs/calder/check/train-main",
        "train-2 refs/calder/check/train-main",
      ]);
      // Its members heard of the first train, and the second has the same.
      expect(comments).toEqual([
        "#1: Calder lands this in a train with #2: run app-t1.",
        "#2: Calder lands this in a train with #1: run app-t1.",
      ]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("forgets that a head had no pipeline once a push brought one and its run runs", () =>
    Effect.gen(function* () {
      const { sql, state, layer } = yield* setup({ contained: false, noPipeline: [1] });
      yield* sql`insert into merges (project, pr, base, status, message, requested_at) values ('app', 1, 'main', 'waiting', null, 1)`;

      const request = yield* Effect.gen(function* () {
        const queue = yield* Merges;
        yield* TestClock.adjust("1 second");
        state.heads[1] = "pushed-sha";
        yield* insertRun("app-1", { at: 2, status: "running", sha: "pushed-sha" });
        yield* sql`update runs set pr = 1 where id = 'app-1'`;
        yield* TestClock.adjust("30 seconds");

        return (yield* queue.list("app"))[0];
      }).pipe(Effect.provide(layer));

      expect(request).toMatchObject({ status: "waiting", message: null });
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("says once why it doesn't merge a pull request whose head has no pipeline", () =>
    Effect.gen(function* () {
      const { sql, comments, layer } = yield* setup({ contained: false, noPipeline: [1] });
      yield* sql`insert into merges (project, pr, base, status, message, requested_at) values ('app', 1, 'main', 'waiting', null, 1)`;

      const request = yield* Effect.gen(function* () {
        const queue = yield* Merges;
        yield* TestClock.adjust("1 second");
        yield* TestClock.adjust("30 seconds");

        return (yield* queue.list("app"))[0];
      }).pipe(Effect.provide(layer));

      expect(request).toMatchObject({
        status: "waiting",
        message: expect.stringContaining("its head sha-1 has no .calder/ci.ts"),
      });
      expect(comments).toEqual([
        "#1: Calder didn't merge this yet: its head sha-1 has no .calder/ci.ts, so no run checks it; Calder merges this once a push brings one.",
      ]);
    }).pipe(Effect.provide(sqlite)),
  );
  it.effect(
    "after a train that left a conflicting pull request out failed, halves only the pull requests it merged",
    () =>
      Effect.gen(function* () {
        const { sql, updated, pushed, layer } = yield* setup({ contained: false, conflicts: [2] });

        for (const pr of [1, 2, 3])
          yield* insertRun(`app-${pr}`, { at: pr, status: "passed", sha: `sha-${pr}` });
        yield* sql`update runs set pr = substr(id, 5)`;
        yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'waiting', null, 1), ('app', 2, 'main', 'waiting', null, 2), ('app', 3, 'main', 'waiting', null, 3)`;
        yield* Effect.gen(function* () {
          yield* Merges;
          yield* TestClock.adjust("1 second");
          yield* failChecks("app-t1");
          yield* TestClock.adjust("30 seconds");
        }).pipe(Effect.provide(layer));
        // The train merged #1 and #3, and its first half is #1.
        expect(pushed).toEqual([
          "train-1 refs/calder/check/train-main",
          "train-2 refs/calder/check/train-main",
        ]);
        expect(updated).toEqual([]);
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect("builds each train and update with the generated outputs main's pipeline names", () =>
    Effect.gen(function* () {
      const named = ["packages.aarch64-linux.generated", "packages.aarch64-linux.calder-files"];

      const { sql, updated, branches, generated, layer } = yield* setup({
        contained: false,
        generated: named,
      });

      yield* insertRun("app-1", { at: 1, status: "passed", sha: "sha-1" });
      yield* insertRun("app-2", { at: 2, status: "passed", sha: "sha-2" });
      yield* sql`update runs set pr = substr(id, 5)`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'waiting', null, 1), ('app', 2, 'main', 'waiting', null, 2)`;
      yield* Effect.gen(function* () {
        yield* Merges;
        yield* TestClock.adjust("1 second");
        // The train fails, and so does the train of #1 alone; #2 gets an update of its own.
        yield* failChecks("app-t1");
        yield* TestClock.adjust("30 seconds");
        yield* failChecks("app-t2");
        yield* TestClock.adjust("30 seconds");
      }).pipe(Effect.provide(layer));
      expect(generated).toEqual([named, named, named]);
      // Calder merged main into the branch itself, and pushed it only onto the head whose run passed.
      expect(updated).toEqual([2]);
      expect(branches).toEqual(["update-sha-2 refs/heads/pr-2 from sha-2"]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect(
    "drops a pull request whose base conflicts with it, says so with the files, and keeps it out while it still conflicts",
    () =>
      Effect.gen(function* () {
        const updateConflicts = [1];
        const conflictsNow = { files: ["fleet.ts"] as ReadonlyArray<string> | null };

        const { sql, comments, branches, layer } = yield* setup({
          contained: false,
          updateConflicts,
          conflictsNow,
        });

        yield* insertRun("app-1", { at: 1, status: "passed", sha: "sha-1" });
        yield* sql`update runs set pr = 1`;
        yield* sql`insert into merges (project, pr, base, status, message, requested_at) values ('app', 1, 'main', 'waiting', null, 1)`;

        const [listed, again, requeued] = yield* Effect.gen(function* () {
          const queue = yield* Merges;
          yield* TestClock.adjust("1 second");
          const listed = yield* queue.queue("app");
          // Asked again while main still conflicts in that file, it stays out, and nothing runs.
          const again = yield* queue.request("app", 1);
          yield* TestClock.adjust("30 seconds");
          // Once the conflict is gone, asking again queues it, and Calder merges main into it.
          conflictsNow.files = null;
          updateConflicts.length = 0;
          const requeued = yield* queue.request("app", 1);
          yield* TestClock.adjust("30 seconds");

          return [listed, again, requeued] as const;
        }).pipe(Effect.provide(layer));

        const said =
          "merging main conflicts in fleet.ts; push a merge or rebase, which queues it again";

        expect(listed[0]?.requests).toMatchObject([{ pr: 1, status: "dropped", message: said }]);
        expect(again).toMatchObject({ status: "dropped", message: said });
        expect(requeued).toMatchObject({ status: "waiting", message: null, refused: said });
        expect(comments).toEqual([`#1: Calder took this out of the merge queue: ${said}.`]);
        expect(branches).toEqual(["update-sha-1 refs/heads/pr-1 from sha-1"]);
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect("drops every pull request of a train none of whose heads merges with the base", () =>
    Effect.gen(function* () {
      const { sql, comments, layer } = yield* setup({ contained: false, conflicts: [1, 2] });

      for (const pr of [1, 2])
        yield* insertRun(`app-${pr}`, { at: pr, status: "passed", sha: `sha-${pr}` });
      yield* sql`update runs set pr = substr(id, 5)`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'waiting', null, 1), ('app', 2, 'main', 'waiting', null, 2)`;

      const requests = yield* Effect.gen(function* () {
        const queue = yield* Merges;
        yield* TestClock.adjust("1 second");

        return yield* queue.list("app");
      }).pipe(Effect.provide(layer));

      expect(requests.map((r) => [r.pr, r.status]).toSorted()).toEqual([
        [1, "dropped"],
        [2, "dropped"],
      ]);
      expect(comments).toHaveLength(2);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("ends a request once its pull request has another base, whatever it waited for", () =>
    Effect.gen(function* () {
      const { sql, merged, generated, comments, layer } = yield* setup({ retargeted: [1, 2, 3] });

      for (const pr of [1, 2, 3])
        yield* insertRun(`app-${pr}`, { at: pr, status: "passed", sha: `sha-${pr}` });
      yield* sql`update runs set pr = substr(id, 5)`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at, aside, conflicts)
        values ('app', 1, 'main', 'waiting', null, 1, null, null),
          ('app', 2, 'main', 'dropped', 'merging main conflicts in a', 2, 'sha-2', '["a"]'),
          ('app', 3, 'main', 'waiting', 'set aside: merged into main alone', 3, 'sha-3', null)`;

      const { again, before } = yield* Effect.gen(function* () {
        const queue = yield* Merges;
        yield* TestClock.adjust("1 second");
        expect((yield* queue.list("app")).map((r) => r.status)).toEqual([
          "failed",
          "failed",
          "failed",
        ]);
        yield* TestClock.adjust("60 seconds");
        expect(merged).toEqual([]);

        const again = yield* queue.request("app", 1);
        yield* TestClock.adjust("30 seconds");
        const before = [...merged];
        yield* insertRun("app-4", { at: 4, sha: "sha-1", event: pullRequest(1, "release") });
        yield* TestClock.adjust("30 seconds");

        return { again, before };
      }).pipe(Effect.provide(layer));

      const why = (pr: number) =>
        `its base changed from main to release since it was requested; \`calder merge app ${pr}\` merges it into release`;

      expect(comments).toEqual(
        [1, 2, 3].map((pr) => `#${pr}: Calder didn't merge this: ${why(pr)}`),
      );
      expect(generated).toEqual([]);
      // Asked again, it merges into the base it has then, once a run into that base passed.
      expect(again).toMatchObject({ status: "waiting", refused: why(1) });
      expect(before).toEqual([]);
      expect(merged).toEqual([1]);
      expect(yield* sql`select base, status from merges where pr = 1`).toEqual([
        { base: "release", status: "merged" },
      ]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("merges nothing when the base changes between the queue's look and Gitea's merge", () =>
    Effect.gen(function* () {
      const retargeted: Array<number> = [];

      const { sql, merged, layer } = yield* setup({
        retargeted,
        onBaseRead: () => retargeted.push(1),
      });

      yield* insertRun("app-1", { at: 1, status: "passed", sha: "sha-1" });
      yield* sql`update runs set pr = 1`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at) values ('app', 1, 'main', 'waiting', null, 1)`;
      yield* Effect.gen(function* () {
        yield* Merges;
        yield* TestClock.adjust("31 seconds");
      }).pipe(Effect.provide(layer));

      expect(merged).toEqual([]);
      expect(yield* sql`select base, status from merges`).toEqual([
        { base: "main", status: "failed" },
      ]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("queues a dropped pull request again once a push moves its head", () =>
    Effect.gen(function* () {
      const { sql, state, branches, layer } = yield* setup({
        contained: false,
        updateConflicts: [1],
      });

      yield* insertRun("app-1", { at: 1, status: "passed", sha: "sha-1" });
      yield* sql`update runs set pr = 1`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at) values ('app', 1, 'main', 'waiting', null, 1)`;

      const requests = yield* Effect.gen(function* () {
        const queue = yield* Merges;
        yield* TestClock.adjust("1 second");
        // The author merged main in by hand, and its run passed.
        state.heads[1] = "sha-1b";
        yield* insertRun("app-4", { at: 4, status: "passed", sha: "sha-1b" });
        yield* sql`update runs set pr = 1 where id = 'app-4'`;
        yield* TestClock.adjust("30 seconds");

        return yield* queue.list("app");
      }).pipe(Effect.provide(layer));

      expect(requests).toMatchObject([{ pr: 1, status: "updating", message: null }]);
      expect(branches).toEqual(["update-sha-1b refs/heads/pr-1 from sha-1b"]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect(
    "drops a pull request that conflicts with the base itself when it forms a train, rather than leaving it waiting",
    () =>
      Effect.gen(function* () {
        const { sql, comments, layer } = yield* setup({ contained: false, conflicts: [1] });

        for (const pr of [1, 2])
          yield* insertRun(`app-${pr}`, { at: pr, status: "passed", sha: `sha-${pr}` });
        yield* sql`update runs set pr = substr(id, 5)`;
        yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'waiting', null, 1), ('app', 2, 'main', 'waiting', null, 2), ('app', 3, 'main', 'waiting', null, 3)`;
        yield* insertRun("app-3", { at: 3, status: "passed", sha: "sha-3" });
        yield* sql`update runs set pr = 3 where id = 'app-3'`;

        const requests = yield* Effect.gen(function* () {
          const queue = yield* Merges;
          yield* TestClock.adjust("1 second");

          return yield* queue.list("app");
        }).pipe(Effect.provide(layer));

        expect(Object.fromEntries(requests.map((r) => [r.pr, r.status]))).toEqual({
          1: "dropped",
          2: "waiting",
          3: "waiting",
        });
        expect(comments.filter((c) => c.startsWith("#1"))).toEqual([
          "#1: Calder took this out of the merge queue: merging main conflicts in fleet.ts; push a merge or rebase, which queues it again.",
        ]);
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect(
    "keeps a request without a comment when its head moved while Calder merged the base into it",
    () =>
      Effect.gen(function* () {
        const { sql, comments, branches, layer } = yield* setup({
          contained: false,
          generated: ["packages.aarch64-linux.generated"],
          updateConflicts: [1],
          movedWhileMerging: "sha-pushed",
        });

        yield* insertRun("app-1", { at: 1, status: "passed", sha: "sha-1" });
        yield* sql`update runs set pr = 1`;
        yield* sql`insert into merges (project, pr, base, status, message, requested_at) values ('app', 1, 'main', 'waiting', null, 1)`;

        const request = yield* Effect.gen(function* () {
          const queue = yield* Merges;
          yield* TestClock.adjust("1 second");

          return (yield* queue.list("app"))[0];
        }).pipe(Effect.provide(layer));

        expect(request?.status).toBe("waiting");
        expect(comments).toEqual([]);
        expect(branches).toEqual([]);
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect("doesn't land a train whose member was retargeted while it ran", () =>
    Effect.gen(function* () {
      const retargeted: Array<number> = [];
      const { sql, pushed, layer } = yield* setup({ contained: false, retargeted });
      yield* insertRun("app-1", { at: 1, status: "passed", sha: "sha-1" });
      yield* insertRun("app-2", { at: 2, status: "passed", sha: "sha-2" });
      yield* sql`update runs set pr = substr(id, 5)`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'waiting', null, 1), ('app', 2, 'main', 'waiting', null, 2)`;
      yield* Effect.gen(function* () {
        yield* Merges;
        yield* TestClock.adjust("1 second");
        retargeted.push(2);
        yield* sql`update runs set status = 'passed' where id = 'app-t1'`;
        yield* TestClock.adjust("30 seconds");
      }).pipe(Effect.provide(layer));
      expect(pushed).not.toContain("train-1 refs/heads/main");
      expect(yield* sql`select base, status from merges where pr = 2`).toEqual([
        { base: "main", status: "failed" },
      ]);
    }).pipe(Effect.provide(sqlite)),
  );

  /** A stale green pull request whose update's merge builds its output with `generate`'s answer. */
  const generating = (generate: JobResult) =>
    Effect.gen(function* () {
      const { sql, comments, branches, ran, link, layer } = yield* setup({
        contained: false,
        generated: ["packages.aarch64-linux.generated"],
        generate,
      });

      yield* insertRun("app-1", { at: 1, status: "passed", sha: "sha-1" });
      yield* sql`update runs set pr = 1`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at) values ('app', 1, 'main', 'waiting', null, 1)`;
      yield* Effect.gen(function* () {
        yield* Merges;
        yield* TestClock.adjust("1 second");
      }).pipe(Effect.provide(layer));

      return { comments, branches, ran, link };
    });

  it.effect(
    "builds a merge's output in a pull request's worker, and keeps the store path it reports",
    () =>
      Effect.gen(function* () {
        const output = `/nix/store/${"a".repeat(32)}-generated`;
        const { branches, ran, link } = yield* generating({ _tag: "Generated", output });
        expect(ran).toEqual([
          "pr git+file:///mirror?rev=merge-sha-1#packages.aarch64-linux.generated",
          `nix --extra-experimental-features nix-command build --out-link ${link} -- ${output}`,
        ]);
        expect(branches).toEqual(["update-sha-1 refs/heads/pr-1 from sha-1"]);
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect("says nothing more of a request that was taken back while its merge conflicted", () =>
    Effect.gen(function* () {
      // One is updated alone, two go in a train that merges neither.
      for (const count of [1, 2]) {
        const queue: { asks?: Merges["Service"] } = {};
        const prs = [1, 2].slice(0, count);

        const { sql, comments, generated, layer } = yield* setup({
          contained: false,
          conflicts: prs,
          updateConflicts: prs,
          whileMerging: Effect.suspend(() =>
            Effect.forEach(prs, (pr) => queue.asks!.cancel("app", pr), { discard: true }),
          ).pipe(Effect.orDie),
        });

        yield* sql`delete from runs`;
        yield* sql`delete from run_plans`;
        yield* sql`delete from merges`;

        for (const pr of prs) {
          yield* insertRun(`app-${pr}`, { at: pr, status: "passed", sha: `sha-${pr}` });
          yield* sql`insert into merges (project, pr, base, status, message, requested_at)
            values ('app', ${pr}, 'main', 'waiting', null, ${pr})`;
        }

        yield* sql`update runs set pr = substr(id, 5)`;
        yield* Effect.gen(function* () {
          queue.asks = yield* Merges;
          yield* TestClock.adjust("31 seconds");
        }).pipe(Effect.provide(layer));
        expect(comments).toEqual(
          prs.map((pr) => expect.stringContaining(`#${pr}: This is out of`)),
        );
        expect(generated).toHaveLength(1);
      }
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("says which output it builds for which update, and for how long already", () =>
    Effect.gen(function* () {
      const queue: { asks?: Merges["Service"] } = {};
      const holds: Array<unknown> = [];

      const { sql, layer } = yield* setup({
        contained: false,
        generated: ["packages.aarch64-linux.generated"],
        generate: { _tag: "Generated", output: `/nix/store/${"a".repeat(32)}-generated` },
        whileJob: Effect.suspend(() => queue.asks!.queue("app")).pipe(
          Effect.map((bases) => void holds.push(bases[0]?.hold)),
        ),
      });

      yield* insertRun("app-1", { at: 1, status: "passed", sha: "sha-1" });
      yield* sql`update runs set pr = 1`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at) values ('app', 1, 'main', 'waiting', null, 1)`;
      yield* Effect.gen(function* () {
        queue.asks = yield* Merges;
        yield* TestClock.adjust("1 second");
      }).pipe(Effect.provide(layer));

      expect(holds).toEqual([
        {
          _tag: "Making",
          since: expect.any(Number),
          prs: [1],
          update: true,
          step: "building packages.aarch64-linux.generated",
        },
      ]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("cancels a failed train that runs again once its half landed on the base", () =>
    Effect.gen(function* () {
      const { sql, cancelled, trains, layer } = yield* setup({ contained: false });

      for (const pr of [1, 2, 3])
        yield* insertRun(`app-${pr}`, { at: pr, status: "passed", sha: `sha-${pr}` });
      yield* sql`update runs set pr = substr(id, 5)`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'waiting', null, 1), ('app', 2, 'main', 'waiting', null, 2), ('app', 3, 'main', 'waiting', null, 3)`;
      yield* Effect.gen(function* () {
        yield* Merges;
        yield* TestClock.adjust("1 second");
        yield* failChecks("app-t1");
        yield* TestClock.adjust("30 seconds");
        yield* sql`update runs set status = 'passed' where id = 'app-t2'`;
        yield* TestClock.adjust("30 seconds");
        // Somebody runs the first train again, whose merges aren't the ones that landed.
        yield* insertRun("app-900", {
          at: 900,
          status: "running",
          sha: "train-1",
          branch: "calder/check/train-main",
          event: '{"_tag":"Check","ref":"calder/check/train-main","base":"main"}',
        });
        yield* TestClock.adjust("30 seconds");
      }).pipe(Effect.provide(layer));
      expect(trains.get("train-2")?.heads.map((h) => h.pr)).toEqual([1, 2]);
      expect(cancelled).toEqual(["app-900"]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("refuses a merge whose output's worker reported no store path", () =>
    Effect.gen(function* () {
      const outside = yield* generating({
        _tag: "Generated",
        output: `/nix/store/${"a".repeat(32)}-x.drv^out`,
      });

      expect(outside.ran).toHaveLength(1);
      expect(outside.branches).toEqual([]);
      expect(outside.comments).toEqual([
        `#1: Calder didn't merge this: merging main into it failed: generating packages.aarch64-linux.generated failed: its worker reported /nix/store/${"a".repeat(32)}-x.drv^out, which is no store path`,
      ]);
    }).pipe(Effect.provide(sqlite)),
  );

  /** A stale green pull request whose branch refuses Calder's push of the update. */
  const refused = (branchRefused: { readonly movedTo?: string }) =>
    Effect.gen(function* () {
      const { sql, comments, layer } = yield* setup({
        contained: false,
        generated: ["packages.aarch64-linux.generated"],
        branchRefused,
      });

      yield* insertRun("app-1", { at: 1, status: "passed", sha: "sha-1" });
      yield* sql`update runs set pr = 1`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at) values ('app', 1, 'main', 'waiting', null, 1)`;

      const request = yield* Effect.gen(function* () {
        const queue = yield* Merges;
        yield* TestClock.adjust("1 second");

        return (yield* queue.list("app"))[0];
      }).pipe(Effect.provide(layer));

      return { status: request?.status, comments };
    });

  it.effect("keeps waiting when a push to the branch beat the update's push", () =>
    Effect.gen(function* () {
      expect(yield* refused({ movedTo: "sha-pushed" })).toEqual({
        status: "waiting",
        comments: [],
      });
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("ends the request with a comment when the branch refuses the update", () =>
    Effect.gen(function* () {
      expect(yield* refused({})).toEqual({
        status: "failed",
        comments: [
          expect.stringContaining(
            "#1: Calder didn't merge this: pushing the merge of main into it failed",
          ),
        ],
      });
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("merges one at a time once the base refuses a train's push", () =>
    Effect.gen(function* () {
      const { sql, updated, pushed, layer } = yield* setup({ contained: false, protected: true });
      yield* insertRun("app-1", { at: 1, status: "passed", sha: "sha-1" });
      yield* insertRun("app-2", { at: 2, status: "passed", sha: "sha-2" });
      yield* sql`update runs set pr = substr(id, 5)`;
      yield* sql`insert into merges (project, pr, base, status, message, requested_at)
        values ('app', 1, 'main', 'waiting', null, 1), ('app', 2, 'main', 'waiting', null, 2)`;
      yield* Effect.gen(function* () {
        yield* Merges;
        yield* TestClock.adjust("1 second");
        yield* sql`update runs set status = 'passed' where id = 'app-t1'`;
        yield* TestClock.adjust("30 seconds");
      }).pipe(Effect.provide(layer));
      expect(pushed).toEqual(["train-1 refs/calder/check/train-main"]);
      expect(updated).toEqual([1]);
    }).pipe(Effect.provide(sqlite)),
  );
});
