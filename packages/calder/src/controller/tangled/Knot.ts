import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { Config } from "#/controller/Config.ts";
import { isTangled, type TangledRepo } from "#/controller/Forge.ts";

/** A commit id, which goes into refspecs, so nothing else may pass for one. */
const Oid = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));

const ManifestRecord = Schema.Struct({
  declaration: Schema.Struct({ owner: Schema.String, name: Schema.String }),
  spindle: Schema.optional(Schema.String),
  visibility: Schema.optional(Schema.String),
});

const RefsRecord = Schema.Struct({
  defaultBranch: Schema.String,
  /** What `git show-ref` prints. */
  refs: Schema.Struct({ $bytes: Schema.String }),
});

const TicketRecord = Schema.Struct({
  title: Schema.Struct({ text: Schema.String }),
  state: Schema.Literals(["open", "closed", "completed"]),
  /** Only a pull request's ticket has one; an issue's doesn't. */
  targetBranch: Schema.String,
});

const PatchRecord = Schema.Struct({
  ticket: Schema.String,
  head: Schema.Struct({ oid: Oid }),
  source: Schema.optional(Schema.Struct({ repo: Schema.String, branch: Schema.String })),
  createdAt: Schema.String,
  "x-tngl-editor": Schema.optional(Schema.String),
});

const Refusal = Schema.Struct({ error: Schema.String });

/** The knot refused a request, with the name its lexicon gives the error. */
class Refused extends Schema.TaggedError<Refused>("calder/KnotRefused")("KnotRefused", {
  error: Schema.String,
  message: Schema.String,
}) {}

/** The knot didn't answer, or not now: it was down, still reading its repositories, or limiting its callers. */
class Unanswered extends Schema.TaggedError<Unanswered>("calder/KnotUnanswered")("KnotUnanswered", {
  message: Schema.String,
}) {}

/** A repository as it describes itself (`org.tangled.repo.manifest`). */
export interface Manifest {
  /** The account that made it, which the knot lets nobody change. */
  readonly owner: string;
  readonly name: string;
  /** The DID of the spindle it chose. */
  readonly spindle: string | undefined;
}

export interface Refs {
  readonly defaultBranch: string;
  /** Its branches' tips by name. */
  readonly branches: ReadonlyMap<string, string>;
}

/** A round of a pull request (`org.tangled.review.patch`), which nobody can change once it is submitted. */
export interface Round {
  readonly head: string;
  /** Absent when the submitter named no branch. */
  readonly source: { readonly repo: string; readonly branch: string } | undefined;
  /** The account that submitted it. The knot writes it from the request's token, and `at`, to the second. */
  readonly by: string | undefined;
  readonly at: number;
}

/** A pull request: a ticket (`org.tangled.track.ticket`) with a target branch and at least one round. */
export interface Ticket {
  /** Its record's key, which the knot counts up per repository, issues included. */
  readonly number: number;
  readonly title: string;
  readonly state: (typeof TicketRecord.Type)["state"];
  readonly targetBranch: string;
  /** Oldest first. */
  readonly rounds: ReadonlyArray<Round>;
}

/**
 * What Calder reads of the knot, without credentials, so public repositories only: the knot answers for a
 * private one as for none. A request it doesn't answer is tried again for up to 5 minutes, and then dies.
 */
export class Knot extends Context.Service<
  Knot,
  {
    /** The revision of every public repository, which any push and any record moves. */
    readonly revisions: Effect.Effect<ReadonlyMap<TangledRepo, string>>;
    readonly manifest: (repo: string) => Effect.Effect<Manifest | undefined>;
    /** Undefined for a repository without commits. */
    readonly refs: (repo: string) => Effect.Effect<Refs | undefined>;
    /** The accounts its owner let push to it. */
    readonly collaborators: (repo: string) => Effect.Effect<ReadonlyArray<string>>;
    readonly tickets: (repo: string) => Effect.Effect<ReadonlyArray<Ticket>>;
    /** When a pull request's ticket was last changed. */
    readonly changedAt: (repo: string, number: number) => Effect.Effect<number>;
    readonly hasFile: (repo: string, ref: string, path: string) => Effect.Effect<boolean>;
  }
>()("calder/controller/tangled/Knot") {}

const patience = Schedule.min([
  Schedule.exponential("1 second"),
  Schedule.spaced("30 seconds"),
]).pipe(Schedule.upTo({ duration: "5 minutes" }));

const collections = {
  manifest: "org.tangled.repo.manifest",
  refs: "org.tangled.git.refs",
  collaborator: "org.tangled.graph.collaborator",
  ticket: "org.tangled.track.ticket",
  patch: "org.tangled.review.patch",
};

const keyOf = (uri: string) => uri.slice(uri.lastIndexOf("/") + 1);

export const layer = Layer.effect(Knot)(
  Effect.gen(function* () {
    const { tangled } = yield* Config;

    if (tangled === null) return yield* Effect.die(new Error("no knot is configured"));
    const http = yield* HttpClient.HttpClient;
    const base = tangled.knot.replace(/\/$/, "");

    const get = <A>(
      method: string,
      urlParams: Record<string, string | number | undefined>,
      schema: Schema.Decoder<A>,
    ) =>
      http.get(`${base}/xrpc/${method}`, { urlParams }).pipe(
        Effect.timeout("30 seconds"),
        Effect.mapError((e) => Unanswered.make({ message: `${method}: ${e.message}` })),
        Effect.filterOrFail(
          ({ status }) => status < 500 && status !== 429,
          ({ status }) => Unanswered.make({ message: `${method}: the knot answered ${status}` }),
        ),
        Effect.retry(patience),
        Effect.orDie,
        Effect.flatMap((response) =>
          response.status === 200
            ? HttpClientResponse.schemaBodyJson(schema)(response).pipe(Effect.orDie)
            : HttpClientResponse.schemaBodyJson(Refusal)(response).pipe(
                Effect.orDie,
                Effect.flatMap(({ error }) =>
                  Effect.fail(
                    Refused.make({ error, message: `${method}: the knot answered ${error}` }),
                  ),
                ),
              ),
        ),
      );

    /** What `effect` reads, or undefined where the knot has none, or none that it shows Calder. */
    const orNone = <A>(effect: Effect.Effect<A, Refused>, ...none: ReadonlyArray<string>) =>
      effect.pipe(
        Effect.map((a): A | undefined => a),
        Effect.catchIf(
          (e) => none.includes(e.error),
          () => Effect.undefined,
        ),
        Effect.orDie,
      );

    const record = <A>(repo: string, collection: string, schema: Schema.Decoder<A>) =>
      orNone(
        get(
          "com.atproto.repo.getRecord",
          { repo, collection, rkey: "self" },
          Schema.Struct({ value: schema }),
        ).pipe(Effect.map(({ value }) => value)),
        "RepoNotFound",
        "RecordNotFound",
      );

    /** Every page of a list. */
    const pages = <A, P extends { readonly cursor?: string | null | undefined }>(
      method: string,
      params: Record<string, string | number>,
      page: Schema.Decoder<P>,
      items: (page: P) => ReadonlyArray<A>,
    ) =>
      Effect.gen(function* () {
        const all: Array<A> = [];
        let cursor: string | undefined;

        do {
          const next: P = yield* get(method, { ...params, cursor }, page).pipe(Effect.orDie);
          all.push(...items(next));
          cursor = next.cursor ?? undefined;
        } while (cursor !== undefined);

        return all;
      });

    const Records = Schema.Struct({
      records: Schema.Array(Schema.Struct({ uri: Schema.String, value: Schema.Unknown })),
      cursor: Schema.optional(Schema.NullOr(Schema.String)),
    });

    /**
     * A collection's records by key. Anyone may write tickets, so one that Calder can't read is left out rather
     * than failing the rest.
     */
    const records = <A>(repo: string, collection: string, schema: Schema.Decoder<A>) => {
      const decode = Schema.decodeUnknownOption(schema);

      return pages("com.atproto.repo.listRecords", { repo, collection, limit: 100 }, Records, (p) =>
        p.records.flatMap(({ uri, value }) =>
          Option.match(decode(value), {
            onNone: () => [],
            onSome: (value) => [{ key: keyOf(uri), value }],
          }),
        ),
      );
    };

    return {
      revisions: pages(
        "com.atproto.sync.listRepos",
        { limit: 1000 },
        Schema.Struct({
          repos: Schema.Array(Schema.Struct({ did: Schema.String, rev: Schema.String })),
          cursor: Schema.optional(Schema.String),
        }),
        (p) => p.repos,
      ).pipe(
        Effect.map(
          (repos) =>
            new Map(repos.flatMap(({ did, rev }) => (isTangled(did) ? [[did, rev] as const] : []))),
        ),
      ),
      manifest: (repo) =>
        record(repo, collections.manifest, ManifestRecord).pipe(
          Effect.map((m) =>
            m === undefined || m.visibility === "private"
              ? undefined
              : { owner: m.declaration.owner, name: m.declaration.name, spindle: m.spindle },
          ),
        ),
      refs: (repo) =>
        record(repo, collections.refs, RefsRecord).pipe(
          Effect.map((r) =>
            r === undefined
              ? undefined
              : {
                  defaultBranch: r.defaultBranch,
                  branches: new Map(
                    Buffer.from(r.refs.$bytes, "base64")
                      .toString("utf8")
                      .split("\n")
                      .flatMap((line) => {
                        const [, sha, branch] = /^([0-9a-f]+) refs\/heads\/(.+)$/.exec(line) ?? [];

                        return sha === undefined || branch === undefined
                          ? []
                          : [[branch, sha] as const];
                      }),
                  ),
                },
          ),
        ),
      collaborators: (repo) =>
        records(repo, collections.collaborator, Schema.Unknown).pipe(
          Effect.map((all) => all.map(({ key }) => key)),
        ),
      tickets: (repo) =>
        Effect.gen(function* () {
          const [tickets, patches] = yield* Effect.all(
            [
              records(repo, collections.ticket, TicketRecord),
              records(repo, collections.patch, PatchRecord),
            ],
            { concurrency: 2 },
          );

          const rounds = Map.groupBy(patches, ({ value }) => value.ticket);

          return tickets.flatMap(({ key, value }): ReadonlyArray<Ticket> => {
            const own = rounds.get(key);

            return own === undefined || !/^[1-9]\d*$/.test(key)
              ? []
              : [
                  {
                    number: Number(key),
                    title: value.title.text,
                    state: value.state,
                    targetBranch: value.targetBranch,
                    rounds: own
                      .map(({ value: round }) => ({
                        head: round.head.oid,
                        source: round.source,
                        by: round["x-tngl-editor"],
                        at: Date.parse(round.createdAt),
                      }))
                      .toSorted((a, b) => a.at - b.at),
                  },
                ];
          });
        }),
      changedAt: (repo, number) =>
        get(
          "org.tangled.repo.listRecordVersions",
          { uri: `at://${repo}/${collections.ticket}/${number}`, order: "desc", limit: 1 },
          Schema.Struct({
            versions: Schema.NonEmptyArray(Schema.Struct({ createdAt: Schema.String })),
          }),
        ).pipe(
          Effect.map(({ versions }) => Date.parse(versions[0].createdAt)),
          Effect.orDie,
        ),
      hasFile: (repo, ref, path) =>
        orNone(
          get("org.tangled.git.getEntry", { repo, ref, path }, Schema.Unknown).pipe(
            Effect.as(true),
          ),
          "RepoNotFound",
          "RefNotFound",
          "EntryNotFound",
        ).pipe(Effect.map((has) => has === true)),
    };
  }),
);
