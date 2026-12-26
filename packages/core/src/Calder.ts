import * as Schema from "effect/Schema";
import type * as Cause from "effect/Cause";
import type * as Layer from "effect/Layer";
import type { Files } from "./Files.ts";
import type { FlakeRef } from "./Flake.ts";
import type { Rule } from "./On.ts";
import { strict } from "./Options.ts";
import type { Base, PrBase } from "./Services.ts";

export const StorePath = Schema.String.pipe(Schema.brand("@calder-ci/core/StorePath"));

export type StorePath = typeof StorePath.Type;

export const Sha = Schema.String.pipe(Schema.brand("@calder-ci/core/Sha"));

export type Sha = typeof Sha.Type;

declare const ResultBrandId: unique symbol;
declare const FailureBrandId: unique symbol;

export declare namespace Result {
  interface Brand {
    readonly [ResultBrandId]: true;
  }
}

export declare namespace Failure {
  interface Brand {
    readonly [FailureBrandId]: true;
  }
}

/** The typed failures of a step: errors that are `Calder.Failure` instances. Everything else is a defect. */
export type FailureOf<E> = Extract<E, Failure.Brand>;

/** How the UI shows a result. */
export interface Render {
  readonly render: "link" | "text";
  readonly label?: string;
}

export interface Registered {
  readonly schema: Schema.Top;
  readonly render: Render | undefined;
}

/** Result and failure classes by `namespace/tag`, so stored values can be decoded and shown anywhere. */
export const registry = new Map<string, Registered>();

const register = <C>(id: string, schema: C, render?: Render): C => {
  registry.set(id, { schema: schema as Schema.Top, render });

  return schema;
};

/** A Schema class for values an action returns, registered under `namespace/tag`. */
export const Result =
  <Self = never>(namespace: string) =>
  <const Tag extends string, const Fields extends Schema.Struct.Fields>(
    tag: Tag,
    fields: Fields,
    render?: Render,
  ): Schema.Class<Self, Schema.TaggedStruct<Tag, Fields>, Result.Brand> =>
    register(
      `${namespace}/${tag}`,
      Schema.TaggedClass<Self, Result.Brand>(`${namespace}/${tag}`)(tag, fields) as any,
      render,
    );

/** A Schema error class for the typed failures of a step, registered under `namespace/tag`. */
export const Failure =
  <Self = never>(namespace: string) =>
  <const Tag extends string, const Fields extends Schema.Struct.Fields>(
    tag: Tag,
    fields: Fields,
  ): Schema.Class<Self, Schema.TaggedStruct<Tag, Fields>, Cause.YieldableError & Failure.Brand> =>
    register(
      `${namespace}/${tag}`,
      Schema.TaggedError<Self, Failure.Brand>(`${namespace}/${tag}`)(tag, fields) as any,
    );

export class TimedOut extends Failure<TimedOut>("@calder-ci/core")("TimedOut", {
  after: Schema.String,
}) {
  override get message() {
    return `timed out after ${this.after}`;
  }
}

export const TestFailure = Schema.Struct({
  _tag: Schema.Literals(["TestFailed", "TestTimeout"]),
  suite: Schema.String,
  name: Schema.String,
  file: Schema.optional(Schema.String),
  message: Schema.String,
});

export type TestFailure = typeof TestFailure.Type;

const counted = (count: number, what: string) => `${count} ${what}${count === 1 ? "" : "s"}`;

export class TaskFailed extends Failure<TaskFailed>("@calder-ci/core")("TaskFailed", {
  exitCode: Schema.Number,
  failures: Schema.Array(TestFailure),
  /** Test files the run ended before, such as with a browser that crashed. */
  unfinished: Schema.optional(Schema.Array(Schema.String)),
  /** The last line the command printed that says something, which usually says why it failed. */
  lastLine: Schema.optional(Schema.String),
}) {
  override get message() {
    const failing = counted(this.failures.length, "failing test");
    const why = this.lastLine === undefined ? "" : `: ${this.lastLine}`;

    if (this.unfinished !== undefined) {
      const files = `${counted(this.unfinished.length, "test file")} didn't finish${why}`;

      return this.failures.length > 0 ? `${failing}, ${files}` : files;
    }

    return this.failures.length > 0 ? failing : `exited with ${this.exitCode}${why}`;
  }
}

export class BuildFailed extends Failure<BuildFailed>("@calder-ci/core")("BuildFailed", {
  attr: Schema.String,
  drv: Schema.optional(Schema.String),
  /** The dependency that failed to build, when the build failed because of it. */
  failed: Schema.optional(Schema.String),
}) {
  override get message() {
    return this.failed === undefined
      ? `nix build ${this.attr} failed`
      : `nix build ${this.attr} failed: ${this.failed} failed to build`;
  }
}

/**
 * A build that failed because Nix couldn't reach or use a builder or its store, such as a remote builder
 * whose SSH connection dropped, rather than because a derivation failed to build. `cause` says what.
 */
export class Infrastructure extends Failure<Infrastructure>("@calder-ci/core")("Infrastructure", {
  attr: Schema.String,
  drv: Schema.optional(Schema.String),
  cause: Schema.String,
}) {
  override get message() {
    return `nix build ${this.attr} failed: ${this.cause}`;
  }
}

export const ProjectTypeId = "~@calder-ci/core/Project" as const;

export interface Project {
  readonly [ProjectTypeId]: typeof ProjectTypeId;
  readonly shared: Files | undefined;
  readonly layer: Layer.Layer<never, unknown, Base> | undefined;
  readonly rules: ReadonlyArray<Rule<"pr" | "trusted", any>>;
  readonly generated: ReadonlyArray<FlakeRef>;
  readonly regenerated: ReadonlyArray<Regenerated>;
}

/**
 * Files the repository commits but regenerates with a command rather than a flake output, such as the
 * hash of a lock file's dependencies, which only a fetch can tell. `run` is a bash command, run at the
 * root of an export of the merged tree (no `.git`) in a pull-request sandbox, with Nix on its PATH.
 */
export interface Regenerated {
  readonly files: ReadonlyArray<string>;
  readonly run: string;
}

export const isProject = (u: unknown): u is Project =>
  typeof u === "object" && u !== null && ProjectTypeId in u;

export interface ProjectOptions<ROut, E> {
  readonly shared?: Files;
  readonly layer?: Layer.Layer<ROut, E, Base>;
  readonly rules: ReadonlyArray<
    Rule<"pr", PrBase | NoInfer<ROut>> | Rule<"trusted", Base | NoInfer<ROut>>
  >;
  /**
   * Flake outputs that hold the files the repository commits but generates, such as a model's JSON, at
   * their paths in the repository. Every merge the merge queue makes builds them in order, each for the
   * merged commit with the files of those before it, and takes their files, so merging two pull requests
   * that each regenerated them leaves none stale. The base branch's pipeline says them, as the plan of its
   * newest push, schedule or manual run has them.
   */
  readonly generated?: ReadonlyArray<FlakeRef>;
  /**
   * Files that a merge whose only conflicts are in them settles by running their command on the merged
   * tree, conflict markers and all, and taking the files it leaves. A merge without such a conflict runs
   * nothing, and a conflict in any other file still drops the pull request from the merge queue. The base
   * branch's pipeline says them, as it says `generated`.
   */
  readonly regenerated?: ReadonlyArray<Regenerated>;
}

const check = strict<ProjectOptions<any, any>>("Calder.project", {
  shared: true,
  layer: true,
  rules: true,
  generated: true,
  regenerated: true,
});

const checkRegenerated = strict<Regenerated>("Calder.project's regenerated", {
  files: true,
  run: true,
});

/**
 * A project's pipeline. Pull-request rules get `PrBase`, trusted rules get `Base`, and both get what
 * `layer` provides. `NoInfer` keeps the rules from inventing services the layer doesn't provide.
 */
export const project = <ROut = never, E = never>(options: ProjectOptions<ROut, E>): Project => {
  check(options);

  for (const entry of options.regenerated ?? []) checkRegenerated(entry);

  return {
    [ProjectTypeId]: ProjectTypeId,
    shared: options.shared,
    layer: options.layer,
    rules: options.rules,
    generated: options.generated ?? [],
    regenerated: options.regenerated ?? [],
  };
};

export { leavesOut, plan, PlanError, type Plan, type PlannedStep, universe } from "./Plan.ts";
