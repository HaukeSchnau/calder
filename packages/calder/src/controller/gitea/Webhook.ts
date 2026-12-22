import * as Effect from "effect/Effect";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { createHmac, timingSafeEqual } from "node:crypto";
import { Config } from "#/controller/Config.ts";
import { type Fact, Intake } from "#/controller/Intake.ts";
import { type Project, Projects } from "#/controller/Projects.ts";
import * as Trust from "#/controller/Trust.ts";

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

/** What a delivery about `project` says that Calder acts on, if anything. */
const factOf = (
  event: string | undefined,
  payload: Payload,
  project: Project,
): Fact | undefined => {
  const { ref, after, number, pull_request: pr } = payload;

  if (event === "push")
    return ref?.startsWith("refs/heads/") !== true || after === undefined || zero.test(after)
      ? undefined
      : { _tag: "Pushed", branch: ref.slice("refs/heads/".length), sha: after };

  if (event !== "pull_request" || pr === undefined || number === undefined) return undefined;

  if (payload.action === "closed") {
    const closedAt = Date.parse(pr.closed_at ?? "");

    return {
      _tag: "Closed",
      closing: {
        number,
        base: pr.base?.ref ?? project.defaultBranch,
        head: pr.head?.ref ?? `pr-${number}`,
        closedAt: Number.isNaN(closedAt) ? Date.now() : closedAt,
      },
    };
  }

  const sha = pr.head?.sha;

  if (!["opened", "reopened", "synchronized"].includes(payload.action ?? "") || sha === undefined)
    return undefined;

  return {
    _tag: "Proposed",
    pull: {
      number,
      base: pr.base?.ref ?? "main",
      head: Trust.head(number, pr.head),
      sha,
      fork:
        pr.head?.repo?.full_name !== undefined &&
        pr.head.repo.full_name !== pr.base?.repo?.full_name,
      offered: true,
    },
  };
};

/**
 * Gitea's system webhook: pushes and pull requests of every repository. Repositories that aren't
 * enrolled, and revisions without `.calder/ci.ts`, are ignored, so a repository switches by committing it.
 */
export const handle = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    const config = yield* Config;
    const projects = yield* Projects;
    const intake = yield* Intake;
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

    // Any delivery enrolls its repository, also one that says nothing Calder acts on. Not the payload's default
    // branch: whose runs get the default branch's pool is Gitea's to say.
    const project = yield* projects.byRepo(payload.repository?.full_name ?? "", {
      sha: head === undefined || zero.test(head) ? undefined : head,
    });

    if (project === undefined) return HttpServerResponse.text("not enrolled");
    const fact = factOf(event, payload, project);

    return fact !== undefined && (yield* intake.tell(project, fact))
      ? HttpServerResponse.text("accepted", { status: 202 })
      : HttpServerResponse.text("ignored");
  }).pipe(Effect.orElseSucceed(() => HttpServerResponse.text("bad request", { status: 400 })));
