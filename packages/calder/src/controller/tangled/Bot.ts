import * as Effect from "effect/Effect";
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

/**
 * What Calder does on the knot with its account, a collaborator of the repositories it serves. The knot takes
 * each request with a token of its own, which the account's PDS mints for that repository and method and which
 * lasts a minute.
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
    let session: string | undefined;

    const login = Xrpc.call(
      http,
      pds,
      "com.atproto.server.createSession",
      { body: { identifier: options.account, password: options.password } },
      Schema.Struct({ accessJwt: Schema.String }),
    ).pipe(Effect.map(({ accessJwt }) => accessJwt));

    const token = (repo: string, method: string) =>
      Effect.gen(function* () {
        session ??= yield* login;

        const minted = yield* Xrpc.call(
          http,
          pds,
          "com.atproto.server.getServiceAuth",
          { params: { aud: repo, lxm: method }, token: session },
          Schema.Struct({ token: Schema.String }),
        );

        return minted.token;
      }).pipe(
        // A session lasts two hours, so a refusal first means a new one.
        Effect.tapError(() =>
          Effect.sync(() => {
            session = undefined;
          }),
        ),
        Effect.retry({ times: 1, while: (e) => e._tag === "XrpcRefused" }),
        // The PDS allows ten logins a minute.
        lock.withPermits(1),
      );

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
      Xrpc.call(
        http,
        options.knot,
        "com.atproto.repo.getRecord",
        { params: { repo, collection, rkey } },
        Versioned,
      ).pipe(Xrpc.whileBusy);

    /** How the knot refuses to write a record, or a comment on one, that changed since it was read. */
    const changed = (e: Xrpc.Refused | Xrpc.Unanswered) =>
      e._tag === "XrpcRefused" && ["InvalidSwap", "InvalidRequest", "Conflict"].includes(e.error);

    return {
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
