import { verifySignatureUtf8 } from "@atproto/crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const headerOf = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ typ: Schema.Literal("JWT"), alg: Schema.Literal("ES256K") }),
  ),
);

const claimsOf = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      iss: Schema.String,
      aud: Schema.String,
      lxm: Schema.String,
      jti: Schema.NonEmptyString,
      iat: Schema.Number,
      exp: Schema.Number,
      act: Schema.Struct({ sub: Schema.String }),
    }),
  ),
);

/**
 * Checks the tokens that a repository's members read its runs with. The knot makes one for whoever may read the
 * repository (`org.tangled.repo.mintToken`): it is the repository's, names the member as who acts, and holds for
 * one method of its spindle and a minute at most. Each counts once.
 */
export const make = (
  /** Calder's DID as a spindle. */
  audience: string,
) =>
  Effect.gen(function* () {
    /** The ids of the tokens that were used, until they expire. */
    const used = new Map<string, number>();
    // A token from before could have been used before.
    const started = Math.floor((yield* Clock.currentTimeMillis) / 1000);

    return {
      /**
       * The member whom the knot gave `token` to call `method` for `repo`. Undefined for any other token, for
       * which it takes as long whether Calder knows `repo` or not. `key` is the knot's, as a `did:key`: it signs
       * for each of its repositories.
       */
      memberOf: (key: string, token: string, method: string, repo: string) =>
        Effect.gen(function* () {
          const [header = "", body = "", signature = "", ...more] = token.split(".");
          const text = (part: string) => Buffer.from(part, "base64url").toString("utf8");
          const claims = Option.getOrUndefined(claimsOf(text(body)));
          const now = (yield* Clock.currentTimeMillis) / 1000;

          if (
            more.length > 0 ||
            Option.isNone(headerOf(text(header))) ||
            claims === undefined ||
            claims.iss !== repo ||
            claims.aud !== audience ||
            claims.lxm !== method ||
            claims.exp <= now ||
            claims.iat < started
          )
            return undefined;

          const signed = yield* Effect.promise(() =>
            verifySignatureUtf8(key, `${header}.${body}`, signature).catch(() => false),
          );

          if (!signed || used.has(claims.jti)) return undefined;

          for (const [id, until] of used) if (until <= now) used.delete(id);
          used.set(claims.jti, claims.exp);

          return claims.act.sub;
        }),
    };
  });
