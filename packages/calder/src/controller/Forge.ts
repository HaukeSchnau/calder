import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

// What Calder needs of the forge that holds a project's repository.

/** Gitea's `owner/name`, which a rename changes. */
export type GiteaRepo = `${string}/${string}`;

/** The DID of a repository on a Tangled knot, which no rename or transfer changes. */
export type TangledRepo = `did:${string}`;

/** A repository at its forge, as `projects.repo` and the configuration write it: it says itself whose it is. */
export type Repo = GiteaRepo | TangledRepo;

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
    readonly head: (repo: Repo, branch: string) => Effect.Effect<string>;
    /** Whether a revision or branch carries `.calder/ci.ts`, for a repository that may have no mirror yet. */
    readonly carriesPipeline: (repo: Repo, ref: string) => Effect.Effect<boolean>;
    readonly remote: (repo: Repo) => Effect.Effect<Remote>;
    /** Every URL a flake input may name the repository with. */
    readonly urls: (repo: Repo) => ReadonlyArray<string>;
  }
>()("calder/controller/Hosting") {}
