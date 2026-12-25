import type { Domain } from "@calder-ci/api";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { readlinkSync } from "node:fs";
import * as Exec from "#/Exec.ts";
import { Hosting, isTangled, type Pull, Pulls, type Repo } from "./Forge.ts";
import { Config } from "./Config.ts";
import { Jobs } from "./Jobs.ts";
import {
  type Build,
  type Generation,
  Mirror,
  type Regenerate,
  said,
  type TrainHead,
} from "./Mirror.ts";
import { Projects } from "./Projects.ts";
import * as Rows from "./Rows.ts";
import type { Regenerated } from "#/Protocol.ts";
import { Runs } from "./Workflow.ts";

export type MergeStatus = Domain.MergeRequest["status"];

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
 * moves forward to it once that run passes. A train whose run failed for its hosts runs again as it is; one
 * whose checks failed is halved, by trains of its first members, each merged and generated anew, until
 * the one member that breaks it on top of those that landed is set aside, with one comment, until it moves
 * or is requested again. A single stale pull request gets its own update instead: the base merged into its
 * branch, which starts a run that only repeats what the update can affect. Calder makes each merge itself;
 * when the base's pipeline names `generated` outputs, a train or an update takes the generated files from those
 * outputs built for it (Mirror `merge`, `train`), so two pull requests that each regenerated them don't leave them
 * stale or conflicting when they merge together; a conflict only in files its `regenerated` names runs their
 * command instead. While a train's or an update's run is pending, requests for the same base wait, so that
 * none of them merges in between and makes it stale. A failed run keeps the request, with one comment on the
 * pull request, until a rerun of it or the run of a new push passes. A head that conflicts with its base is
 * dropped, with one comment naming the files, until a push moves it, or `calder merge` finds the conflict
 * gone. A refused merge ends the request with a comment, and so does a change of the pull request's base: it
 * merges only into the one it had when it was requested. So does a pull request that becomes a draft, and
 * `cancel` takes a request back; a train that has the pull request then runs again without it. Any other error, such as a branch or repository
 * that is gone, ends only that request, with a comment, and the queue goes on.
 */
export class MergeRefused extends Schema.TaggedError<MergeRefused>("calder/MergeRefused")(
  "MergeRefused",
  { reason: Schema.String },
) {}

export class Merges extends Context.Service<
  Merges,
  {
    readonly request: (
      project: string,
      pr: number,
    ) => Effect.Effect<Domain.MergeRequested, MergeRefused>;
    /**
     * Ends a request, with a comment, and leaves the pull request's runs alone. Refused once it ended or its
     * head landed; after this returns, Calder merges it only when asked again.
     */
    readonly cancel: (project: string, pr: number) => Effect.Effect<MergeRequest, MergeRefused>;
    readonly list: (project: string) => Effect.Effect<ReadonlyArray<MergeRequest>>;
    readonly queue: (project: string) => Effect.Effect<Domain.MergeQueue>;
  }
>()("calder/controller/Merges") {}

interface Row {
  readonly project: string;
  readonly pr: number;
  /** The base branch when the merge was requested, and the only one Calder merges it into. */
  readonly base: string;
  readonly status: MergeStatus;
  readonly message: string | null;
  readonly requested_at: number;
  /**
   * The head a failed train singled out, or that conflicts with the base (`dropped`), which waits until the
   * pull request moves or is requested again.
   */
  readonly aside: string | null;
  /** A dropped request's files that conflict, as JSON. */
  readonly conflicts: string | null;
}

/** A request whose pull request is green but behind its base. */
interface Stale {
  readonly row: Row;
  readonly repo: Repo;
  readonly head: TrainHead;
  /** The pull request's head branch. */
  readonly branch: string;
}

/** A train or an update that Calder makes, and since when. */
type Making = Extract<Domain.MergeHold, { readonly _tag: "Making" }>;

/** What holds a base, by run id: `queue` reads the runs. */
type Hold =
  | Making
  | { readonly _tag: "Train"; readonly run: string; readonly prs: ReadonlyArray<number> }
  | { readonly _tag: "Update"; readonly pr: number; readonly run: string | null };

/** Why Calder merges none of a pull request's heads, if it doesn't. */
const barred = (pull: Pull) =>
  pull.fork
    ? "Calder merges pull requests from this repository only"
    : pull.offered
      ? undefined
      : "neither the repository's owner nor a collaborator submitted it";

/** What a request dropped for a conflict says, and its pull request's comment. */
export const dropped = (base: string, conflicts: ReadonlyArray<string>) =>
  `merging ${base} conflicts${conflicts.length === 0 ? "" : ` in ${conflicts.join(", ")}`}; push a merge or rebase, which queues it again`;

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
    const hosting = yield* Hosting;
    const pulls = yield* Pulls;
    const mirror = yield* Mirror;
    const projects = yield* Projects;
    const spawner = yield* Exec.SpawnerTag;
    const runs = yield* Runs;
    const jobs = yield* Jobs;
    const config = yield* Config;

    const db = <A>(effect: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
      effect.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

    /**
     * Bases whose train or update Calder is making, in a fiber of its own since building generated outputs
     * takes a while: the tick leaves them alone until it ends.
     */
    const making = new Map<string, Making>();

    /** Says what of a base's train or update Calder is at. */
    const note = (project: string, base: string, at: Partial<Omit<Making, "_tag" | "since">>) => {
      const key = `${project}/${base}`;
      const made = making.get(key);

      if (made !== undefined) making.set(key, { ...made, ...at });
    };

    /**
     * Sets a request's outcome, or says false for one that already ended, which keeps its own: nobody hears
     * more of a request that was taken back.
     */
    const settle = (row: Row, status: MergeStatus, message: string | null) =>
      db(sql`update merges set status = ${status}, message = ${message}
      where project = ${row.project} and pr = ${row.pr} and status in ('waiting', 'updating', 'dropped')
      returning pr`).pipe(Effect.map((rows) => rows.length > 0));

    /** Held by what moves a branch for a request, so that `cancel` ends the request before or after it, not during. */
    const landing = Semaphore.makeUnsafe(1);

    /** Whether every one of these pull requests still has an open request. */
    const asked = (project: string, prs: ReadonlyArray<number>) =>
      db(sql<{ pr: number }>`select pr from merges
        where project = ${project} and status in ('waiting', 'updating', 'dropped')`).pipe(
        Effect.map((rows) => prs.every((pr) => rows.some((row) => row.pr === pr))),
      );

    /** Whether these pull requests are still to merge as they are: requested, and open on the base at these heads. */
    const stand = (project: string, repo: Repo, base: string, heads: ReadonlyArray<TrainHead>) =>
      Effect.gen(function* () {
        const now = yield* Effect.forEach(heads, (h) => pulls.get(repo, h.pr));

        return (
          (yield* asked(
            project,
            heads.map((h) => h.pr),
          )) &&
          now.every(
            (pull, i) =>
              pull.state === "open" &&
              !pull.draft &&
              pull.base === base &&
              pull.sha === heads[i]!.sha &&
              barred(pull) === undefined,
          )
        );
      });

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

    /** Tells a pull request that its merge failed, and why where a comment may (Pulls `comment`). */
    const tellFailed = (repo: Repo, pr: number, message: string) =>
      pulls.comment(
        repo,
        pr,
        `Calder didn't merge this: ${isTangled(repo) ? "Calder's app says why" : message}`,
        null,
      );

    /**
     * Ends the request of a pull request that landed, once its forge says so too. Until then the request
     * stays, and the next tick finds the head in the base and asks again.
     */
    const landed = (row: Row, repo: Repo, pull: Pull) =>
      pulls.landed(repo, pull).pipe(
        Effect.andThen(settle(row, "merged", null)),
        Effect.catchDefect((defect) =>
          Effect.logWarning(`marking ${row.project}#${row.pr} merged failed`, defect),
        ),
        Effect.as(null),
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
        const pull = yield* pulls.get(repo, row.pr);

        if (pull.state !== "open")
          return yield* settle(row, pull.state, null).pipe(Effect.as(null));

        const bar = barred(pull);

        if (bar !== undefined) return yield* settle(row, "failed", bar).pipe(Effect.as(null));

        const fail = (message: string) =>
          Effect.gen(function* () {
            if (yield* settle(row, "failed", message)) yield* tellFailed(repo, row.pr, message);

            return null;
          });

        // Whoever opened a pull request may change its base, also without write access to the repository.
        if (pull.base !== row.base)
          return yield* fail(
            `its base changed from ${row.base} to ${pull.base} since it was requested; \`calder merge ${row.project} ${row.pr}\` merges it into ${pull.base}`,
          );

        if (pull.draft)
          return yield* fail(
            `it became a draft; once it is ready, \`calder merge ${row.project} ${row.pr}\` merges it`,
          );

        if (row.aside === pull.sha) return null;

        // A push queues it again.
        if (row.aside !== null)
          yield* db(sql`update merges set aside = null, conflicts = null,
            status = case when status = 'dropped' then 'waiting' else status end,
            message = case when status = 'dropped' then null else message end
          where project = ${row.project} and pr = ${row.pr}`);
        const holds = `${row.project}/${pull.base}`;

        // A run into another base may have left out rules (`notInto`). After a retarget, Intake's sweep starts
        // one into the new base.
        const runs = yield* db(sql<{ id: string; status: string }>`select id, status from runs
        where project = ${row.project} and pr = ${row.pr} and sha = ${pull.sha}
          and json_extract(event, '$.base') = ${pull.base} order by created_at desc limit 1`);

        const run = runs[0];
        const pending = run === undefined || ["queued", "planning", "running"].includes(run.status);

        // A failed run keeps the request, before anything updates its head: a rerun of that run that passes,
        // or a new push whose run does, merges it. Meanwhile it holds no base, so the others go on.
        if (!pending && run.status !== "passed") {
          const held = `its run ${run.id} ${run.status}; Calder merges this once a rerun of it or a run of a new push passes`;

          if (row.message === held && row.status === "waiting") return null;

          if ((yield* settle(row, "waiting", held)) && row.message !== held)
            yield* pulls.comment(repo, row.pr, `Calder didn't merge this yet: ${held}.`, null);

          return null;
        }

        yield* mirror.fetch(row.project).pipe(Effect.ignore);
        const base = yield* hosting.head(repo, pull.base);

        // A train landed it, or a controller that stopped before it could say so. Merging it again would only
        // add an empty merge and a run.
        if (yield* contains(row.project, pull.sha, base)) return yield* landed(row, repo, pull);

        // A head without a pipeline gets no run, so it would wait for one without a word. The mirror must
        // have the head, since it says the same of a commit it doesn't have.
        if (
          run === undefined &&
          Option.isSome(yield* Effect.option(mirror.commit(row.project, pull.sha))) &&
          !(yield* mirror.hasPipeline(row.project, pull.sha))
        ) {
          const held = `its head ${pull.sha.slice(0, 12)} has no .calder/ci.ts, so no run checks it; Calder merges this once a push brings one`;

          if (row.message === held && row.status === "waiting") return null;

          if ((yield* settle(row, "waiting", held)) && row.message !== held)
            yield* pulls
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

        const merged = yield* landing.withPermits(1)(
          Effect.gen(function* () {
            // Taken back since this tick read it.
            if (!(yield* asked(row.project, [row.pr]))) return false;

            return yield* pulls
              .land(repo, pull)
              .pipe(Effect.catch((refused) => Effect.succeed({ refused })));
          }),
        );

        if (typeof merged === "object") return yield* fail(merged.refused);

        if (merged) return yield* landed(row, repo, pull);

        // Not yet: an update keeps its base, or the others would merge first and make it stale.
        return row.status === "updating" ? { holds, run: run?.id ?? null } : null;
      });

    /**
     * The attribute paths of the flake outputs with the generated files and the regenerated files with their
     * commands (`Calder.project`'s `generated` and `regenerated`), as the base's pipeline says in the newest
     * plan of the base's own runs: its pushes, schedules and manual runs.
     */
    const declaredOf = (project: string, base: string) =>
      db(
        sql<{
          generated: string;
          regenerated: string;
        }>`select generated, regenerated from pipeline_generated where project = ${project} and branch = ${base}`,
      ).pipe(
        Effect.map(
          (
            rows,
          ): {
            readonly generated: ReadonlyArray<string>;
            readonly regenerated: ReadonlyArray<Regenerated>;
          } =>
            rows[0] === undefined
              ? { generated: [], regenerated: [] }
              : {
                  generated: JSON.parse(rows[0].generated),
                  regenerated: JSON.parse(rows[0].regenerated),
                },
        ),
      );

    /**
     * Runs a job for a merge in a pull-request worker, since the merge holds the pull request's code. It takes
     * no slot, but this host's memory has to have room for it.
     */
    const mergeJob = (
      project: string,
      base: string,
      sha: string,
      job:
        | { readonly _tag: "Generate"; readonly attr: string }
        | { readonly _tag: "Regenerate"; readonly regenerated: Regenerated },
    ) =>
      Effect.map(
        runs.local(
          {
            project,
            expected: 0,
            run: 0,
            label: `${project}'s merge of ${base}`,
          },
          jobs.run(
            {
              ...job,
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
            // A job that hangs, such as on a download, ends rather than holding its base's merges.
            { pool: "pr", onEvent: () => Effect.void, timeout: 20 * 60_000 },
          ),
        ),
        ({ result }) => result,
      );

    /** Builds a `generated` output of a merge and roots the store path it reports, which evaluates nothing. */
    const build =
      (project: string, base: string): Build =>
      (sha, attr, link) =>
        Effect.gen(function* () {
          note(project, base, { step: `building ${attr}` });
          const result = yield* mergeJob(project, base, sha, { _tag: "Generate", attr });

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

    /** Runs a `regenerated` command on a merge and returns the files it names. */
    const regenerate =
      (project: string, base: string): Regenerate =>
      (sha, regenerated) =>
        Effect.gen(function* () {
          note(project, base, { step: `running ${regenerated.run}` });
          const result = yield* mergeJob(project, base, sha, { _tag: "Regenerate", regenerated });

          if (result._tag !== "Regenerated")
            return yield* Effect.fail("message" in result ? result.message : result._tag);
          const named = Object.keys(result.files);

          // Only the files it declares, at paths of the repository's own, so nothing else of the merge's tree
          // or of this host comes from the job.
          if (
            named.length !== regenerated.files.length ||
            regenerated.files.some((f) => !named.includes(f)) ||
            named.some((f) => f.split("/").some((part) => ["", ".", "..", ".git"].includes(part)))
          )
            return yield* Effect.fail(
              `its worker reported ${named.join(", ")}, not ${regenerated.files.join(", ")}`,
            );

          return result.files;
        });

    /** How the merges into a base make the files its pipeline generates. */
    const generationOf = (project: string, base: string) =>
      Effect.map(declaredOf(project, base), ({ generated, regenerated }): Generation => ({
        generated,
        build: build(project, base),
        regenerated,
        regenerate: regenerate(project, base),
      }));

    /**
     * Takes a request whose head conflicts with its base out of the queue until a push moves it, with one
     * comment naming the files.
     */
    const drop = (stale: Stale, conflicts: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const { row, repo } = stale;
        const message = dropped(row.base, conflicts);

        const open = yield* db(sql`update merges set status = 'dropped', aside = ${stale.head.sha},
          conflicts = ${JSON.stringify(conflicts)}, message = ${message}
        where project = ${row.project} and pr = ${row.pr} and status in ('waiting', 'updating') returning pr`);

        if (open.length === 0) return;
        yield* pulls.comment(
          repo,
          row.pr,
          `Calder took this out of the merge queue: ${message}.`,
          null,
        );
      });

    /**
     * Merges the base into one pull request's branch, the way without a train, as a train merges it, and
     * pushes it to the branch.
     */
    const update = (stale: Stale) =>
      Effect.gen(function* () {
        const { row, repo, head, branch } = stale;
        note(row.project, row.base, { update: true, prs: [row.pr], step: undefined });

        const fail = (message: string) =>
          Effect.gen(function* () {
            if (yield* settle(row, "failed", message)) yield* tellFailed(repo, row.pr, message);
          });

        const base = yield* hosting.head(repo, row.base);
        // The base may have moved since the tick fetched, such as by a merge of this tick's.
        yield* mirror.fetch(row.project).pipe(Effect.orDie);

        const merged = yield* mirror
          .merge(
            row.project,
            head.sha,
            base,
            `Merge branch '${row.base}' into ${branch}`,
            yield* generationOf(row.project, row.base),
          )
          .pipe(Effect.orDie);

        // Building took a while: a pull request closed, retargeted or pushed to since is the next tick's.
        if (!(yield* stand(row.project, repo, row.base, [head]))) return;

        if ("conflicts" in merged) return yield* drop(stale, merged.conflicts);

        if ("refused" in merged)
          return yield* fail(`merging ${row.base} into it failed: ${merged.refused}`);

        // Only onto the head whose run passed: a push or a deletion since makes it fail.
        const pushed = yield* landing.withPermits(1)(
          Effect.gen(function* () {
            // Taken back while Calder merged, so its branch stays as it is.
            if (!(yield* asked(row.project, [row.pr]))) return undefined;

            return yield* mirror
              .push(row.project, merged.sha, `refs/heads/${branch}`, { lease: head.sha })
              .pipe(
                Effect.as(null),
                Effect.catch((e) => Effect.succeed(e.message)),
              );
          }),
        );

        if (pushed === undefined) return;

        if (pushed !== null) {
          // The branch moved, and the new head's own run goes first.
          if ((yield* pulls.get(repo, row.pr)).sha !== head.sha) return;

          return yield* fail(`pushing the merge of ${row.base} into it failed: ${pushed}`);
        }

        yield* settle(row, "updating", null);
      });

    const trainRef = (base: string) => `refs/calder/check/train-${base}`;
    const scope = yield* Effect.scope;
    /** Bases whose branch refused a train's push, until the controller restarts. */
    const refusing = new Set<string>();

    /**
     * The newest train run of a base, or its newest that ended without passing, with the base it started from
     * and the heads it merged.
     */
    const lastTrain = (project: string, base: string, options?: { readonly failed?: boolean }) =>
      Effect.gen(function* () {
        const rows = yield* db(sql<{
          id: string;
          status: string;
          sha: string;
          created_at: number;
          error_tag: string | null;
        }>`select id, status, sha, created_at, error_tag from runs
        where project = ${project} and branch = ${trainRef(base).slice("refs/".length)} and event like ${'{"_tag":"Check"%'}
          and (${options?.failed === true ? 1 : 0} = 0 or status in ('failed', 'errored'))
        order by created_at desc limit 1`);

        const run = rows[0];

        if (run === undefined) return null;

        // Only the newest train's commit has a ref, so a mirror made since may lack a failed one's: then
        // there is none to halve, rather than a base stuck on it.
        const of =
          options?.failed === true
            ? yield* mirror.trainOf(project, run.sha).pipe(Effect.option)
            : Option.some(yield* mirror.trainOf(project, run.sha).pipe(Effect.orDie));

        return Option.isNone(of) ? null : { ...run, ...of.value };
      });

    type Train = NonNullable<Effect.Success<ReturnType<typeof lastTrain>>>;

    /**
     * How many of a train's members landed: 0 while the base is where the train started, i once the base
     * is its merge of its i-th member, null when the base is elsewhere.
     */
    const landedOf = (train: Train, head: string) =>
      head === train.base ? 0 : train.heads.findIndex((h) => h.tip === head) + 1 || null;

    /** As `landedOf`, also where another train of its first i members from there landed, as its half does. */
    const landedAlike = (project: string, train: Train, head: string) =>
      head === train.base
        ? Effect.succeed(0)
        : mirror.trainOf(project, head).pipe(
            Effect.map((of) =>
              of.base === train.base &&
              of.heads.length > 0 &&
              of.heads.every((h, i) => h.pr === train.heads[i]?.pr && h.sha === train.heads[i]?.sha)
                ? of.heads.length
                : null,
            ),
            // The mirror lacks a commit pushed since it last fetched, which is no train of Calder's.
            Effect.orElseSucceed(() => null),
          );

    /**
     * Whether a train is still what it merged: the base is where it started or at one of its merges, and its
     * members still to land `stand`.
     */
    const current = (project: string, repo: Repo, base: string, train: Train) =>
      Effect.gen(function* () {
        const landed = landedOf(train, yield* hosting.head(repo, base));

        if (landed === null) return false;
        const rest = train.heads.slice(landed);

        return rest.length > 0 && (yield* stand(project, repo, base, rest));
      });

    /**
     * Whether a train's run failed for its hosts rather than its code: its planning died, or no step failed
     * with a failure of its own other than `Calder.Infrastructure`, so steps that died, such as on an
     * evaluation killed or an agent gone, failed it.
     */
    const forHosts = (train: Train) =>
      train.status === "errored"
        ? Effect.succeed(train.error_tag === "Died")
        : db(sql`select 1 from steps where run_id = ${train.id} and status = 'failed'
          and coalesce(error_tag, '') <> 'Infrastructure' limit 1`).pipe(
            Effect.map((rows) => rows.length === 0),
          );

    /** Its runs of the same merges, each rerun in place counting as one more. */
    const triesOf = (project: string, train: Train) =>
      db(sql<{ tries: number }>`select count(*) + coalesce(sum(retries), 0) as tries from runs
      where project = ${project} and sha = ${train.sha} and event like ${'{"_tag":"Check"%'}`).pipe(
        Effect.map((rows) => rows[0]?.tries ?? 0),
      );

    /**
     * Lands a train whose run passed, while the base and its pull requests' heads are as it merged them, and
     * reruns one that failed for its hosts. Returns the train that holds the base, one whose run is pending,
     * or null.
     */
    const stepTrain = (project: string, repo: Repo, base: string) =>
      Effect.gen(function* () {
        const train = yield* lastTrain(project, base);

        if (train === null || train.status === "cancelled") return null;
        const pending = ["queued", "planning", "running"].includes(train.status);

        // One that failed for its checks is `bisecting`'s.
        if (
          !pending &&
          train.status !== "passed" &&
          (!(yield* forHosts(train)) || (yield* triesOf(project, train)) >= 3)
        )
          return null;

        const still = yield* current(project, repo, base, train);

        if (pending) {
          if (still) return train;
          yield* runs.cancel(
            train.id,
            "the base or a pull request in the train moved, or one is no longer to merge",
          );

          return null;
        }

        if (!still) return null;

        // The same merges run again, so a failure of the hosts doesn't single out a pull request.
        if (train.status !== "passed") {
          const again = yield* runs
            .rerun(train.id, { reason: "the train failed for its hosts, not its checks" })
            .pipe(Effect.orDie);

          return { ...train, id: again.id };
        }

        if (refusing.has(`${project}/${base}`)) return null;

        // The push only moves the base forward, so it fails if the base moved since; then the next tick
        // builds a new train. Anything else, such as a protected branch, means no trains for this base.
        const refused = yield* landing.withPermits(1)(
          Effect.gen(function* () {
            // A request taken back since, for one: then the next tick makes a train without it.
            if (!(yield* current(project, repo, base, train))) return null;

            return yield* mirror.push(project, train.sha, `refs/heads/${base}`).pipe(
              Effect.as(null),
              Effect.catch((e) => Effect.succeed(e)),
            );
          }),
        );

        if (refused !== null && (yield* hosting.head(repo, base)) === train.base) {
          yield* Effect.logWarning(
            `pushing train ${train.id} to ${project}'s ${base} failed, so its requests merge one at a time`,
            refused,
          );
          refusing.add(`${project}/${base}`);
        }

        return null;
      });

    const runTrain = (project: string, base: string, sha: string) =>
      Effect.gen(function* () {
        yield* mirror.push(project, sha, trainRef(base), { force: true });

        const event: Domain.Event = {
          _tag: "Check",
          ref: trainRef(base).slice("refs/".length),
          base,
        };

        return yield* runs.create({ project, event, sha });
      }).pipe(Effect.orDie);

    const list = (prs: ReadonlyArray<number>) =>
      prs.length < 2
        ? prs.map((pr) => `#${pr}`).join("")
        : `${prs
            .slice(0, -1)
            .map((pr) => `#${pr}`)
            .join(", ")} and #${prs.at(-1)}`;

    /**
     * Takes the member of a failed train that breaks it out of the queue, with one comment: the train's
     * members before it landed without it, and it failed on top of them.
     */
    const setAside = (stale: Stale, failed: Train, landed: number) =>
      Effect.gen(function* () {
        const { pr, sha } = stale.head;

        const all = yield* db(sql<{ id: string; sha: string }>`select id, sha from runs
        where project = ${stale.row.project} and branch = ${trainRef(stale.row.base).slice("refs/".length)}
          and event like ${'{"_tag":"Check"%'} and status in ('failed', 'errored')
        order by created_at desc limit 20`);

        // The runs of this bisection that had it, each a train of its members up to some point.
        const ran: Array<string> = [];

        for (const run of all) {
          // A train commit the mirror lost since is left out of the list.
          const of = yield* mirror.trainOf(stale.row.project, run.sha).pipe(Effect.option);

          if (
            of._tag === "Some" &&
            of.value.base === failed.base &&
            of.value.heads.some((h) => h.pr === pr && h.sha === sha)
          )
            ran.push(run.id);
        }

        const before = failed.heads.slice(0, landed).map((h) => h.pr);

        const merged =
          before.length === 0
            ? `into ${stale.row.base} alone`
            : `after ${list(before)}, which landed without it`;

        const runsSaid = `train run${ran.length === 1 ? "" : "s"} ${ran.toReversed().join(", ")}`;
        const again = `\`calder merge ${stale.row.project} ${pr}\``;

        const open = yield* db(sql`update merges set aside = ${sha},
          message = ${`set aside: merged ${merged}, it fails ${runsSaid}; a push or ${again} queues it again`}
        where project = ${stale.row.project} and pr = ${pr} and status in ('waiting', 'updating') returning pr`);

        if (open.length === 0) return;
        yield* pulls.comment(
          stale.repo,
          pr,
          `Calder took this out of the merge queue: merged ${merged}, it fails ${runsSaid}. A push to it, or ${again}, queues it again.`,
          null,
        );
      });

    /**
     * A train that failed for its checks never runs again as it was. While its members that didn't land still
     * wait as it merged them, requested before it ran, Calder halves them: the train of their first half
     * runs, and lands if it passes. It is merged anew, since a train's files are generated only for all it
     * merged. While the base is where the train started or its first members landed, that half goes on with
     * the train; once the base moved elsewhere, it is a new train on it. Each run halves what may break it,
     * until one member is left, which broke the train on top of what landed.
     * Returns that train, the base's head, how many of the train's members landed as it merged them, null
     * when the base moved elsewhere, and those that wait, or null when there is no such train.
     */
    const bisecting = (project: string, repo: Repo, base: string, stale: ReadonlyArray<Stale>) =>
      Effect.gen(function* () {
        const failed = yield* lastTrain(project, base, { failed: true });

        // One that failed for its hosts runs again whole (`stepTrain`) until its tries are up.
        if (failed === null || ((yield* forHosts(failed)) && (yield* triesOf(project, failed)) < 3))
          return null;
        const head = yield* hosting.head(repo, base);
        const landed = yield* landedAlike(project, failed, head);
        const rest: Array<Stale> = [];

        for (const member of failed.heads.slice(landed ?? 0)) {
          const waiting = stale.find(
            (s) =>
              s.head.pr === member.pr &&
              s.head.sha === member.sha &&
              s.row.requested_at < failed.created_at,
          );

          if (waiting !== undefined) rest.push(waiting);
          // Off its chain, a member that doesn't wait must have landed another way.
          else if (landed !== null || !(yield* contains(project, member.sha, head))) return null;
        }

        return rest.length === 0 ? null : { failed, head, landed, rest };
      });

    /**
     * Merges green pull requests behind their base into a train and runs it. Each one left out says why,
     * once, and again only when that changes. One that halves a failed train announces nothing, since its
     * members heard of that one, and goes on with it from `onto` where the base is still on that train.
     */
    const formTrain = (
      project: string,
      base: string,
      stale: ReadonlyArray<Stale>,
      halves?: { readonly onto: string; readonly start: string },
    ) =>
      Effect.gen(function* () {
        note(project, base, { update: false, prs: stale.map((s) => s.head.pr) });
        const { repo } = stale[0]!;
        const last = yield* lastTrain(project, base);
        const baseSha = halves?.onto ?? (yield* hosting.head(repo, base));
        yield* mirror.fetch(project).pipe(Effect.orDie);

        const built = yield* mirror
          .train(
            project,
            baseSha,
            stale.map((s) => s.head),
            yield* generationOf(project, base),
            halves?.start,
          )
          .pipe(Effect.orDie);

        // No head merged, each onto the base alone: those that conflict with it are dropped, and the first
        // that failed otherwise gets an update of its own, which says why.
        if (built.sha === null) {
          for (const { pr, refusal } of built.conflicts)
            if ("conflicts" in refusal)
              yield* drop(
                stale.find((s) => s.head.pr === pr)!,
                refusal.conflicts,
              );
          const other = built.conflicts.find((c) => "refused" in c.refusal);

          if (other === undefined) return;
          const next = stale.find((s) => s.head.pr === other.pr)!;

          return (yield* stand(project, repo, base, [next.head])) ? yield* update(next) : undefined;
        }

        const members = stale.filter((s) => !built.conflicts.some((c) => c.pr === s.head.pr));

        // Building took a while: where a member changed or was taken back since, the next tick makes another.
        if (
          !(yield* stand(
            project,
            repo,
            base,
            members.map((s) => s.head),
          ))
        )
          return;

        const run = yield* runTrain(project, base, built.sha);

        // What Calder said of a member before, such as a train leaving it out, is past, and asking again
        // keeps it (`request`).
        for (const s of members)
          if (s.row.message !== null)
            yield* db(sql`update merges set message = null
            where project = ${project} and pr = ${s.head.pr} and status in ('waiting', 'updating')`);
        // Those the train before had at the same head heard of it then, as when that one's base moved.
        const told = new Set(last?.heads.map((h) => `${h.pr} ${h.sha}`) ?? []);

        for (const s of halves === undefined ? members : []) {
          if (told.has(`${s.head.pr} ${s.head.sha}`)) continue;
          const others = members.filter((o) => o !== s).map((o) => `#${o.head.pr}`);
          yield* pulls.comment(
            repo,
            s.row.pr,
            `Calder lands this in a train${others.length === 0 ? "" : ` with ${others.join(", ")}`}: run ${run.id}.`,
            null,
          );
        }

        for (const { pr, refusal } of built.conflicts) {
          const s = stale.find((o) => o.head.pr === pr)!;

          const before = members
            .filter((o) => o.row.requested_at < s.row.requested_at)
            .map((o) => o.head.pr);

          // Merged onto the base alone, it conflicts with the base itself.
          if (before.length === 0 && "conflicts" in refusal) {
            yield* drop(s, refusal.conflicts);
            continue;
          }

          const why =
            before.length === 0
              ? `${said(refusal)} with ${base}`
              : `${said(refusal)} after ${list(before)}; it goes again once those landed`;

          const message = `a train left it out: ${why}`;

          if (s.row.message === message) continue;

          const open = yield* db(sql`update merges set message = ${message}
          where project = ${project} and pr = ${pr} and status in ('waiting', 'updating') returning pr`);

          if (open.length === 0) continue;
          yield* pulls.comment(repo, pr, `Calder left this out of train ${run.id}: ${why}.`, null);
        }
      });

    /** Puts green pull requests behind their base in a train, or updates one the way without a train. */
    const startTrain = (
      project: string,
      base: string,
      stale: ReadonlyArray<Stale>,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const { repo } = stale[0]!;

        if (refusing.has(`${project}/${base}`)) return yield* update(stale[0]!);
        const suspect = yield* bisecting(project, repo, base, stale);

        if (suspect !== null) {
          const { failed, head, landed, rest } = suspect;

          if (landed === null || rest.length > 1)
            return yield* formTrain(project, base, rest.slice(0, Math.ceil(rest.length / 2)), {
              onto: head,
              start: landed === null ? head : failed.base,
            });

          const culprit = rest[0]!;
          yield* setAside(culprit, failed, landed);
          const others = stale.filter((s) => s !== culprit);

          return others.length === 0 ? undefined : yield* startTrain(project, base, others);
        }

        if (stale.length === 1) return yield* update(stale[0]!);

        return yield* formTrain(project, base, stale);
      });

    /**
     * What held each `project/base` at the last tick, for `queue`, which reads their runs when it asks and
     * `making` as it is then.
     */
    let holding = new Map<string, Hold>();

    const tick = Effect.gen(function* () {
      // Taken first: a base whose making ends while this tick runs stays held, since the rows below predate that.
      const busy = new Map(making);
      // Requests are taken in order; one that holds its base branch makes later ones for it wait.
      const holds = new Map<string, Hold>();

      const pending = yield* db(
        sql<Row>`select * from merges where status in ('waiting', 'updating', 'dropped') order by requested_at`,
      );

      // Also of a base whose requests were all taken back, so that its train doesn't run on.
      const running = yield* db(sql<{
        project: string;
        branch: string;
      }>`select project, branch from runs
        where status in ('queued', 'planning', 'running') and event like ${'{"_tag":"Check",%'}
          and branch like 'calder/check/train-%'`);

      const bases = new Map(
        [
          ...pending,
          ...running.map((run) => ({
            project: run.project,
            base: run.branch.slice("calder/check/train-".length),
          })),
        ].map(({ project, base }) => [`${project}/${base}`, { project, base }]),
      );

      for (const [key, { project, base }] of bases) {
        const repo = projects.get(project)?.repo;

        if (repo === undefined) continue;

        const made = busy.get(key);

        if (made !== undefined) {
          holds.set(key, made);
          continue;
        }

        const train = yield* stepTrain(project, repo, base).pipe(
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
              const message = defect instanceof Error ? defect.message : String(defect);
              const open = yield* settle(row, "failed", message);
              const repo = projects.get(row.project)?.repo;

              // The forge may be what failed.
              if (open && repo !== undefined)
                yield* tellFailed(repo, row.pr, message).pipe(
                  Effect.catchCause((cause) => Effect.logWarning("commenting failed", cause)),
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
        making.set(key, {
          _tag: "Making",
          since: Date.now(),
          prs: list.map((s) => s.head.pr),
          update: list.length === 1,
        });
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
          const pull = yield* pulls.get(repo, pr);

          if (pull.state !== "open")
            return yield* MergeRefused.make({ reason: `pull request #${pr} is ${pull.state}` });

          const bar = barred(pull);

          if (bar !== undefined) return yield* MergeRefused.make({ reason: bar });

          if (pull.draft)
            return yield* MergeRefused.make({ reason: `pull request #${pr} is a draft` });

          const before = (yield* db(
            sql<Row>`select * from merges where project = ${project} and pr = ${pr}`,
          ))[0];

          // Dropped for a conflict at this head: it stays out while the merge still conflicts in a file it did.
          if (
            before?.status === "dropped" &&
            before.aside === pull.sha &&
            before.base === pull.base
          ) {
            const head = yield* hosting.head(repo, pull.base);
            yield* mirror.fetch(project).pipe(Effect.ignore);

            // A check that can't run queues it, and the queue's own merge decides.
            const now = yield* mirror
              .conflicts(project, pull.sha, head)
              .pipe(Effect.orElseSucceed(() => null));

            const was: ReadonlyArray<string> = JSON.parse(before.conflicts ?? "[]");

            if (now !== null && (was.length === 0 || now.some((f) => was.includes(f))))
              return toRequest(before);
          }

          // A request that waits keeps what Calder said of it, which the next tick would only say again.
          yield* db(sql`insert into merges (project, pr, base, status, message, requested_at)
          values (${project}, ${pr}, ${pull.base}, 'waiting', null, ${Date.now()})
          on conflict (project, pr) do update set base = excluded.base, aside = null, conflicts = null,
            message = case when merges.status in ('waiting', 'updating') and merges.aside is null
              then merges.message end,
            status = case when merges.status = 'updating' then 'updating' else 'waiting' end,
            requested_at = case when merges.status in ('waiting', 'updating') and merges.aside is null
              then merges.requested_at else excluded.requested_at end`);

          const rows = yield* db(
            sql<Row>`select * from merges where project = ${project} and pr = ${pr}`,
          );

          const refused =
            before !== undefined &&
            before.message !== null &&
            (before.status === "failed" || before.status === "dropped" || before.aside !== null)
              ? before.message
              : undefined;

          return { ...toRequest(rows[0]!), ...(refused === undefined ? {} : { refused }) };
        }),
      cancel: (project, pr) =>
        Effect.gen(function* () {
          const repo = projects.get(project)?.repo;

          if (repo === undefined)
            return yield* MergeRefused.make({ reason: `no project ${project}` });

          const cancelled = yield* landing.withPermits(1)(
            Effect.gen(function* () {
              const row = (yield* db(
                sql<Row>`select * from merges where project = ${project} and pr = ${pr}`,
              ))[0];

              if (row === undefined || !["waiting", "updating", "dropped"].includes(row.status))
                return yield* MergeRefused.make({
                  reason: `pull request #${pr} isn't in the merge queue${row === undefined ? "" : `: its request ended as ${row.status}`}`,
                });

              // A train may have landed it since the last tick, which is when its request ends as merged.
              const pull = yield* pulls.get(repo, pr);
              const head = yield* hosting.head(repo, row.base);
              yield* mirror.fetch(project).pipe(Effect.ignore);

              if (pull.state === "closed")
                return yield* MergeRefused.make({
                  reason: `pull request #${pr} is closed, which ends its request`,
                });

              if (pull.state === "merged" || (yield* contains(project, pull.sha, head)))
                return yield* MergeRefused.make({
                  reason: `pull request #${pr} is in ${row.base} already`,
                });

              yield* settle(row, "cancelled", null);

              return { ...toRequest(row), status: "cancelled" as const, message: null };
            }),
          );

          yield* pulls
            .comment(
              repo,
              pr,
              `This is out of the merge queue: its request was taken back with \`calder merge --cancel\`. \`calder merge ${project} ${pr}\` queues it again.`,
              null,
            )
            .pipe(Effect.catchCause((cause) => Effect.logWarning("commenting failed", cause)));

          return cancelled;
        }),
      queue: (project) =>
        Effect.gen(function* () {
          const rows = yield* db(sql<Row>`select * from merges
          where project = ${project} and status in ('waiting', 'updating', 'dropped') order by requested_at`);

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

              const hold: Hold | undefined = making.get(key) ?? holding.get(key);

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
