import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { Config } from "./Config.ts";
import * as Trust from "./Trust.ts";

export type StatusState = "pending" | "success" | "error" | "failure" | "warning";

const Protection = Schema.Struct({
  rule_name: Schema.optional(Schema.String),
  branch_name: Schema.optional(Schema.String),
  enable_status_check: Schema.optional(Schema.Boolean),
  status_check_contexts: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
});

const Branch = Schema.Struct({ commit: Schema.Struct({ id: Schema.String }) });
const Comment = Schema.Struct({ id: Schema.Number });
const Pull = Schema.Struct({ title: Schema.String });

const OpenPull = Schema.Struct({
  number: Schema.Number,
  head: Schema.Struct({
    ref: Schema.String,
    label: Schema.optional(Schema.String),
    sha: Schema.String,
    repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String })),
  }),
  base: Schema.Struct({
    ref: Schema.String,
    repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String })),
  }),
});

const ClosedPull = Schema.Struct({
  number: Schema.Number,
  closed_at: Schema.NullOr(Schema.String),
  head: Schema.Struct({ ref: Schema.String }),
  base: Schema.Struct({ ref: Schema.String }),
});

const PullState = Schema.Struct({
  state: Schema.String,
  merged: Schema.Boolean,
  head: Schema.Struct({
    ref: Schema.String,
    sha: Schema.String,
    repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String })),
  }),
  base: Schema.Struct({
    ref: Schema.String,
    repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String })),
  }),
});

const MergedPull = Schema.Struct({
  number: Schema.Number,
  merged: Schema.Boolean,
  merge_commit_sha: Schema.NullOr(Schema.String),
});

const ErrorBody = Schema.Struct({ message: Schema.optional(Schema.String) });

const Repo = Schema.Struct({
  full_name: Schema.String,
  default_branch: Schema.String,
  archived: Schema.Boolean,
  empty: Schema.Boolean,
});

/**
 * Redeploying the host in front of Gitea restarts its proxy for a minute or so. Requests that can repeat
 * retry through that and through Gitea's own 5xx answers.
 */
const transient = {
  while: (e: HttpClientError.HttpClientError) =>
    e.reason._tag !== "StatusCodeError" || e.reason.response.status >= 500,
  schedule: Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("30 seconds")]).pipe(
    Schedule.upTo({ duration: "5 minutes" }),
  ),
};

/** A pull request's closing: Gitea closed or merged it at `closedAt` (Gitea's `closed_at`, in milliseconds). */
export interface Closing {
  readonly number: number;
  readonly base: string;
  readonly head: string;
  readonly closedAt: number;
}

const matches = (pattern: string, branch: string) =>
  pattern === branch ||
  new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`).test(branch);

/** The parts of Gitea's API Calder uses, as the `calder` bot user. */
export class Gitea extends Context.Service<
  Gitea,
  {
    /** Tries once: fails when Gitea doesn't answer, logs one it refuses (Statuses.ts tries again). */
    readonly status: (
      repo: string,
      sha: string,
      status: {
        readonly context: string;
        readonly state: StatusState;
        readonly description: string;
        readonly targetUrl: string;
      },
    ) => Effect.Effect<void, HttpClientError.HttpClientError>;
    readonly requiredChecks: (repo: string, branch: string) => Effect.Effect<ReadonlyArray<string>>;
    readonly head: (repo: string, branch: string) => Effect.Effect<string>;
    readonly pullTitle: (repo: string, number: number) => Effect.Effect<string | null>;
    /** Posts a comment, or edits `existing`, or posts a new one when `existing` is gone. Returns its id. */
    readonly comment: (
      repo: string,
      number: number,
      body: string,
      existing: number | null,
    ) => Effect.Effect<number>;
    readonly dispatch: (
      repo: string,
      workflow: string,
      ref: string,
      inputs: Record<string, string>,
    ) => Effect.Effect<void>;
    /** The owner's repositories the bot can see, without archived or empty ones. */
    readonly repos: (
      owner: string,
    ) => Effect.Effect<ReadonlyArray<{ readonly repo: string; readonly defaultBranch: string }>>;
    readonly hasFile: (repo: string, ref: string, path: string) => Effect.Effect<boolean>;
    /** The repository's `owner/name` at Gitea, which differs from `repo` once it was renamed or transferred. */
    readonly fullName: (repo: string) => Effect.Effect<string>;
    readonly pull: (
      repo: string,
      number: number,
    ) => Effect.Effect<{
      readonly open: boolean;
      readonly merged: boolean;
      readonly sha: string;
      /** The head branch. */
      readonly head: string;
      readonly base: string;
      readonly fork: boolean;
    }>;
    /** The pull request that `sha` merged, if a merge of one made it. */
    readonly mergedPull: (
      repo: string,
      sha: string,
    ) => Effect.Effect<number | null, HttpClientError.HttpClientError | Schema.SchemaError>;
    /** Merges the base branch into the pull request's branch; fails with Gitea's message, such as a conflict. */
    readonly updatePull: (repo: string, number: number) => Effect.Effect<void, string>;
    /**
     * Merges the pull request with a merge commit if its head is still `sha`; fails with Gitea's message,
     * such as a missing required check or a head that moved.
     */
    readonly mergePull: (repo: string, number: number, sha: string) => Effect.Effect<void, string>;
    readonly openPulls: (repo: string) => Effect.Effect<
      ReadonlyArray<{
        readonly number: number;
        readonly base: string;
        /** The head branch, or `refs/pull/<n>/head` when no branch holds it (Trust.ts `head`). */
        readonly head: string;
        readonly sha: string;
        /** The head lives in another repository. */
        readonly fork: boolean;
      }>
    >;
    /** The pull requests closed or merged at or after `since`, the latest closing first. */
    readonly closedPulls: (repo: string, since: number) => Effect.Effect<ReadonlyArray<Closing>>;
  }
>()("calder/controller/Gitea") {}

export const layer = Layer.effect(Gitea)(
  Effect.gen(function* () {
    const config = yield* Config;
    const base = `${config.gitea.url.replace(/\/$/, "")}/api/v1`;

    const raw = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequest(
        HttpClientRequest.setHeader("Authorization", `token ${config.giteaToken}`),
      ),
    );

    const client = raw.pipe(HttpClient.filterStatusOk);

    const get = <A>(path: string, schema: Schema.Decoder<A>) =>
      client
        .get(`${base}${path}`)
        .pipe(Effect.retry(transient), Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)));

    // fetch follows a 301 to a POST as a GET, and sends a PATCH again as it was. Gitea answers a renamed
    // repository's requests with one, so a POST there never happened, and the GET's answer read as its result:
    // hummel's comments on its renamed repository failed as "Expected object" 5,400 times a day, and its
    // commit statuses vanished. A POST doesn't follow redirects, and fails saying where Gitea moved it.
    const post = (path: string, body: unknown) =>
      raw
        .execute(
          HttpClientRequest.post(`${base}${path}`).pipe(HttpClientRequest.bodyJsonUnsafe(body)),
        )
        .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));

    const movedTo = (response: HttpClientResponse.HttpClientResponse) =>
      response.status >= 300 && response.status < 400
        ? `Gitea moved it to ${response.headers.location ?? "elsewhere"}`
        : undefined;

    const send = (method: "post" | "patch", path: string, body: unknown) =>
      method === "patch"
        ? client.execute(
            HttpClientRequest.patch(`${base}${path}`).pipe(HttpClientRequest.bodyJsonUnsafe(body)),
          )
        : post(path, body).pipe(
            Effect.flatMap((response) => {
              const moved = movedTo(response);

              return moved === undefined
                ? HttpClientResponse.filterStatusOk(response)
                : Effect.fail(
                    new HttpClientError.HttpClientError({
                      reason: new HttpClientError.StatusCodeError({
                        request: response.request,
                        response,
                        description: moved,
                      }),
                    }),
                  );
            }),
          );

    /** A request whose refusal matters: fails with Gitea's message instead of dying. */
    const attempt = (path: string, body: unknown) =>
      post(path, body).pipe(
        Effect.orDie,
        Effect.flatMap((response) =>
          response.status >= 200 && response.status < 300
            ? Effect.void
            : HttpClientResponse.schemaBodyJson(ErrorBody)(response).pipe(
                Effect.orElseSucceed(() => ({ message: undefined })),
                Effect.flatMap((body) =>
                  Effect.fail(
                    movedTo(response) ?? body.message ?? `Gitea answered ${response.status}`,
                  ),
                ),
              ),
        ),
      );

    /** Repositories Gitea said moved when sent a status, which each say so once. */
    const moved = new Set<string>();

    return {
      status: (repo, sha, s) =>
        send("post", `/repos/${repo}/statuses/${sha}`, {
          context: s.context,
          state: s.state,
          description: s.description.slice(0, 140),
          target_url: s.targetUrl,
        }).pipe(
          Effect.asVoid,
          // One Gitea refuses stays refused; one it couldn't take is tried again (Statuses.ts).
          Effect.catchIf(
            (e) => !transient.while(e),
            (e) => {
              const away = e.reason._tag === "StatusCodeError" && e.reason.response.status < 400;

              if (away && moved.has(repo)) return Effect.void;

              if (away) moved.add(repo);

              return Effect.logWarning(`Gitea refused a status for ${repo}@${sha}`, e);
            },
          ),
        ),
      requiredChecks: (repo, branch) =>
        get(`/repos/${repo}/branch_protections`, Schema.Array(Protection)).pipe(
          Effect.map((rules) =>
            rules
              .filter(
                (r) =>
                  r.enable_status_check === true &&
                  matches(r.rule_name ?? r.branch_name ?? "", branch),
              )
              .flatMap((r) => r.status_check_contexts ?? []),
          ),
          Effect.orDie,
        ),
      head: (repo, branch) =>
        get(`/repos/${repo}/branches/${encodeURIComponent(branch)}`, Branch).pipe(
          Effect.map((b) => b.commit.id),
          Effect.orDie,
        ),
      pullTitle: (repo, number) =>
        get(`/repos/${repo}/pulls/${number}`, Pull).pipe(
          Effect.map((p) => p.title),
          Effect.orElseSucceed(() => null),
        ),
      comment: (repo, number, body, existing) => {
        const id = (request: ReturnType<typeof send>) =>
          request.pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(Comment)),
            Effect.map((c) => c.id),
          );

        const post = id(send("post", `/repos/${repo}/issues/${number}/comments`, { body }));

        // A comment someone deleted can't be edited; a new one takes its place. Other refusals stay errors.
        const gone = (error: unknown) =>
          HttpClientError.isHttpClientError(error) &&
          error.reason._tag === "StatusCodeError" &&
          error.reason.response.status === 404;

        return (
          existing === null
            ? post
            : id(send("patch", `/repos/${repo}/issues/comments/${existing}`, { body })).pipe(
                Effect.catchIf(gone, () => post),
              )
        ).pipe(Effect.orDie);
      },
      dispatch: (repo, workflow, ref, inputs) =>
        send(
          "post",
          `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
          { ref, inputs },
        ).pipe(Effect.asVoid, Effect.orDie),
      repos: (owner) =>
        Effect.gen(function* () {
          const found: Array<typeof Repo.Type> = [];

          for (let page = 1; ; page++) {
            const batch = yield* get(
              `/users/${owner}/repos?limit=50&page=${page}`,
              Schema.Array(Repo),
            );

            found.push(...batch);

            if (batch.length < 50) break;
          }

          return found
            .filter((r) => !r.archived && !r.empty)
            .map((r) => ({ repo: r.full_name, defaultBranch: r.default_branch }));
        }).pipe(Effect.orDie),
      openPulls: (repo) =>
        get(`/repos/${repo}/pulls?state=open&limit=50`, Schema.Array(OpenPull)).pipe(
          Effect.map((pulls) =>
            pulls.map((p) => ({
              number: p.number,
              base: p.base.ref,
              head: Trust.head(p.number, p.head),
              sha: p.head.sha,
              fork: p.head.repo?.full_name !== p.base.repo?.full_name,
            })),
          ),
          Effect.orDie,
        ),
      closedPulls: (repo, since) =>
        Effect.gen(function* () {
          const found: Array<Closing> = [];

          for (let page = 1; ; page++) {
            const batch = yield* get(
              `/repos/${repo}/pulls?state=closed&sort=recentclose&limit=50&page=${page}`,
              Schema.Array(ClosedPull),
            );

            const closings = batch.flatMap((p) =>
              p.closed_at === null
                ? []
                : [
                    {
                      number: p.number,
                      base: p.base.ref,
                      head: p.head.ref,
                      closedAt: Date.parse(p.closed_at),
                    },
                  ],
            );

            found.push(...closings.filter((c) => c.closedAt >= since));

            if (batch.length < 50 || closings.some((c) => c.closedAt < since)) return found;
          }
        }).pipe(Effect.orDie),
      pull: (repo, number) =>
        get(`/repos/${repo}/pulls/${number}`, PullState).pipe(
          Effect.map((p) => ({
            open: p.state === "open",
            merged: p.merged,
            sha: p.head.sha,
            head: p.head.ref,
            base: p.base.ref,
            fork: p.head.repo?.full_name !== p.base.repo?.full_name,
          })),
          Effect.orDie,
        ),
      mergedPull: (repo, sha) =>
        get(`/repos/${repo}/commits/${sha}/pull`, MergedPull).pipe(
          Effect.map((p): number | null =>
            p.merged && p.merge_commit_sha === sha ? p.number : null,
          ),
          // Gitea answers 404 for a commit no pull request merged, such as a direct push.
          Effect.catchIf(
            (e) =>
              HttpClientError.isHttpClientError(e) &&
              e.reason._tag === "StatusCodeError" &&
              e.reason.response.status === 404,
            () => Effect.succeed(null),
          ),
        ),
      updatePull: (repo, number) =>
        attempt(`/repos/${repo}/pulls/${number}/update?style=merge`, {}),
      mergePull: (repo, number, sha) =>
        attempt(`/repos/${repo}/pulls/${number}/merge`, { Do: "merge", head_commit_id: sha }),
      hasFile: (repo, ref, path) =>
        client.get(`${base}/repos/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      // Gitea redirects a repository's old name to its new one, which this follows.
      fullName: (repo) =>
        get(`/repos/${repo}`, Schema.Struct({ full_name: Schema.String })).pipe(
          Effect.map((r) => r.full_name),
          Effect.orDie,
        ),
    };
  }),
);
