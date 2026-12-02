import * as Effect from "effect/Effect";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { createHmac, timingSafeEqual } from "node:crypto";
import { Closes } from "./Closes.ts";
import { Config } from "./Config.ts";
import { Mirror } from "./Mirror.ts";
import { Projects } from "./Projects.ts";
import * as Trust from "./Trust.ts";
import { Runs } from "./Workflow.ts";

interface Payload {
  readonly ref?: string;
  readonly after?: string;
  readonly action?: string;
  readonly number?: number;
  readonly repository?: { readonly full_name?: string };
  readonly pull_request?: {
    readonly closed_at?: string | null;
    readonly head?: {
      readonly ref?: string;
      readonly label?: string;
      readonly sha?: string;
      readonly repo?: { readonly full_name?: string };
    };
    readonly base?: { readonly ref?: string; readonly repo?: { readonly full_name?: string } };
  };
}

const zero = /^0+$/;

const verified = (secret: string, body: string, signature: string | undefined) => {
  if (signature === undefined) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  const given = Buffer.from(signature, "hex");

  return given.length === expected.length && timingSafeEqual(given, expected);
};

/**
 * Gitea's system webhook: pushes and pull requests of every repository. Repositories that aren't
 * enrolled, and revisions without `.calder/ci.ts`, are ignored, so a repository switches by committing it.
 */
export const handle = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    const config = yield* Config;
    const mirror = yield* Mirror;
    const runs = yield* Runs;
    const projects = yield* Projects;
    const closes = yield* Closes;
    const body = yield* request.text;

    if (!verified(config.webhookSecret, body, request.headers["x-gitea-signature"])) {
      return HttpServerResponse.text("bad signature", { status: 401 });
    }

    const event = request.headers["x-gitea-event"];

    const payload = yield* Effect.try({
      try: () => JSON.parse(body) as Payload,
      catch: () => "malformed JSON",
    });

    const head = event === "push" ? payload.after : payload.pull_request?.head?.sha;

    // Not the payload's default branch: whose runs get the default branch's pool is Gitea's to say.
    const enrolled = yield* projects.byRepo(payload.repository?.full_name ?? "", {
      sha: head === undefined || zero.test(head) ? undefined : head,
    });

    if (enrolled === undefined) return HttpServerResponse.text("not enrolled");
    const project = enrolled.name;

    const start = (sha: string, run: Effect.Effect<unknown, unknown>) =>
      Effect.gen(function* () {
        yield* mirror.fetch(project);

        if (!(yield* mirror.hasPipeline(project, sha))) {
          return yield* Effect.logInfo(
            `${event} for ${project}@${sha.slice(0, 12)} has no .calder/ci.ts, ignored`,
          );
        }

        yield* Effect.logInfo(`${event} for ${project}@${sha.slice(0, 12)}`);
        yield* run;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logError(`webhook for ${project}@${sha} failed`, cause),
        ),
        Effect.forkDetach,
      );

    if (event === "push") {
      const sha = payload.after;

      if (payload.ref?.startsWith("refs/heads/") !== true || sha === undefined || zero.test(sha))
        return HttpServerResponse.text("ignored");
      const branch = payload.ref.slice("refs/heads/".length);

      // `calder check` pushes its working copies here and starts their runs itself.
      if (branch.startsWith("calder/check/")) return HttpServerResponse.text("ignored");
      yield* start(sha, runs.ensure({ project, event: { _tag: "Push", branch }, sha }));

      return HttpServerResponse.text("accepted", { status: 202 });
    }

    if (event === "pull_request") {
      const pr = payload.pull_request;
      const number = payload.number;

      if (pr === undefined || number === undefined) return HttpServerResponse.text("ignored");

      if (payload.action === "closed") {
        const closedAt = Date.parse(pr.closed_at ?? "");
        yield* closes
          .close(enrolled, {
            number,
            base: pr.base?.ref ?? enrolled.defaultBranch,
            head: pr.head?.ref ?? `pr-${number}`,
            closedAt: Number.isNaN(closedAt) ? Date.now() : closedAt,
          })
          .pipe(Effect.forkDetach);

        return HttpServerResponse.text("accepted", { status: 202 });
      }

      if (!["opened", "reopened", "synchronized"].includes(payload.action ?? ""))
        return HttpServerResponse.text("ignored");
      const sha = pr.head?.sha;

      if (sha === undefined) return HttpServerResponse.text("ignored");

      const fork =
        pr.head?.repo?.full_name !== undefined &&
        pr.head.repo.full_name !== pr.base?.repo?.full_name;

      yield* start(
        sha,
        runs.ensure({
          project,
          event: {
            _tag: "PullRequest",
            number,
            base: pr.base?.ref ?? "main",
            head: Trust.head(number, pr.head),
            fork,
          },
          sha,
          fork,
        }),
      );

      return HttpServerResponse.text("accepted", { status: 202 });
    }

    return HttpServerResponse.text("ignored");
  }).pipe(Effect.orElseSucceed(() => HttpServerResponse.text("bad request", { status: 400 })));
