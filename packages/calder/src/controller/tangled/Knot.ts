import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { TangledRepo } from "#/controller/Forge.ts";

/** A repository's record of itself (`org.tangled.repo.manifest`), with its default branch from `org.tangled.git.refs`. */
export interface Manifest {
  readonly owner: string;
  readonly name: string;
  readonly spindle: string | undefined;
  readonly visibility: "public" | "private";
  readonly defaultBranch: string;
}

/** A round of a pull request (`org.tangled.review.patch`). */
export interface Round {
  readonly head: string;
  readonly base: string;
  /** Absent when the submitter named no branch: then nothing says whose code it is. */
  readonly source: { readonly repo: string; readonly branch: string } | undefined;
  /** The account that submitted it, which the knot writes into the record (`x-tngl-editor`). */
  readonly by: string;
}

/** A ticket with a target branch and its newest round: a pull request. One without a round yet isn't listed. */
export interface Ticket {
  /** The record's key, which the knot counts up per repository, issues included. */
  readonly number: number;
  /** This version of the record, which a write names so that it overwrites no newer one. */
  readonly cid: string;
  readonly title: string;
  readonly state: "open" | "closed" | "completed";
  readonly targetBranch: string;
  readonly round: Round;
}

/**
 * The knot's XRPC as the bot, a collaborator, each call with a token its PDS mints for that repository and method.
 * Retries and dies as `Hosting` says. Knows nothing of Calder.
 */
export class Knot extends Context.Service<
  Knot,
  {
    /**
     * The revision of every repository the bot can read, which any push or record moves: `listRepos` has the
     * public ones and `listSpaces` the private ones, so two calls say what changed on the whole knot.
     */
    readonly revisions: Effect.Effect<ReadonlyMap<TangledRepo, string>>;
    readonly manifest: (repo: TangledRepo) => Effect.Effect<Manifest | undefined>;
    /** The tips of its branches by name. */
    readonly branches: (repo: TangledRepo) => Effect.Effect<ReadonlyMap<string, string>>;
    readonly hasFile: (repo: TangledRepo, ref: string, path: string) => Effect.Effect<boolean>;
    readonly tickets: (repo: TangledRepo) => Effect.Effect<ReadonlyArray<Ticket>>;
    readonly ticket: (repo: TangledRepo, number: number) => Effect.Effect<Ticket>;
    /** When the version that took the ticket out of `open` was written (`listRecordVersions`), kept per `cid`. */
    readonly closedAt: (repo: TangledRepo, ticket: Ticket) => Effect.Effect<number>;
    /** Sets a ticket completed, reading it again when it changed meanwhile; one no longer open stays as it is. */
    readonly complete: (repo: TangledRepo, ticket: Ticket) => Effect.Effect<void>;
    readonly submit: (
      repo: TangledRepo,
      number: number,
      round: { readonly base: string; readonly head: string; readonly branch: string },
    ) => Effect.Effect<void>;
    readonly comment: (
      repo: TangledRepo,
      number: number,
      markdown: string,
      existing: string | null,
    ) => Effect.Effect<string>;
    /** A token git may fetch and push the repository with until it expires, about a minute from now. */
    readonly gitToken: (repo: TangledRepo) => Effect.Effect<string>;
  }
>()("calder/controller/tangled/Knot") {}

const unbuilt = () => Effect.die(new Error("the knot's client is only designed"));

/** Design only: no knot has repositories, and every other call dies. */
export const layer = Layer.succeed(Knot)({
  revisions: Effect.succeed(new Map()),
  manifest: unbuilt,
  branches: unbuilt,
  hasFile: unbuilt,
  tickets: unbuilt,
  ticket: unbuilt,
  closedAt: unbuilt,
  complete: unbuilt,
  submit: unbuilt,
  comment: unbuilt,
  gitToken: unbuilt,
});
