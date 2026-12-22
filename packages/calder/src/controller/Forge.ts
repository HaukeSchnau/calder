import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Project } from "./Projects.ts";

// What Calder needs of the forge that holds a project's repository. Two ports, since they sit on either side
// of the mirror: Projects and Mirror stand on `Hosting`, and `Pulls` stands on Mirror, because on Tangled
// Calder makes the merge itself. What a forge says of its own accord comes in through Intake.ts. Checks have
// no port: the journal holds them, Gitea is sent them (Statuses.ts) and Tangled asks (tangled/Spindle.ts).

/** Gitea's `owner/name`, which a rename changes. */
export type GiteaRepo = `${string}/${string}`;

/** The DID of a repository on the knot, which no rename or transfer changes. */
export type TangledRepo = `did:${string}`;

/** A repository at its forge, as `projects.repo` and the configuration write it. It says itself whose it is. */
export type Repo = GiteaRepo | TangledRepo;

export const isTangled = (repo: Repo): repo is TangledRepo => repo.startsWith("did:");

export const isRepo = (text: string): text is Repo =>
  /^did:(plc:[a-z2-7]{24}|web:[^/\s]+)$/.test(text) ||
  (!text.startsWith("did:") && /^[^/\s]+\/[^/\s]+$/.test(text));

export const RepoSchema = Schema.String.pipe(Schema.refine(isRepo));

/** A repository as its forge has it now. */
export interface Found {
  /** Its name at the forge now, which differs from the one asked for once Gitea renamed it. */
  readonly repo: Repo;
  /** Its name without its owner, which names the project it becomes. */
  readonly name: string;
  readonly defaultBranch: string;
  /**
   * Whether Calder may make a project of it: its owner is one Calder serves and, on Tangled, its manifest names
   * Calder as its spindle.
   */
  readonly offered: boolean;
}

/** How git reaches a repository. Good for one operation, since Tangled's credentials last a minute. */
export interface Remote {
  readonly url: string;
  /** The environment that authenticates git; empty where anyone may read. */
  readonly env: Readonly<Record<string, string>>;
  /** Refspecs of what a fetch takes: the branches, what `calder check` pushed and, on Gitea, pull requests. */
  readonly refs: ReadonlyArray<string>;
  /**
   * Refspecs of open pull requests' heads that no ref names, by commit, to `refs/pull/<n>/head`. Fetched apart:
   * a knot fails a whole fetch for one commit it doesn't have.
   */
  readonly commits: ReadonlyArray<string>;
}

/**
 * Repositories and git. Each call asks the forge now, retries while it doesn't answer, for up to 5 minutes, and
 * then dies.
 */
export interface HostingOf<R extends Repo> {
  /** The repositories offered to Calder, without archived or empty ones. */
  readonly repos: Effect.Effect<ReadonlyArray<Found>>;
  /** Undefined where the forge has none, or none it shows Calder. */
  readonly describe: (repo: R) => Effect.Effect<Found | undefined>;
  readonly head: (repo: R, branch: string) => Effect.Effect<string>;
  /** Whether a revision or branch carries `.calder/ci.ts`, asked before the repository has a mirror. */
  readonly carriesPipeline: (repo: R, ref: string) => Effect.Effect<boolean>;
  readonly remote: (repo: R, access: "read" | "write") => Effect.Effect<Remote>;
  /** Every URL a flake input may name the repository with. */
  readonly urls: (repo: R) => ReadonlyArray<string>;
}

export class Hosting extends Context.Service<Hosting, HostingOf<Repo>>()(
  "calder/controller/Hosting",
) {}

/** Where a pull request's code is. */
export interface PullHead {
  /** The forge's own number, positive, counted per repository on both forges. */
  readonly number: number;
  readonly base: string;
  /** The branch that holds the head, or `refs/pull/<n>/head` when no branch of the repository does. */
  readonly head: string;
  /**
   * The head commit: the tip of `head` while the repository has that branch. So a push to it shows here at
   * once, which the merge queue counts on, and not only once Tangled has a round of it.
   */
  readonly sha: string;
  /** Its code comes from another repository, or the forge doesn't say from where. */
  readonly fork: boolean;
}

export interface Pull extends PullHead {
  readonly title: string;
  readonly state: "open" | "closed" | "merged";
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
  to: Schema.String,
}) {}

/** A project whose repository is at one of the forges. */
export type At<R extends Repo> = Project & { readonly repo: R };

/** Pull requests. Calls fail as `Hosting`'s do, and `comment` dies with `Moved` where that is why. */
export interface PullsOf<R extends Repo> {
  readonly get: (project: At<R>, number: number) => Effect.Effect<Pull>;
  readonly open: (project: At<R>) => Effect.Effect<ReadonlyArray<PullHead>>;
  /** Those closed or merged at or after `since`, the latest closing first. */
  readonly closedSince: (project: At<R>, since: number) => Effect.Effect<ReadonlyArray<Closing>>;
  /** Posts a comment, or edits `existing`, or posts a new one when `existing` is gone. Returns its id. */
  readonly comment: (
    project: At<R>,
    number: number,
    markdown: string,
    existing: string | null,
  ) => Effect.Effect<string>;
  /**
   * Merges an open pull request whose head contains its base, with a merge commit, if its head is still
   * `pull.sha`. Fails with why it was refused, such as a base that moved. Where it stopped halfway, the base
   * holds the head already, which is `landed`'s.
   */
  readonly land: (project: At<R>, pull: Pull) => Effect.Effect<void, string>;
  /** Has the forge show a pull request merged whose head its base holds already, as a train leaves it. */
  readonly landed: (project: At<R>, pull: Pull) => Effect.Effect<void>;
}

export class Pulls extends Context.Service<Pulls, PullsOf<Repo>>()("calder/controller/Pulls") {}
