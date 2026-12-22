import { BunHttpServer } from "@effect/platform-bun";
import type { Domain } from "@calder-ci/api";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as HttpRouter from "effect/http/HttpRouter";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";
import { Config } from "#/controller/Config.ts";
import type { Repo } from "#/controller/Forge.ts";
import { serve } from "#/controller/Http.ts";
import { Projects } from "#/controller/Projects.ts";
import type { RunRow, StepRow } from "#/controller/Rows.ts";
import * as Watch from "./Watch.ts";

/** `org.tangled.ci.defs#workflowRun`, which the web app shows a check as. */
interface Workflow {
  readonly id: string;
  readonly status: "pending" | "running" | "failed" | "cancelled" | "success";
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly error?: string;
  readonly definition: {
    readonly id: string;
    readonly source: { readonly $type: string; readonly name: string; readonly link: string };
    readonly triggers: ReadonlyArray<string>;
  };
}

/** `org.tangled.ci.defs#pipeline`: a run. */
export interface Pipeline {
  readonly id: string;
  readonly repo: Repo;
  readonly trigger: { readonly $type: string; readonly [field: string]: string };
  readonly commit: string;
  readonly createdAt: string;
  readonly workflows: ReadonlyArray<Workflow>;
}

/** What the public answers are made of, so nothing else of a run or a step can get into one. */
type Run = Pick<
  RunRow,
  "id" | "sha" | "event" | "status" | "created_at" | "started_at" | "finished_at"
>;

type Step = Pick<StepRow, "name" | "status"> & Partial<Pick<StepRow, "started_at" | "finished_at">>;

/** The most workflows the lexicon lets a pipeline hold, and the longest id it lets one have. */
const mostWorkflows = 50;
const longestId = 128;

/** The most commits and pipelines the lexicon lets a query ask for. */
const most = 250;

/** The newest pipelines of an answer that list their steps, and the most steps read for them. */
const detailed = 50;
const mostSteps = 10_000;

/** How many requests may wait for the journal, which answers one at a time. */
const mostWaiting = 32;

/** On Tangled `blocked` waits for someone's approval, so a step that a failure blocked is cancelled there. */
const stepStatus: Record<Domain.StepStatus, Workflow["status"]> = {
  pending: "pending",
  queued: "pending",
  running: "running",
  passed: "success",
  reused: "success",
  skipped: "success",
  failed: "failed",
  died: "failed",
  blocked: "cancelled",
  cancelled: "cancelled",
};

const runStatus: Record<Domain.RunStatus, Workflow["status"]> = {
  queued: "pending",
  planning: "running",
  running: "running",
  passed: "success",
  failed: "failed",
  errored: "failed",
  cancelled: "cancelled",
};

/** Which steps a pipeline without room for all of them shows. */
const urgency: ReadonlyArray<Workflow["status"]> = [
  "failed",
  "running",
  "pending",
  "cancelled",
  "success",
];

/** The runs Tangled shows, by the trigger it knows them by. A schedule's or a cleanup's would hide a push's. */
const triggers: Readonly<Record<string, Domain.Event["_tag"]>> = {
  "org.tangled.event.push": "Push",
  "org.tangled.event.pullRequest": "PullRequest",
};

const triggerOf = (repo: Repo, run: Run): Pipeline["trigger"] => {
  const event = JSON.parse(run.event) as Domain.Event;

  return event._tag === "PullRequest"
    ? {
        $type: "org.tangled.event.pullRequest",
        pull: `at://${repo}/org.tangled.track.ticket/${event.number}`,
        targetBranch: event.base,
        ...(event.head.startsWith("refs/") ? {} : { sourceBranch: event.head }),
        sourceSha: run.sha,
      }
    : {
        $type: "org.tangled.event.push",
        repo,
        ref: `refs/heads/${event._tag === "Push" ? event.branch : ""}`,
        // Calder doesn't keep where the branch was before.
        oldSha: "0".repeat(run.sha.length),
        newSha: run.sha,
      };
};

/**
 * A run as Tangled shows it: first the run itself, as `calder`, then its steps, without those there is no room
 * for. A failure says only where Calder's log is, behind Calder's sign-in: its own message may quote anything a
 * step printed.
 */
export const pipelineOf = (
  repo: Repo,
  run: Run,
  steps: ReadonlyArray<Step>,
  link: string,
): Pipeline => {
  const trigger = triggerOf(repo, run);

  const workflow = (
    id: string,
    status: Workflow["status"],
    startedAt: number | null | undefined,
    finishedAt: number | null | undefined,
  ): Workflow => ({
    id,
    status,
    ...(typeof startedAt === "number" ? { startedAt: new Date(startedAt).toISOString() } : {}),
    ...(typeof finishedAt === "number" ? { finishedAt: new Date(finishedAt).toISOString() } : {}),
    // The web app ends the first line with a period and shows the rest as it is.
    ...(status === "failed" ? { error: `Calder's log says why\n${link}` } : {}),
    definition: {
      id,
      source: { $type: "org.tangled.ci.defs#externalSource", name: "Calder", link },
      triggers: [trigger.$type],
    },
  });

  const whole = workflow("calder", runStatus[run.status], run.started_at, run.finished_at);

  // By id, since a page is of one workflow by its id, and a step may be named like another once shortened.
  const byId = new Map(
    steps
      .map((s) =>
        workflow(s.name.slice(0, longestId), stepStatus[s.status], s.started_at, s.finished_at),
      )
      .toSorted((a, b) => urgency.indexOf(b.status) - urgency.indexOf(a.status))
      .map((w) => [w.id, w] as const),
  );

  byId.delete(whole.id);

  return {
    id: run.id,
    repo,
    trigger,
    commit: run.sha,
    createdAt: new Date(run.created_at).toISOString(),
    workflows: [
      whole,
      ...[...byId.values()]
        .toSorted((a, b) => urgency.indexOf(a.status) - urgency.indexOf(b.status))
        .slice(0, mostWorkflows - 1),
    ],
  };
};

const json = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, {
    status,
    // The web app's pages ask from the browser, without credentials.
    headers: { "access-control-allow-origin": "*" },
  });

const refuse = (status: number, error: string, message: string) => json({ error, message }, status);

const invalid = (message: string) => refuse(400, "InvalidRequest", message);

const paramsOf = (request: HttpServerRequest.HttpServerRequest) =>
  new URLSearchParams(request.url.slice(request.url.indexOf("?") + 1));

/**
 * What Tangled asks of a repository's spindle, for anyone on the internet to call: Calder's DID document, the
 * word that something was pushed, and the runs as the journal has them, without credentials and read only.
 */
export const routes = Layer.unwrap(
  Effect.gen(function* () {
    const { tangled, publicUrl } = yield* Config;

    if (tangled === null) return Layer.empty;
    const projects = yield* Projects;
    const watch = yield* Watch.Watch;
    const sql = yield* SqlClient.SqlClient;
    const calder = publicUrl.replace(/\/$/, "");
    const turn = yield* Semaphore.make(1);
    let waiting = 0;

    /**
     * Answers from the journal, one request at a time, so that however many come, a statement of the controller
     * waits for one of theirs at most. More than `mostWaiting` are turned away.
     */
    const inTurn = (answer: Effect.Effect<HttpServerResponse.HttpServerResponse, unknown>) =>
      Effect.suspend(() => {
        if (waiting >= mostWaiting)
          return Effect.succeed(refuse(503, "Busy", "too many requests, try again in a moment"));
        waiting++;

        return turn
          .withPermits(1)(answer)
          .pipe(
            Effect.ensuring(Effect.sync(() => waiting--)),
            Effect.catchCause((cause) =>
              Effect.logWarning("answering Tangled failed", cause).pipe(
                Effect.as(refuse(500, "InternalServerError", "Calder couldn't answer")),
              ),
            ),
          );
      });

    /**
     * A repository's project, when anyone may see its runs. One that is private, unknown or not Calder's gets
     * the same answer, from memory alone, so neither the answer nor its time tells them apart.
     */
    const publicProject = (repo: string | null) =>
      repo !== null && watch.isPublic(repo)
        ? projects.all().find((p) => p.repo === repo)
        : undefined;

    const notFound = refuse(404, "RepoNotFound", "Calder has no runs of this repository");

    /** A project's push and pull request runs since it has this repository: earlier ones are of another's code. */
    const shown = (project: string, repo: Repo, tags: ReadonlyArray<string>) =>
      sql`from runs where project = ${project} and json_extract(event, '$._tag') in ${sql.in(tags)}
        and created_at >= (select since from project_repos where project = ${project} and repo = ${repo}
          order by id desc limit 1)`;

    const columns = sql`select id, sha, event, status, created_at, started_at, finished_at`;

    const pipeline = (repo: Repo, run: Run, steps: ReadonlyArray<Step>) =>
      pipelineOf(repo, run, steps, `${calder}/#/run/${run.id}`);

    const query = (params: URLSearchParams) => {
      const project = publicProject(params.get("repo"));

      if (project === undefined) return Effect.succeed(notFound);
      const commits = [...new Set(params.getAll("commits"))];
      const asked = params.getAll("triggers");
      const limit = Number(params.get("limit") ?? "50");

      if (commits.length > most || !commits.every((c) => /^[0-9a-f]{40,64}$/.test(c)))
        return Effect.succeed(invalid(`commits are up to ${most} commit ids`));

      if (!Number.isInteger(limit) || limit < 1 || limit > most)
        return Effect.succeed(invalid(`limit is between 1 and ${most}`));

      const tags = Object.entries(triggers).flatMap(([nsid, tag]) =>
        asked.length === 0 || asked.includes(nsid) ? [tag] : [],
      );

      if (tags.length === 0) return Effect.succeed(json({ pipelines: [], total: 0 }));

      return inTurn(
        Effect.gen(function* () {
          const from = shown(project.name, project.repo, tags);

          // The web app shows a commit's first pipeline and asks for as many as commits, so each commit's
          // newest comes before any commit's second.
          const runs = yield* commits.length === 0
            ? sql<Run>`${columns} ${from} order by created_at desc limit ${most}`
            : sql<Run>`${columns} ${from} and sha in ${sql.in(commits)}
                order by row_number() over (partition by sha order by created_at desc), created_at desc limit ${most}`;

          const page = runs.slice(0, limit);
          const ids = page.slice(0, detailed).map((r) => r.id);

          // Without their times, which lie behind each step's plan on disk (query-plans.test.ts).
          const steps =
            ids.length === 0
              ? []
              : yield* sql<Step & Pick<StepRow, "run_id">>`select run_id, name, status from steps
                  where run_id in ${sql.in(ids)} and kind != 'output' limit ${mostSteps}`;

          const byRun = Map.groupBy(steps, (s) => s.run_id);

          return json({
            // At most `most`, as far as a query can see.
            total: runs.length,
            pipelines: page.map((run) => pipeline(project.repo, run, byRun.get(run.id) ?? [])),
          });
        }),
      );
    };

    const get = (params: URLSearchParams) => {
      const project = publicProject(params.get("repo"));

      if (project === undefined) return Effect.succeed(notFound);
      const id = params.get("pipeline") ?? "";

      return inTurn(
        Effect.gen(function* () {
          const from = shown(project.name, project.repo, Object.values(triggers));
          const [run] = yield* sql<Run>`${columns} ${from} and id = ${id}`;

          if (run === undefined)
            return refuse(404, "PipelineNotFound", "Calder has no such run of this repository");

          const steps = yield* sql<Step>`select name, status, started_at, finished_at from steps
            where run_id = ${run.id} and kind != 'output' limit ${mostSteps}`;

          return json(pipeline(project.repo, run, steps));
        }),
      );
    };

    return Layer.mergeAll(
      HttpRouter.add(
        "GET",
        "/.well-known/did.json",
        json({
          "@context": ["https://www.w3.org/ns/did/v1"],
          id: tangled.spindle,
          service: [
            {
              id: "#tangled_spindle",
              type: "TangledSpindle",
              serviceEndpoint: `https://${decodeURIComponent(tangled.spindle.slice("did:web:".length))}`,
            },
          ],
        }),
      ),
      // Not even read: whoever calls and whatever they say, Calder only asks the knot what changed. So the knot's
      // signature needs no check, and the answer, which `git push` prints, is the same for everyone.
      HttpRouter.add(
        "POST",
        "/xrpc/org.tangled.event.notifyEvent",
        Effect.as(watch.ring, json({ ci: { message: `Calder: ${calder}` } })),
      ),
      HttpRouter.add("GET", "/xrpc/org.tangled.ci.queryPipelines", (request) =>
        query(paramsOf(request)),
      ),
      HttpRouter.add("GET", "/xrpc/org.tangled.ci.getPipeline", (request) =>
        get(paramsOf(request)),
      ),
    );
  }),
);

/** Follows the knot and serves it `routes`, if there is one, on a listener that serves nothing else. */
export const layer = Layer.unwrap(
  Effect.map(Config, ({ tangled }) =>
    tangled === null
      ? Layer.empty
      : serve(
          routes,
          BunHttpServer.layer({
            port: tangled.listen.port,
            hostname: tangled.listen.host,
            // The knot's events are at most 8 KiB.
            maxRequestBodySize: 64 * 1024,
          }),
        ).pipe(Layer.provide(Watch.layer)),
  ),
);
