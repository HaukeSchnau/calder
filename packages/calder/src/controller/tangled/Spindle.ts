import { encode } from "@atproto/lex-cbor";
import { BunHttpServer } from "@effect/platform-bun";
import type { Domain } from "@calder-ci/api";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as HttpRouter from "effect/http/HttpRouter";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";
import * as SqlClient from "effect/sql/SqlClient";
import { Config } from "#/controller/Config.ts";
import type { Repo } from "#/controller/Forge.ts";
import { serve } from "#/controller/Http.ts";
import { type Project, Projects } from "#/controller/Projects.ts";
import type { RunRow, StepRow } from "#/controller/Rows.ts";
import * as Knot from "./Knot.ts";
import * as Token from "./Token.ts";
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
    link: string,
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

  const whole = workflow("calder", link, runStatus[run.status], run.started_at, run.finished_at);

  // By id, since a page is of one workflow by its id, and a step may be named like another once shortened.
  const byId = new Map(
    steps
      .map((s) =>
        workflow(
          s.name.slice(0, longestId),
          `${link}?step=${encodeURIComponent(s.name)}`,
          stepStatus[s.status],
          s.started_at,
          s.finished_at,
        ),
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

/** Text that is a link to itself in the web app's log, as in a terminal. */
const linked = (url: string) => `\x1b]8;;${url}\x1b\\${url}\x1b]8;;\x1b\\`;

/**
 * What Tangled shows as a workflow's log: a step whose only line links to Calder's. The web app makes nothing of
 * a workflow's `source`, which has the link as well. Each message is one of the lexicon's, by its name there.
 */
const logOf = (
  { id, status, startedAt, finishedAt, definition }: Workflow,
  { createdAt }: Pipeline,
) => {
  const time = startedAt ?? createdAt;
  const step = { workflow: id, step: 0 };
  const content = "Calder's log";

  return [
    ["#control", { ...step, time, content, status: "start" }],
    ["#data", { ...step, time, content: `${linked(definition.source.link)}\n`, stream: "stdout" }],
    ...(finishedAt === undefined
      ? []
      : [
          [
            "#control",
            {
              ...step,
              time: finishedAt,
              content,
              status: "end",
              ...(status === "success" || status === "failed" ? { outcome: status } : {}),
            },
          ] as const,
        ]),
  ] as const;
};

/** An event of a subscription: its header and then its message, each in CBOR. */
const frame = ([t, message]: ReturnType<typeof logOf>[number]) =>
  Buffer.concat([encode({ op: 1, t }), encode(message)]);

/** The web app's pages ask from the browser, and what one caller may see is no answer for another. */
const headers = { "access-control-allow-origin": "*", "cache-control": "no-store" };

const json = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers });

const refuse = (status: number, error: string, message: string) => json({ error, message }, status);

const invalid = (message: string) => refuse(400, "InvalidRequest", message);

const paramsOf = (request: HttpServerRequest.HttpServerRequest) =>
  new URLSearchParams(request.url.slice(request.url.indexOf("?") + 1));

const notFound = refuse(404, "RepoNotFound", "Calder has no runs of this repository");

/** The token a caller sent. Browsers can't send a WebSocket's in a header of its own. */
const tokenOf = ({ headers }: HttpServerRequest.HttpServerRequest) =>
  /^Bearer (.+)$/.exec(headers["authorization"] ?? "")?.[1] ??
  /^tangled\.token, *([^, ]+)$/.exec(headers["sec-websocket-protocol"] ?? "")?.[1];

/** Whose runs a caller sees. */
interface View {
  readonly project: Project;
  /** The caller is a member of the repository, and sees the runs from while it was private too. */
  readonly member: boolean;
}

/**
 * What Tangled asks of a repository's spindle, for anyone on the internet to call: Calder's DID document, the
 * word that something changed, and the runs as the journal has them, read only. A private repository's go to its
 * members alone, and everyone else gets the answer an unknown repository gets.
 */
export const routes = Layer.unwrap(
  Effect.gen(function* () {
    const { tangled, publicUrl } = yield* Config;

    if (tangled === null) return Layer.empty;
    const projects = yield* Projects;
    const watch = yield* Watch.Watch;
    const knot = yield* Knot.Knot;
    const sql = yield* SqlClient.SqlClient;
    const tokens = yield* Token.make(tangled.spindle);
    const calder = publicUrl.replace(/\/$/, "");
    const turn = yield* Semaphore.make(1);
    let waiting = 0;

    /**
     * Runs what costs the controller time, one request at a time, so that however many come, a statement of the
     * controller waits for one of theirs at most. More than `mostWaiting` are turned away.
     */
    const inTurn = <A, E>(work: Effect.Effect<A, E>) =>
      Effect.suspend((): Effect.Effect<A, E | "Busy"> => {
        if (waiting >= mostWaiting) return Effect.fail("Busy");
        waiting++;

        return turn
          .withPermits(1)(work)
          .pipe(Effect.ensuring(Effect.sync(() => waiting--)));
      });

    /**
     * What the caller sees of a repository. Undefined for one that is private, unknown or not Calder's. Which of
     * those it is changes neither the answer nor its time: a token is checked without looking the repository up,
     * and without a good one it takes the knot's next list of public repositories, whatever Calder knows.
     */
    const viewOf = (request: HttpServerRequest.HttpServerRequest, method: string, repo: string) =>
      Effect.gen(function* () {
        const find = () => projects.all().find((p) => p.repo === repo);
        const token = tokenOf(request);

        const account =
          token === undefined
            ? undefined
            : yield* Effect.flatMap(knot.key, (key) =>
                inTurn(tokens.memberOf(key, token, method, repo)),
              );

        const project = account === undefined ? undefined : find();

        // The token says who could read the repository up to a minute ago.
        if (
          account !== undefined &&
          project !== undefined &&
          (yield* knot.isMember(repo, account).pipe(
            Effect.timeout("10 seconds"),
            Effect.catchCause((cause) =>
              Effect.logWarning("asking the knot who is a member failed", cause).pipe(
                Effect.as(false),
              ),
            ),
          ))
        )
          return { project, member: true };

        if (!watch.isPublic(repo)) yield* watch.fresh;
        const open = watch.isPublic(repo) ? find() : undefined;

        return open === undefined ? undefined : { project: open, member: false };
      });

    /** Answers one of the queries for whom may see the repository it names. */
    const answer = (
      method: string,
      respond: (
        view: View,
        params: URLSearchParams,
        request: HttpServerRequest.HttpServerRequest,
      ) => Effect.Effect<HttpServerResponse.HttpServerResponse, unknown>,
    ) =>
      HttpRouter.add("GET", `/xrpc/${method}`, (request) =>
        Effect.gen(function* () {
          const params = paramsOf(request);
          const view = yield* viewOf(request, method, params.get("repo") ?? "");

          return view === undefined ? notFound : yield* respond(view, params, request);
        }).pipe(
          Effect.catchIf(
            (e) => e === "Busy",
            () => Effect.succeed(refuse(503, "Busy", "too many requests, try again in a moment")),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("answering Tangled failed", cause).pipe(
              Effect.as(refuse(500, "InternalServerError", "Calder couldn't answer")),
            ),
          ),
        ),
      );

    /**
     * The project's push and pull request runs since it has this repository: earlier ones are of another's code.
     * Who isn't a member gets those since the repository is public.
     */
    const shown = ({ project: { name, repo }, member }: View, tags: ReadonlyArray<string>) =>
      sql`from runs where project = ${name} and json_extract(event, '$._tag') in ${sql.in(tags)}
        and created_at >= (select ${member ? sql`since` : sql`max(since, coalesce(private_until, 0))`}
          from project_repos where project = ${name} and repo = ${repo} order by id desc limit 1)`;

    const columns = sql`select id, sha, event, status, created_at, started_at, finished_at`;

    const pipeline = (repo: Repo, run: Run, steps: ReadonlyArray<Step>) =>
      pipelineOf(repo, run, steps, `${calder}/#/run/${run.id}`);

    const query = (view: View, params: URLSearchParams) => {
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
          const from = shown(view, tags);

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
            pipelines: page.map((run) => pipeline(view.project.repo, run, byRun.get(run.id) ?? [])),
          });
        }),
      );
    };

    /** The run a caller names, if it is one they see. */
    const named = (view: View, params: URLSearchParams) =>
      inTurn(
        Effect.gen(function* () {
          const from = shown(view, Object.values(triggers));

          const [run] =
            yield* sql<Run>`${columns} ${from} and id = ${params.get("pipeline") ?? ""}`;

          if (run === undefined) return undefined;

          const steps = yield* sql<Step>`select name, status, started_at, finished_at from steps
            where run_id = ${run.id} and kind != 'output' limit ${mostSteps}`;

          return pipeline(view.project.repo, run, steps);
        }),
      );

    const noRun = refuse(404, "PipelineNotFound", "Calder has no such run of this repository");

    const get = (view: View, params: URLSearchParams) =>
      Effect.map(named(view, params), (run) => (run === undefined ? noRun : json(run)));

    /** Sends the logs' only lines and closes the socket, also while the run goes on: there is no more to come. */
    const logs = (
      view: View,
      params: URLSearchParams,
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      Effect.gen(function* () {
        const run = yield* named(view, params);

        if (run === undefined) return noRun;
        const asked = new Set(params.getAll("workflows"));
        const workflows = run.workflows.filter(({ id }) => asked.size === 0 || asked.has(id));

        if (workflows.length < asked.size)
          return refuse(404, "WorkflowNotFound", "Calder's run has no such step");

        if (request.headers["upgrade"]?.toLowerCase() !== "websocket")
          return invalid("logs come over a WebSocket");

        const { write } = yield* Effect.flatMap(request.upgrade, (socket) => socket.writer);

        for (const message of workflows.flatMap((w) => logOf(w, run))) yield* write(frame(message));
        yield* write(new Socket.CloseEvent(1000));

        return HttpServerResponse.empty();
      }).pipe(Effect.scoped);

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
      // The same for what the knot and the web app tell of private repositories: one was written to, deleted, or
      // chose Calder. A deleted one's runs go with retention, as on Gitea, and nobody is its member until then.
      ...[
        "org.tangled.space.notifyWrite",
        "org.tangled.space.notifySpaceDeleted",
        "org.tangled.ci.declareRepo",
      ].map((method) =>
        HttpRouter.add(
          "POST",
          `/xrpc/${method}`,
          Effect.as(watch.ring, HttpServerResponse.empty({ status: 200, headers })),
        ),
      ),
      // Browsers ask this before they send a token.
      HttpRouter.add(
        "OPTIONS",
        "/xrpc/*",
        HttpServerResponse.empty({
          headers: {
            ...headers,
            "access-control-allow-methods": "GET, POST",
            "access-control-allow-headers": "authorization, content-type",
            "access-control-max-age": "86400",
          },
        }),
      ),
      answer("org.tangled.ci.queryPipelines", query),
      answer("org.tangled.ci.getPipeline", get),
      answer("org.tangled.ci.subscribePipelineLogs", logs),
      // Calder keeps none for Tangled, so everyone may know: the web app's settings ask for any repository.
      HttpRouter.add("GET", "/xrpc/org.tangled.secret.listSecrets", json({ secrets: [] })),
      // Browsers hide an answer without these headers from the web app, which then says "Failed to fetch".
      ...(["GET", "POST"] as const).map((method) =>
        HttpRouter.add(
          method,
          "/xrpc/*",
          refuse(501, "MethodNotImplemented", "Calder doesn't do this for Tangled"),
        ),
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
        ).pipe(Layer.provide([Watch.layer, Knot.layer])),
  ),
);
