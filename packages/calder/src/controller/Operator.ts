import { Operator, Refused } from "@calder-ci/api";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Headers from "effect/http/Headers";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { sha256 } from "#/Keys.ts";
import { buildHeader } from "#/Operator.ts";
import { Config } from "./Config.ts";
import { journaled, Visibility } from "./Visibility.ts";

/**
 * The header in which `caller` hands an RPC its connection's address. A message brings headers of its own, which win
 * over its connection's, so callers must not know the name.
 */
const callerHeader = `calder-caller-${randomUUID()}`;

/**
 * Where a connection comes from: behind a proxy on this host, the address that the proxy names, and the proxy. Any
 * other process on this host may name one as well.
 */
export const callerOf = (peer: string, forwarded: string | undefined) => {
  if (forwarded === undefined || !/^(::1$|(::ffff:)?127\.)/.test(peer)) return peer;
  // A proxy adds the address it saw at the end.
  const address = forwarded.split(",").at(-1)!.trim();

  // A zone, as in `fe80::1%eth0`, could hold any word.
  return `${isIP(address) === 0 || address.includes("%") ? "?" : address} through ${peer}`;
};

/** For the route of an RPC server whose calls `byToken` judges. */
export const caller = HttpRouter.middleware((app) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;

    const from = callerOf(
      Option.getOrElse(request.remoteAddress, () => "an unknown address"),
      request.headers["x-forwarded-for"],
    );

    return yield* Effect.provideService(
      app,
      HttpServerRequest.HttpServerRequest,
      request.modify({ headers: Headers.set(request.headers, callerHeader, from) }),
    );
  }),
).layer;

/** The project, run or repository that a call is about. */
const about = (payload: unknown) => {
  const { project, runId, repo } = payload as Readonly<Record<string, string | undefined>>;

  return project ?? runId ?? repo ?? "";
};

const same = (given: string, expected: string) =>
  timingSafeEqual(Buffer.from(sha256(given)), Buffer.from(sha256(expected)));

/**
 * The private listener's: a call carries the operator token. Each one without it is a line in the log, and
 * `operator.calls` says whether it is refused as well.
 */
export const byToken = Layer.effect(Operator)(
  Effect.gen(function* () {
    const { operator, operatorToken } = yield* Config;
    const visibility = yield* Visibility;

    return (call, { rpc, payload, headers }) =>
      Effect.gen(function* () {
        if (operator === null || operatorToken === null) return yield* call;
        const given = /^Bearer (.+)$/.exec(headers["authorization"] ?? "")?.[1];

        if (given !== undefined && same(given, operatorToken)) return yield* call;
        const refuse = operator.calls === "refuse";
        const token = given === undefined ? "missing" : "wrong";
        const build = headers[buildHeader];

        // What a caller wrote goes into the line only as a name, so that it can't add a line or words of its own,
        // and only one that needn't stay on this host.
        const shown = (text: string, name: RegExp) =>
          name.test(text) && !visibility.keepsLine(text) ? text : "?";

        yield* Effect.logWarning(
          `operator call ${refuse ? "refused" : "passed"}, token ${token}: ${rpc._tag} ${shown(about(payload), /^[\w.:%@/+-]{1,100}$/)} from ${headers[callerHeader] ?? "an unknown address"}, build ${build === undefined ? "unnamed" : shown(build, /^(dev|[0-9a-z]{12})$/)}`,
        ).pipe(Effect.provideService(journaled, true));

        if (!refuse) return yield* call;

        return yield* Refused.make({
          reason:
            token === "wrong"
              ? `${rpc._tag} needs this controller's operator token`
              : build === undefined
                ? `${rpc._tag} needs the operator token, which newer builds of calder send: open a new shell, or reload the page`
                : `${rpc._tag} needs the operator token`,
          token,
        });
      });
  }),
);

/** The web app's: its listener serves only people who signed in (Web.ts `gate`). */
export const signedIn = Layer.succeed(Operator)((call) => call);
