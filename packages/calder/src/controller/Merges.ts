import type { Domain } from "@calder-ci/api";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { readlinkSync } from "node:fs";
import * as Exec from "#/Exec.ts";
import { Gitea } from "./Gitea.ts";
import { Config } from "./Config.ts";
import { Jobs } from "./Jobs.ts";
import { type Build, Mirror, type TrainHead } from "./Mirror.ts";
import { Projects } from "./Projects.ts";
import * as Rows from "./Rows.ts";
import { Runs } from "./Workflow.ts";

export type MergeStatus = "waiting" | "updating" | "merged" | "failed" | "closed";

export interface MergeRequest {
  readonly project: string;
  readonly pr: number;
  readonly status: MergeStatus;
  readonly message: string | null;
  readonly requestedAt: number;
}

/**
 * Pull requests to merge once they are green, in the order they turn green. A pull request whose run on
 * its current head passed is merged, pinned to that head, when it contains its base. Green ones behind
 * their base go in a train: the base with each of their heads merged in, which gets one run, and the base
 * moves forward to it once that run passes. A single stale pull request, or the first of a failed train
 * whose heads still wait, gets its own update instead: the base merged into its branch, which starts a
 * run that only repeats what the update can affect. Calder makes each merge itself; when the base's
 * pipeline names `generated` outputs, each merge takes the generated files from those outputs built for it
 * (Mirror `merge`), so two pull requests that each regenerated them don't leave them stale or conflicting
 * when they merge together. While a train's or an update's run is pending,
 * requests for the same base wait, so that none of them merges in between and makes it stale. A failed
 * run keeps the request, with one comment on the pull request, until a rerun of it or the run of a new
 * push passes. A conflict or a refused merge ends the request with a comment. Any other error, such as a
 * branch or repository that is gone, ends only that request, and the queue goes on.
 */
export class MergeRefused extends Schema.TaggedError<MergeRefused>("calder/MergeRefused")(
  "MergeRefused",
  { reason: Schema.String },
) {}

export class Merges extends Context.Service<
  Merges,
  {
    readonly request: (project: string, pr: number) => Effect.Effect<MergeRequest, MergeRefused>;
    readonly list: (project: string) => Effect.Effect<ReadonlyArray<MergeRequest>>;
    readonly queue: (project: string) => Effect.Effect<Domain.MergeQueue>;
  }
>()("calder/controller/Merges") {}

interface Row {
  readonly project: string;
  readonly pr: number;
  /** The base branch when the merge was requested. */
  readonly base: string;
  readonly status: MergeStatus;
  readonly message: string | null;
  readonly requested_at: number;
}

/** A request whose pull request is green but behind its base. */
interface Stale {
  readonly row: Row;
  readonly repo: string;
  readonly head: TrainHead;
  /** The pull request's head branch. */
  readonly branch: string;
}

/** What holds a base, by run id: `queue` reads the runs. */
type Hold =
  | { readonly _tag: "Making" }
  | { readonly _tag: "Train"; readonly run: string; readonly prs: ReadonlyArray<number> }
  | { readonly _tag: "Update"; readonly pr: number; readonly run: string | null };

const toRequest = (row: Row): MergeRequest => ({
  project: row.project,
  pr: row.pr,
  status: row.status,
  message: row.message,
  requestedAt: row.requested_at,
});

export const layer = Layer.effect(Merges)(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const gitea = yield* Gitea;
    const mirror = yield* Mirror;
    const projects = yield* Projects;
    const spawner = yield* Exec.SpawnerTag;
    const runs = yield* Runs;
    const jobs = yield* Jobs;
    const config = yield* Config;

    const db = <A>(effect: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
      effect.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

    /** A request that already ended keeps its outcome. */
    const settle = (row: Row, status: MergeStatus, message: string | null) =>
      db(sql`update merges set status = ${status}, message = ${message}
      where project = ${row.project} and pr = ${row.pr} and status in ('waiting', 'updating')`);

    const contains = (project: string, ancestor: string, head: string) =>
      Exec.exec([
        "git",
        "--git-dir",
        mirror.path(project),
        "merge-base",
        "--is-ancestor",
        ancestor,
        head,
      ]).pipe(
        Effect.provideService(Exec.SpawnerTag, spawner),
        Effect.map((r) => r.exitCode === 0),
        Effect.orElseSucceed(() => false),
      );

    /**
     * Moves one request forward. Returns the base branch it holds while its update's run is pending, with
     * that run, so later requests for it wait, or the pull request when it is green but behind its base.
     */
    const advance = (
      row: Row,
    ): Effect.Effect<{ readonly holds: string; readonly run: string | null } | Stale | null> =>
      Effect.gen(function* () {
        const project = projects.get(row.project);

        if (project === undefined)
          return yield* settle(row, "failed", "the project is gone").pipe(Effect.as(null));
        const { repo } = project;
        const pull = yield* gitea.pull(repo, row.pr);

        if (pull.merged) return yield* settle(row, "merged", null).pipe(Effect.as(null));

        if (!pull.open) return yield* settle(row, "closed", null).pipe(Effect.as(null));

        if (pull.fork)
          return yield* settle(
            row,
            "failed",
            "Calder merges pull requests from this repository only",
          ).pipe(Effect.as(null));

        // A retargeted pull request merges into its new base, from the next tick on.
        if (pull.base !== row.base) {
          yield* db(sql`update merges set base = ${pull.base}
          where project = ${row.project} and pr = ${row.pr} and status in ('waiting', 'updating')`);

          return null;
        }

        const holds = `${row.project}/${pull.base}`;

        const fail = (message: string) =>
          Effect.gen(function* () {
            yield* settle(row, "failed", message);
            yield* gitea.comment(repo, row.pr, `Calder didn't merge this: ${message}`, null);

            return null;
          });

        const runs = yield* db(sql<{ id: string; status: string }>`select id, status from runs
        where project = ${row.project} and pr = ${row.pr} and sha = ${pull.sha} order by created_at desc limit 1`);

        const run = runs[0];
        const pending = run === undefined || ["queued", "planning", "running"].includes(run.status);

        // A failed run keeps the request, before anything updates its head: a rerun of that run that passes,
        // or a new push whose run does, merges it. Meanwhile it holds no base, so the others go on.
        if (!pending && run.status !== "passed") {
          const held = `its run ${run.id} ${run.status}; Calder merges this once a rerun of it or a run of a new push passes`;

          if (row.message === held && row.status === "waiting") return null;
          yield* settle(row, "waiting", held);

          if (row.message !== held)
            yield* gitea.comment(repo, row.pr, `Calder didn't merge this yet: ${held}.`, null);

          return null;
        }

        yield* mirror.fetch(row.project).pipe(Effect.ignore);
        const base = yield* gitea.head(repo, pull.base);

        // A train landed it: Gitea closes it on its own (autodetect_manual_merge), and merging it again would
        // only add an empty merge and a run.
        if (yield* contains(row.project, pull.sha, base))
          return yield* settle(row, "merged", null).pipe(Effect.as(null));

        // A head without a pipeline gets no run, so it would wait for one without a word. The mirror must
        // have the head, since it says the same of a commit it doesn't have.
        if (
          run === undefined &&
          Option.isSome(yield* Effect.option(mirror.commit(row.project, pull.sha))) &&
          !(yield* mirror.hasPipeline(row.project, pull.sha))
        ) {
          const held = `its head ${pull.sha.slice(0, 12)} has no .calder/ci.ts, so no run checks it; Calder merges this once a push brings one`;

          if (row.message === held && row.status === "waiting") return null;
          yield* settle(row, "waiting", held);

          if (row.message !== held)
            yield* gitea
              .comment(repo, row.pr, `Calder didn't merge this yet: ${held}.`, null)
              .pipe(Effect.catchCause((cause) => Effect.logWarning("commenting failed", cause)));

          return null;
        }

        // What it said of an earlier head or run is past while one runs.
        if (pending && row.message !== null)
          yield* db(
            sql`update merges set message = null where project = ${row.project} and pr = ${row.pr}`,
          );

        if (!(yield* contains(row.project, base, pull.sha))) {
          // Its own run goes first; once that passes, an update or a train brings it up to date.
          if (pending) return row.status === "updating" ? { holds, run: run?.id ?? null } : null;

          return {
            row,
            repo,
            head: { pr: row.pr, sha: pull.sha },
            branch: pull.head,
          } satisfies Stale;
        }

        if (pending) return row.status === "updating" ? { holds, run: run?.id ?? null } : null;

        const merged = yield* gitea.mergePull(repo, row.pr, pull.sha).pipe(
          Effect.as(null),
          Effect.catch((message) => Effect.succeed(message)),
        );

        if (merged !== null) return yield* fail(`Gitea refused the merge: ${merged}`);
        yield* settle(row, "merged", null);

        return null;
      });

    /**
     * The attribute paths of the flake outputs with the generated files (`Calder.project`'s `generated`), as
     * the base's pipeline says in the newest plan of the base's own runs: its pushes, schedules and manual runs.
     */
    const generatedOf = (project: string, base: string) =>
      db(
        sql<{
          generated: string;
        }>`select generated from pipeline_generated where project = ${project} and branch = ${base}`,
      ).pipe(
        Effect.map((rows): ReadonlyArray<string> =>
          rows[0] === undefined ? [] : JSON.parse(rows[0].generated),
        ),
      );

    /**
     * Builds a `generated` output of a merge in a pull-request worker, since the flake is the pull request's
     * code, and roots the store path it reports, which evaluates nothing.
     */
    const build =
      (project: string, base: string): Build =>
      (sha, attr, link) =>
        Effect.gen(function* () {
          // It takes no slot, but this host's memory has to have room for it.
          const { result } = yield* runs.local(
            {
              project,
              expected: 0,
              run: 0,
              label: `${project}'s merge of ${base}`,
            },
            jobs.run(
              {
                _tag: "Generate",
                attr,
                run: {
                  id: `${project}-merge`,
                  project,
                  number: 0,
                  revision: sha,
                  branch: base,
                  trust: "pr",
                  event: { _tag: "Check", ref: `calder/merge/${base}`, base },
                  flake: mirror.flake(project, sha),
                  mirror: mirror.path(project),
                  mirrors: mirror.byUrl(),
                  pipelineDir: "",
                  system: config.system,
                },
              },
              // A build that hangs, such as on a download, ends rather than holding its base's merges.
              { pool: "pr", onEvent: () => Effect.void, timeout: 20 * 60_000 },
            ),
          );

          if (result._tag !== "Generated")
            return yield* Effect.fail("message" in result ? result.message : result._tag);

          // A store path's own grammar, so the controller can't be made to build a derivation's output.
          if (!/^\/nix\/store\/[0-9a-df-np-sv-z]{32}-[A-Za-z0-9+\-._?=]+$/.test(result.output))
            return yield* Effect.fail(
              `its worker reported ${result.output}, which is no store path`,
            );

          const rooted = yield* Exec.exec([
            "nix",
            "--extra-experimental-features",
            "nix-command",
            "build",
            "--out-link",
            link,
            "--",
            result.output,
          ]).pipe(Effect.provideService(Exec.SpawnerTag, spawner), Effect.orDie);

          if (rooted.exitCode !== 0)
            return yield* Effect.fail(`keeping ${result.output} failed: ${rooted.stderr.trim()}`);

          const rootedAt = yield* Effect.try({
            try: () => readlinkSync(link),
            catch: () => `keeping ${result.output} left no root`,
          });

          if (rootedAt !== result.output)
            return yield* Effect.fail(`keeping ${result.output} rooted ${rootedAt}`);
        });

    /**
     * Merges the base into one pull request's branch, the way without a train: through Gitea, or, when the
     * base's pipeline names `generated` outputs, as a train merges it, pushed to the branch.
     */
    const update = ({ row, repo, head, branch }: Stale) =>
      Effect.gen(function* () {
        const fail = (message: string) =>
          Effect.gen(function* () {
            yield* settle(row, "failed", message);
            yield* gitea.comment(repo, row.pr, `Calder didn't merge this: ${message}`, null);
          });

        const generated = yield* generatedOf(row.project, row.base);

        if (generated.length === 0) {
          const updated = yield* gitea.updatePull(repo, row.pr).pipe(
            Effect.as(null),
            Effect.catch((message) => Effect.succeed(message)),
          );

          if (updated !== null)
            return yield* fail(`merging ${row.base} into it failed: ${updated}`);

          return yield* settle(row, "updating", null);
        }

        const merged = yield* mirror
          .merge(
            row.project,
            head.sha,
            yield* gitea.head(repo, row.base),
            `Merge branch '${row.base}' into ${branch}`,
            generated,
            build(row.project, row.base),
          )
          .pipe(Effect.orDie);

        // Building took a while: a pull request closed, retargeted or pushed to since is the next tick's.
        const now = yield* gitea.pull(repo, row.pr);

        if (!now.open || now.base !== row.base || now.sha !== head.sha) return;

        if ("refused" in merged)
          return yield* fail(`merging ${row.base} into it failed: ${merged.refused}`);

        // Only onto the head whose run passed: a push or a deletion since makes it fail.
        const pushed = yield* mirror
          .push(row.project, merged.sha, `refs/heads/${branch}`, { lease: head.sha })
          .pipe(
            Effect.as(null),
            Effect.catch((e) => Effect.succeed(e.message)),
          );

        if (pushed !== null) {
          // The branch moved, and the new head's own run goes first.
          if ((yield* gitea.pull(repo, row.pr)).sha !== head.sha) return;

          return yield* fail(`pushing the merge of ${row.base} into it failed: ${pushed}`);
        }

        yield* settle(row, "updating", null);
      });

    const trainRef = (base: string) => `refs/calder/check/train-${base}`;
    /**
     * Bases whose train or update Calder is making, in a fiber of its own since building generated outputs
     * takes a while: the tick leaves them alone until it ends.
     */
    const making = new Set<string>();
    const scope = yield* Effect.scope;
    /** Bases whose branch refused a train's push, until the controller restarts. */
    const refusing = new Set<string>();

    /** The newest train run of a base, with the base it started from and the heads it merged. */
    const lastTrain = (project: string, base: string) =>
      Effect.gen(function* () {
        const rows = yield* db(sql<{
          id: string;
          status: string;
          sha: string;
        }>`select id, status, sha from runs
        where project = ${project} and branch = ${trainRef(base).slice("refs/".length)} and event like ${'{"_tag":"Check"%'}
        order by created_at desc limit 1`);

        const run = rows[0];

        if (run === undefined) return null;
        const of = yield* mirror.trainOf(project, run.sha).pipe(Effect.orDie);

        return { ...run, ...of };
      });

    /**
     * Lands a train whose run passed, while the base and its pull requests' heads are as it merged them.
     * Returns the train that holds the base, one whose run is pending, or null.
     */
    const stepTrain = (project: string, repo: string, base: string) =>
      Effect.gen(function* () {
        const train = yield* lastTrain(project, base);

        if (train === null || !["queued", "planning", "running", "passed"].includes(train.status))
          return null;

        const current =
          (yield* gitea.head(repo, base)) === train.base &&
          (yield* Effect.forEach(train.heads, (h) => gitea.pull(repo, h.pr))).every(
            (pull, i) => pull.open && pull.base === base && pull.sha === train.heads[i]!.sha,
          );

        if (train.status !== "passed") {
          if (current) return train;
          yield* runs.cancel(train.id, "the base or a pull request in the train moved");

          return null;
        }

        if (!current || refusing.has(`${project}/${base}`)) return null;

        // The push only moves the base forward, so it fails if the base moved since; then the next tick
        // builds a new train. Anything else, such as a protected branch, means no trains for this base.
        const refused = yield* mirror.push(project, train.sha, `refs/heads/${base}`).pipe(
          Effect.as(null),
          Effect.catch((e) => Effect.succeed(e)),
        );

        if (refused !== null && (yield* gitea.head(repo, base)) === train.base) {
          yield* Effect.logWarning(
            `pushing train ${train.id} to ${project}'s ${base} failed, so its requests merge one at a time`,
            refused,
          );
          refusing.add(`${project}/${base}`);
        }

        return null;
      });

    /** Puts green pull requests behind their base in a train, or updates one the way without a train. */
    const startTrain = (project: string, base: string, stale: ReadonlyArray<Stale>) =>
      Effect.gen(function* () {
        const { repo } = stale[0]!;

        if (stale.length === 1 || refusing.has(`${project}/${base}`))
          return yield* update(stale[0]!);
        // A train failed and its heads still wait: its first goes alone, and the rest get a train after it.
        const last = yield* lastTrain(project, base);

        const waiting = (h: TrainHead) =>
          stale.find((s) => s.head.pr === h.pr && s.head.sha === h.sha);

        if (
          last !== null &&
          ["failed", "errored"].includes(last.status) &&
          last.heads.length > 0 &&
          last.heads.every(waiting)
        ) {
          return yield* update(waiting(last.heads[0]!)!);
        }

        const baseSha = yield* gitea.head(repo, base);

        const generated = yield* generatedOf(project, base);

        const built = yield* mirror
          .train(
            project,
            baseSha,
            stale.map((s) => s.head),
            generated,
            build(project, base),
          )
          .pipe(Effect.orDie);

        if (built.sha === null) return yield* update(stale[0]!);
        yield* mirror.push(project, built.sha, trainRef(base), { force: true }).pipe(Effect.orDie);

        const event: Domain.Event = {
          _tag: "Check",
          ref: trainRef(base).slice("refs/".length),
          base,
        };

        const run = yield* runs.create({ project, event, sha: built.sha }).pipe(Effect.orDie);
        const members = stale.filter((s) => !built.conflicts.includes(s.head.pr));
        // Those the train before had at the same head heard of it then, as when that one's base moved.
        const told = new Set(last?.heads.map((h) => `${h.pr} ${h.sha}`) ?? []);

        for (const s of members) {
          if (told.has(`${s.head.pr} ${s.head.sha}`)) continue;
          const others = members.filter((o) => o !== s).map((o) => `#${o.head.pr}`);
          yield* gitea.comment(
            repo,
            s.row.pr,
            `Calder lands this in a train${others.length === 0 ? "" : ` with ${others.join(", ")}`}: run ${run.id}.`,
            null,
          );
        }
      });

    /**
     * What held each `project/base` at the last tick, for `queue`, which reads their runs when it asks and
     * `making` as it is then.
     */
    let holding = new Map<string, Hold>();

    const tick = Effect.gen(function* () {
      // Taken first: a base whose making ends while this tick runs stays held, since the rows below predate that.
      const busy = new Set(making);
      // Requests are taken in order; one that holds its base branch makes later ones for it wait.
      const holds = new Map<string, Hold>();

      const pending = yield* db(
        sql<Row>`select * from merges where status in ('waiting', 'updating') order by requested_at`,
      );

      for (const key of new Set(pending.map((row) => `${row.project}/${row.base}`))) {
        const row = pending.find((r) => `${r.project}/${r.base}` === key)!;
        const repo = projects.get(row.project)?.repo;

        if (repo === undefined) continue;

        if (busy.has(key)) {
          holds.set(key, { _tag: "Making" });
          continue;
        }

        const train = yield* stepTrain(row.project, repo, row.base).pipe(
          Effect.catchDefect((defect) =>
            Effect.logWarning(`the merge train for ${key} failed`, defect).pipe(Effect.as(null)),
          ),
        );

        if (train !== null)
          holds.set(key, { _tag: "Train", run: train.id, prs: train.heads.map((h) => h.pr) });
      }

      const stale = new Map<string, Array<Stale>>();

      for (const row of pending) {
        const key = `${row.project}/${row.base}`;

        if (holds.has(key)) continue;

        const result = yield* advance(row).pipe(
          Effect.catchDefect((defect) =>
            Effect.gen(function* () {
              yield* Effect.logWarning(`merging ${row.project}#${row.pr} failed`, defect);
              yield* settle(
                row,
                "failed",
                defect instanceof Error ? defect.message : String(defect),
              );

              return null;
            }),
          ),
        );

        if (result === null) continue;

        if ("holds" in result)
          holds.set(result.holds, { _tag: "Update", pr: row.pr, run: result.run });
        else stale.set(key, [...(stale.get(key) ?? []), result]);
      }

      holding = holds;

      for (const [key, list] of stale) {
        if (holds.has(key)) continue;
        making.add(key);
        yield* startTrain(list[0]!.row.project, list[0]!.row.base, list).pipe(
          Effect.catchDefect((defect) =>
            Effect.logWarning(`starting a merge train for ${key} failed`, defect),
          ),
          Effect.ensuring(Effect.sync(() => making.delete(key))),
          Effect.forkIn(scope),
        );
      }
    }).pipe(Effect.catchCause((cause) => Effect.logError("merge queue tick failed", cause)));

    yield* tick.pipe(Effect.repeat(Schedule.spaced("30 seconds")), Effect.forkScoped);

    return {
      request: (project, pr) =>
        Effect.gen(function* () {
          const repo = projects.get(project)?.repo;

          if (repo === undefined)
            return yield* MergeRefused.make({ reason: `no project ${project}` });
          const pull = yield* gitea.pull(repo, pr);

          if (!pull.open)
            return yield* MergeRefused.make({
              reason: `pull request #${pr} is ${pull.merged ? "merged" : "closed"}`,
            });
          yield* db(sql`insert into merges (project, pr, base, status, message, requested_at)
          values (${project}, ${pr}, ${pull.base}, 'waiting', null, ${Date.now()})
          on conflict (project, pr) do update set base = excluded.base, message = null,
            status = case when merges.status = 'updating' then 'updating' else 'waiting' end,
            requested_at = case when merges.status in ('waiting', 'updating') then merges.requested_at else excluded.requested_at end`);

          const rows = yield* db(
            sql<Row>`select * from merges where project = ${project} and pr = ${pr}`,
          );

          return toRequest(rows[0]!);
        }),
      queue: (project) =>
        Effect.gen(function* () {
          const rows = yield* db(sql<Row>`select * from merges
          where project = ${project} and status in ('waiting', 'updating') order by requested_at`);

          const read = (id: string) =>
            Effect.gen(function* () {
              const runs = yield* db(
                sql<{ id: string; status: string }>`select id, status from runs where id = ${id}`,
              );

              if (runs[0] === undefined) return null;

              // As `calder status` says it: the reason the journal holds, or the steps it waits for.
              const steps = Rows.withReasons(
                (yield* db(Rows.loadSteps(id))).map((s) => Rows.step(s)),
              );

              const first = steps.find(
                (s) => !Rows.terminal(s.status) && (s.waiting ?? null) !== null,
              );

              return {
                ...runs[0],
                waiting: first === undefined ? null : { step: first.name, reason: first.waiting! },
              } satisfies Domain.QueueRun;
            });

          const newest = (pr: number) =>
            db(sql<{ id: string }>`select id from runs where project = ${project} and pr = ${pr}
            order by created_at desc limit 1`).pipe(
              Effect.flatMap((r) => (r[0] === undefined ? Effect.succeed(null) : read(r[0].id))),
            );

          return yield* Effect.forEach([...new Set(rows.map((r) => r.base))], (base) =>
            Effect.gen(function* () {
              const key = `${project}/${base}`;

              const hold: Hold | undefined = making.has(key)
                ? { _tag: "Making" }
                : holding.get(key);

              const requests = yield* Effect.forEach(
                rows.filter((r) => r.base === base),
                (r) => Effect.map(newest(r.pr), (run) => ({ ...toRequest(r), run })),
              );

              return {
                base,
                hold:
                  hold === undefined
                    ? null
                    : hold._tag === "Making"
                      ? hold
                      : { ...hold, run: hold.run === null ? null : yield* read(hold.run) },
                requests,
              };
            }),
          );
        }),
      list: (project) =>
        Effect.map(
          db(
            sql<Row>`select * from merges where project = ${project} order by requested_at desc limit 50`,
          ),
          (rows) => rows.map(toRequest),
        ),
    };
  }),
);
