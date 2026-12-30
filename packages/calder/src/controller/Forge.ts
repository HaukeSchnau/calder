import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

// What Calder needs of the forge that holds a project's repository.

/** Gitea's `owner/name`, which a rename changes. */
export type GiteaRepo = `${string}/${string}`;

/** The DID of a repository on a Tangled knot, which no rename or transfer changes. */
export type TangledRepo = `did:${string}`;

/** A repository at its forge, as `projects.repo` and the configuration write it: it says itself whose it is. */
export type Repo = GiteaRepo | TangledRepo;

export const isTangled = (repo: string): repo is TangledRepo => repo.startsWith("did:");

/** A repository as its forge has it now. */
export interface Found {
  readonly repo: Repo;
  /** Its name without its owner, which names the project it becomes. */
  readonly name: string;
  readonly defaultBranch: string;
}

/** How git reaches a repository. */
export interface Remote {
  readonly url: string;
  /** The environment that authenticates git. */
  readonly env: Readonly<Record<string, string>>;
  /** Refspecs of what a mirror fetches: the branches, what `calder check` pushed and pull requests' heads. */
  readonly refs: ReadonlyArray<string>;
}

/** The forge has the repository, but no such branch in it. */
export class NoBranch extends Schema.TaggedError<NoBranch>("calder/NoBranch")("NoBranch", {
  message: Schema.String,
}) {}

/**
 * Repositories and git. Each call asks the forge now, retries while it doesn't answer, for up to 5 minutes, and
 * then dies.
 */
export class Hosting extends Context.Service<
  Hosting,
  {
    /** The repositories Calder may make projects of, without archived or empty ones. */
    readonly repos: Effect.Effect<ReadonlyArray<Found>>;
    /** The repository, if Calder may make a project of it and its forge still calls it `repo`. */
    readonly offered: (repo: string) => Effect.Effect<Found | undefined>;
    /** What the forge calls the repository now, which differs from `repo` once it was renamed or transferred. */
    readonly nameNow: (repo: Repo) => Effect.Effect<Repo>;
    /** The branch's tip. Dies with the defect `NoBranch` where that is why. */
    readonly head: (repo: Repo, branch: string) => Effect.Effect<string>;
    /** Whether a revision or branch carries `.calder/ci.ts`, for a repository that may have no mirror yet. */
    readonly carriesPipeline: (repo: Repo, ref: string) => Effect.Effect<boolean>;
    readonly remote: (repo: Repo) => Effect.Effect<Remote>;
    /** How git pushes to the repository, once: on Tangled its token lasts a minute. */
    readonly push: (repo: Repo) => Effect.Effect<Pick<Remote, "url" | "env">>;
    /** The `owner/name` that the URLs of people's checkouts end in, or undefined while Calder doesn't know it. */
    readonly address: (repo: Repo) => string | undefined;
    /** Every URL a flake input may name the repository with. */
    readonly urls: (repo: Repo) => ReadonlyArray<string>;
  }
>()("calder/controller/Hosting") {}

/** A pull request's code. */
export interface PullHead {
  /** The forge's own number, counted per repository. */
  readonly number: number;
  readonly base: string;
  /** The branch that holds the head, or `refs/pull/<n>/head` when no branch does (Trust.ts `head`). */
  readonly head: string;
  /** The head commit. A push to the branch shows here at once, which the merge queue counts on. */
  readonly sha: string;
  /** The head lives in another repository. */
  readonly fork: boolean;
  /**
   * Whether Calder may run it and merge it. Gitea's all are. On Tangled, where anyone may submit a round, one
   * isn't whose newest round neither the owner nor a collaborator submitted.
   */
  readonly offered: boolean;
}

export interface Pull extends PullHead {
  readonly title: string;
  readonly state: "open" | "closed" | "merged";
  /** Its author marked it as not ready to merge, which Gitea does by its title. Tangled has no drafts. */
  readonly draft: boolean;
}

/** A pull request's closing, merged or not, at `closedAt` in milliseconds. */
export interface Closing {
  readonly number: number;
  readonly base: string;
  readonly head: string;
  readonly closedAt: number;
}

/** The forge moved the repository for good, so asking again changes nothing. */
export class Moved extends Schema.TaggedError<Moved>("calder/Moved")("Moved", {
  message: Schema.String,
}) {}

/** Pull requests. Calls fail as `Hosting`'s do, `comment` with the defect `Moved` where that is why. */
export class Pulls extends Context.Service<
  Pulls,
  {
    readonly get: (repo: Repo, number: number) => Effect.Effect<Pull>;
    readonly open: (repo: Repo) => Effect.Effect<ReadonlyArray<PullHead>>;
    /** Those closed or merged at or after `since`, the latest closing first. */
    readonly closedSince: (repo: Repo, since: number) => Effect.Effect<ReadonlyArray<Closing>>;
    /**
     * Posts a comment, or edits `existing`, or posts a new one when `existing` is gone. Returns its id. On
     * Tangled anyone may read it, and every version it had, so there it quotes no failure: the message may
     * name a private host.
     */
    readonly comment: (
      repo: Repo,
      number: number,
      markdown: string,
      existing: string | null,
    ) => Effect.Effect<string>;
    /**
     * Merges an open pull request that contains its base, with a merge commit, if its head is still `pull.sha`.
     * False when it or its base changed meanwhile, or the forge doesn't have the head's statuses yet, so that
     * the caller looks again. Fails with why it was refused, for people.
     */
    readonly land: (repo: Repo, pull: Pull) => Effect.Effect<boolean, string>;
    /**
     * Marks a pull request merged whose head, `pull.sha`, is in its base: one that `land` or a train merged,
     * also before the controller stopped. One that is marked already, or whose head moved on, stays as it is.
     * Gitea finds merges on its own (autodetect_manual_merge). Tries once, since the caller asks again.
     */
    readonly landed: (repo: Repo, pull: Pull) => Effect.Effect<void>;
  }
>()("calder/controller/Pulls") {}
