import * as Effect from "effect/Effect";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { createHmac, timingSafeEqual } from "node:crypto";
import { Config } from "#/controller/Config.ts";
import { isRepo } from "#/controller/Forge.ts";
import { type Fact, Intake } from "#/controller/Intake.ts";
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

/** What a delivery says that Calder acts on, if anything. */
export const factOf = (
  event: string | undefined,
  payload: Payload,
  now: number,
): Fact | undefined => {
  if (event === "push") {
    const { ref, after: sha } = payload;

    return ref?.startsWith("refs/heads/") !== true || sha === undefined || zero.test(sha)
      ? undefined
      : { _tag: "Pushed", branch: ref.slice("refs/heads/".length), sha };
  }

  const pr = payload.pull_request;
  const number = payload.number;

  const base = pr?.base?.ref;

  if (event !== "pull_request" || pr === undefined || number === undefined || base === undefined)
    return undefined;

  if (payload.action === "closed") {
    const closedAt = Date.parse(pr.closed_at ?? "");

    return {
      _tag: "Closed",
      closing: {
        number,
        base,
        head: pr.head?.ref ?? `pr-${number}`,
        closedAt: Number.isNaN(closedAt) ? now : closedAt,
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
      base,
      head: Trust.head(number, pr.head),
      sha,
      fork:
        pr.head?.repo?.full_name !== undefined &&
        pr.head.repo.full_name !== pr.base?.repo?.full_name,
    },
  };
};

/** Gitea's system webhook: pushes and pull requests of every repository. */
export const handle = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    const config = yield* Config;
    const intake = yield* Intake;
    const body = yield* request.text;

    if (!verified(config.webhookSecret, body, request.headers["x-gitea-signature"]))
      return HttpServerResponse.text("bad signature", { status: 401 });

    const payload = yield* Effect.try({
      try: () => JSON.parse(body) as Payload,
      catch: () => "malformed JSON",
    });

    const repo = payload.repository?.full_name ?? "";
    const fact = factOf(request.headers["x-gitea-event"], payload, Date.now());

    if (fact === undefined || !isRepo(repo)) return HttpServerResponse.text("ignored");

    return (yield* intake.tell(repo, fact))
      ? HttpServerResponse.text("accepted", { status: 202 })
      : HttpServerResponse.text("not enrolled");
  }).pipe(Effect.orElseSucceed(() => HttpServerResponse.text("bad request", { status: 400 })));
