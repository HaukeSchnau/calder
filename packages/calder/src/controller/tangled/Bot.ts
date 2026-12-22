import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as HttpClient from "effect/http/HttpClient";
import * as Xrpc from "./Xrpc.ts";

const Written = Schema.Struct({ uri: Schema.String });

const Versioned = Schema.Struct({
  cid: Schema.String,
  value: Schema.Record(Schema.String, Schema.Unknown),
});

const comments = "org.tangled.feed.comment";
const tickets = "org.tangled.track.ticket";

const isRefused = (e: Xrpc.Refused | Xrpc.Unanswered) => e._tag === "XrpcRefused";

/**
 * What Calder does on the knot with its account, a collaborator of the repositories it serves. The account's PDS
 * mints a token of a minute for each repository, or for the knot itself, and method. The knot takes one for any
 * number of reads of a repository, and once for anything else.
 */
export const make = (
  http: HttpClient.HttpClient,
  options: {
    readonly knot: string;
    readonly pds: string;
    readonly account: string;
    readonly password: string;
  },
) =>
  Effect.gen(function* () {
    const pds = options.pds.replace(/\/$/, "");
    const lock = yield* Semaphore.make(1);

    /** The account's session at its PDS, which lasts two hours, until the PDS refuses it. */
    const session = yield* Cache.makeWith(
      () =>
        Xrpc.call(
          http,
          pds,
          "com.atproto.server.createSession",
          { body: { identifier: options.account, password: options.password } },
          Schema.Struct({ accessJwt: Schema.String }),
        ),
      {
        capacity: 1,
        // The PDS allows ten logins a minute, and anyone can make Calder poll the knot every second.
        timeToLive: (exit) =>
          Exit.isSuccess(exit)
            ? Duration.infinity
            : Option.exists(Exit.findErrorOption(exit), isRefused)
              ? "1 minute"
              : "10 seconds",
      },
    );

    const token = (audience: string, method: string) =>
      Effect.gen(function* () {
        const { accessJwt } = yield* Cache.get(session, "session");

        const minted = yield* Xrpc.call(
          http,
          pds,
          "com.atproto.server.getServiceAuth",
          { params: { aud: audience, lxm: method }, token: accessJwt },
          Schema.Struct({ token: Schema.String }),
        ).pipe(Effect.tapErrorTag("XrpcRefused", () => Cache.invalidate(session, "session")));

        return minted.token;
      }).pipe(Effect.retry({ times: 1, while: isRefused }), lock.withPermits(1));

    const reading = yield* Cache.makeWith(
      (key: string) => {
        const [repo, method] = key.split(" ") as [string, string];

        return token(repo, method);
      },
      { capacity: 1000, timeToLive: (exit) => (Exit.isSuccess(exit) ? "40 seconds" : 0) },
    );

    /** A token to read a repository with, for any number of requests. */
    const readToken = (repo: string, method: string) => Cache.get(reading, `${repo} ${method}`);

    const write = <A>(
      repo: string,
      method: string,
      body: Readonly<Record<string, unknown>>,
      schema: Schema.Decoder<A>,
    ) =>
      token(repo, method).pipe(
        Effect.flatMap((token) =>
          Xrpc.call(http, options.knot, method, { body: { repo, ...body }, token }, schema),
        ),
        Xrpc.whileBusy,
      );

    /** A record with the version a write names, so that it replaces no newer one. */
    const record = (repo: string, collection: string, rkey: string) =>
      readToken(repo, "com.atproto.repo.getRecord").pipe(
        Effect.flatMap((token) =>
          Xrpc.call(
            http,
            options.knot,
            "com.atproto.repo.getRecord",
            { params: { repo, collection, rkey }, token },
            Versioned,
          ),
        ),
        Xrpc.whileBusy,
      );

    /** How the knot refuses to write a record, or a comment on one, that changed since it was read. */
    const changed = (e: Xrpc.Refused | Xrpc.Unanswered) =>
      e._tag === "XrpcRefused" && ["InvalidSwap", "InvalidRequest", "Conflict"].includes(e.error);

    return {
      token,
      readToken,
      /** A token to push to the repository with. */
      gitToken: (repo: string) => Xrpc.patiently(token(repo, "org.tangled.git.receivePack")),
      /** Marks an open pull request as merged. */
      complete: (repo: string, number: number) =>
        Effect.gen(function* () {
          const { cid, value } = yield* record(repo, tickets, String(number));

          if (value.state !== "open") return;
          yield* write(
            repo,
            "com.atproto.repo.putRecord",
            {
              collection: tickets,
              rkey: String(number),
              record: { ...value, state: "completed" },
              swapRecord: cid,
            },
            Written,
          );
        }).pipe(Effect.retry({ times: 2, while: changed })),
      /**
       * Submits a round of a pull request: `head`, which is on the repository's own `branch`, since `base`.
       * Not repeated when the knot doesn't answer, as it would take the same round again as a new one.
       */
      submit: (
        repo: string,
        number: number,
        round: { readonly base: string; readonly head: string; readonly branch: string },
      ) =>
        write(
          repo,
          "org.tangled.review.submitPatch",
          {
            patch: {
              ticket: String(number),
              base: { oid: round.base },
              head: { oid: round.head },
              sourceRepo: repo,
              sourceBranch: round.branch,
            },
          },
          Written,
        ).pipe(Effect.asVoid),
      /**
       * Posts a comment on a pull request, or edits `existing`, or posts a new one when `existing` is gone.
       * Returns its record's key. Not repeated when the knot doesn't answer, as it may have posted it.
       */
      comment: (repo: string, number: number, markdown: string, existing: string | null) =>
        Effect.gen(function* () {
          const body = { $type: "org.tangled.markup.markdown", text: markdown };

          const old =
            existing === null
              ? undefined
              : yield* record(repo, comments, existing).pipe(
                  Effect.catchIf(
                    (e) => e._tag === "XrpcRefused" && e.error === "RecordNotFound",
                    () => Effect.undefined,
                  ),
                );

          if (existing !== null && old !== undefined) {
            yield* write(
              repo,
              "com.atproto.repo.putRecord",
              {
                collection: comments,
                rkey: existing,
                record: { ...old.value, body },
                swapRecord: old.cid,
              },
              Written,
            );

            return existing;
          }

          const { cid } = yield* record(repo, tickets, String(number));

          const { uri } = yield* write(
            repo,
            "com.atproto.repo.createRecord",
            {
              collection: comments,
              record: {
                $type: comments,
                subject: {
                  $type: "com.atproto.repo.strongRef",
                  uri: `at://${repo}/${tickets}/${number}`,
                  cid,
                },
                body,
                createdAt: new Date().toISOString(),
              },
            },
            Written,
          );

          return uri.slice(uri.lastIndexOf("/") + 1);
        }).pipe(Effect.retry({ times: 2, while: changed })),
    };
  });

export type Bot = Effect.Success<ReturnType<typeof make>>;
