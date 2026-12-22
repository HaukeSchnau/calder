import type { Domain } from "@calder-ci/api";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";
import { Config } from "#/controller/Config.ts";
import { isRepo, isTangled, type TangledRepo } from "#/controller/Forge.ts";
import { Projects } from "#/controller/Projects.ts";
import * as Rows from "#/controller/Rows.ts";
import { Knot } from "./Knot.ts";
import { Watch } from "./Watch.ts";

/** `org.tangled.ci.defs#workflowRun` */
interface Workflow {
  readonly id: string;
  readonly status: "pending" | "running" | "failed" | "cancelled" | "success";
  readonly startedAt?: string;
  readonly finishedAt?: string;
  /** Only where Calder's own log is: the routes are public, and a failure's text may quote a private host. */
  readonly error?: string;
}

/** `org.tangled.ci.defs#pipeline`, which the web app shows a run as. */
export interface Pipeline {
  readonly id: string;
  readonly repo: TangledRepo;
  readonly commit: string;
  readonly createdAt: string;
  readonly trigger: { readonly $type: string; readonly [field: string]: unknown };
  readonly workflows: ReadonlyArray<Workflow>;
}

/** The most workflows a pipeline may hold. */
const most = 50;

const iso = (at: number | null) => (at === null ? undefined : new Date(at).toISOString());

/** Tangled's `blocked` asks someone to approve, so a step a failure blocked is cancelled there. */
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

const triggerOf = (repo: TangledRepo, run: Domain.Run): Pipeline["trigger"] => {
  const { event } = run;

  switch (event._tag) {
    case "PullRequest":
    case "PullRequestClosed":
      return {
        $type: "org.tangled.event.pullRequest",
        pull: `at://${repo}/org.tangled.track.ticket/${event.number}`,
        targetBranch: event.base,
        sourceBranch: event.head,
        sourceSha: run.commit.sha,
      };
    case "Push":
      return { $type: "org.tangled.event.push", repo, ref: `refs/heads/${event.branch}` };
    case "Check":
      return { $type: "org.tangled.ci.trigger.manual", ref: `refs/${event.ref}` };
    case "Manual":
    case "Schedule":
      return { $type: "org.tangled.ci.trigger.manual" };
  }
};

/**
 * A run as Tangled shows it: first the run itself as `calder`, whose status is the merge gate's, then its steps,
 * those that failed or still run first, since only 49 have room.
 */
export const pipelineOf = (
  repo: TangledRepo,
  run: Domain.Run,
  steps: ReadonlyArray<Domain.StepRun>,
  link: string,
): Pipeline => {
  const rank = (s: Domain.StepRun) =>
    ["failed", "running", "pending", "cancelled", "success"].indexOf(stepStatus[s.status]);

  const times = (from: number | null, to: number | null) => {
    const [startedAt, finishedAt] = [iso(from), iso(to)];

    return {
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(finishedAt === undefined ? {} : { finishedAt }),
    };
  };

  const whole: Workflow = {
    id: "calder",
    status: runStatus[run.status],
    ...times(run.startedAt, run.finishedAt),
    ...(runStatus[run.status] === "failed" ? { error: link } : {}),
  };

  return {
    id: run.id,
    repo,
    commit: run.commit.sha,
    createdAt: new Date(run.createdAt).toISOString(),
    trigger: triggerOf(repo, run),
    workflows: [
      whole,
      ...steps
        .toSorted((a, b) => rank(a) - rank(b))
        .slice(0, most - 1)
        .map((s): Workflow => ({
          id: s.name,
          status: stepStatus[s.status],
          ...times(s.startedAt, s.finishedAt),
          ...(stepStatus[s.status] === "failed" ? { error: link } : {}),
        })),
    ],
  };
};

const cors = { "access-control-allow-origin": "*" };

const notFound = HttpServerResponse.jsonUnsafe(
  { error: "NotFound", message: "no such repository" },
  { status: 404, headers: cors },
);

/**
 * What Tangled asks of a repository's spindle, on a public listener that serves nothing else: Calder's DID
 * document, the knot's word of a push, and the runs as the journal has them. A private repository's runs answer
 * like a missing one's until the token the knot mints for its members is checked.
 */
export const routes = Layer.unwrap(
  Effect.gen(function* () {
    const { tangled, publicUrl } = yield* Config;

    if (tangled === null) return Layer.empty;
    const projects = yield* Projects;
    const knot = yield* Knot;
    const watch = yield* Watch;
    const sql = yield* SqlClient.SqlClient;
    const host = tangled.spindle.slice("did:web:".length);

    const projectOf = (repo: string | null) =>
      Effect.gen(function* () {
        if (repo === null || !isRepo(repo) || !isTangled(repo)) return undefined;
        const project = projects.all().find((p) => p.repo === repo);

        return project !== undefined && (yield* knot.manifest(repo))?.visibility === "public"
          ? { project, repo }
          : undefined;
      });

    const load = (repo: TangledRepo, rows: ReadonlyArray<Rows.RunRow>) =>
      Effect.gen(function* () {
        const runs = yield* Rows.runsWithCounts(rows);

        return yield* Effect.forEach(runs, (run) =>
          Effect.map(Rows.loadSteps(run.id), (steps) =>
            pipelineOf(
              repo,
              run,
              steps.map((s) => Rows.step(s)),
              `${publicUrl.replace(/\/$/, "")}/#/run/${run.id}`,
            ),
          ),
        );
      });

    const json = (body: unknown) => HttpServerResponse.jsonUnsafe(body, { headers: cors });

    return Layer.mergeAll(
      HttpRouter.add(
        "GET",
        "/.well-known/did.json",
        json({
          "@context": ["https://www.w3.org/ns/did/v1"],
          id: tangled.spindle,
          service: [
            { id: "#tangled_spindle", type: "TangledSpindle", serviceEndpoint: `https://${host}` },
          ],
        }),
      ),
      // Unsigned on purpose (Watch): it only says where to look, and it answers alike for any repository.
      HttpRouter.add("POST", "/xrpc/org.tangled.event.notifyEvent", (request) =>
        Effect.gen(function* () {
          const body = (yield* request.json) as {
            readonly repo?: string;
            readonly event?: { readonly ref?: string };
          } | null;

          const repo = body?.repo ?? "";
          const ref = body?.event?.ref;

          if (isRepo(repo) && isTangled(repo))
            yield* watch.nudge(
              repo,
              ref?.startsWith("refs/heads/") === true ? ref.slice("refs/heads/".length) : undefined,
            );

          return json({ ci: { message: `Calder: ${publicUrl}` } });
        }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 400 }))),
      ),
      HttpRouter.add("GET", "/xrpc/org.tangled.ci.queryPipelines", (request) =>
        Effect.gen(function* () {
          const query = new URL(request.url, "http://calder").searchParams;
          const at = yield* projectOf(query.get("repo"));

          if (at === undefined) return notFound;
          const commits = query.getAll("commits").slice(0, 250);
          const limit = Math.min(Math.max(Number(query.get("limit") ?? 50) || 50, 1), 250);

          // The web app shows a commit's newest pipeline alone, so a nightly or a closed pull request's cleanup on
          // the same commit would hide its push's.
          const rows = yield* sql<Rows.RunRow>`select * from runs where project = ${at.project.name}
            ${commits.length === 0 ? sql`` : sql`and ${sql.in("sha", commits)} and json_extract(event, '$._tag') in ('Push', 'PullRequest')`}
            order by created_at desc limit ${limit}`;

          const pipelines = yield* load(at.repo, rows);

          return json({ pipelines, total: pipelines.length });
        }),
      ),
      HttpRouter.add("GET", "/xrpc/org.tangled.ci.getPipeline", (request) =>
        Effect.gen(function* () {
          const query = new URL(request.url, "http://calder").searchParams;
          const at = yield* projectOf(query.get("repo"));

          if (at === undefined) return notFound;

          const rows =
            yield* sql<Rows.RunRow>`select * from runs where project = ${at.project.name} and id = ${query.get("pipeline")}`;

          const [pipeline] = yield* load(at.repo, rows);

          return pipeline === undefined ? notFound : json(pipeline);
        }),
      ),
    );
  }),
);
