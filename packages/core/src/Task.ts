import * as Duration from "effect/Duration";
import type * as Schema from "effect/Schema";
import type { Cmd } from "./Cmd.ts";
import * as Files from "./Files.ts";
import type { FlakeRef } from "./Flake.ts";
import type { TaskFailed } from "./Calder.ts";
import type { ReportSpec } from "./Report.ts";
import type { SecretRef } from "./Secret.ts";
import type { Setup } from "./Setup.ts";
import { strict } from "./Options.ts";
import { make as makeStep, type Platform, type Shard, type Step } from "./Step.ts";

export interface Options<R, O extends { readonly [name: string]: string }, A = void> {
  /** The toolchain: a dev shell of the repository's flake. Without it the task runs with the host's PATH. */
  readonly shell?: FlakeRef<"devShells">;
  /** The setup the workspace starts from, such as installed dependencies. */
  readonly setup?: Setup;
  readonly run: Cmd<R> | ((shard: Shard) => Cmd<R>);
  /**
   * What the task reads. Defaults to the whole repository; with `each`, what every file's key shares,
   * by default the root manifest and lockfiles (add configs and setup files the files run with). The
   * setup's key is part of the task's, so a task with a setup needn't list what the setup reads.
   */
  readonly inputs?: Files.Files;
  /**
   * Files the task checks one by one, such as test files, usually `Files.imports(...)`. Each has its own
   * key, a file that passed with its key doesn't run again, and `run` gets the files a job should
   * check. Needs a `report` that names files, so Calder knows which passed.
   */
  readonly each?: Files.Files;
  /** Steps that must pass first. They don't enter the task's key. */
  readonly after?: ReadonlyArray<Step.Any>;
  /**
   * Steps that must end first, in any state: the task runs whether they passed, were skipped or failed,
   * where `after` would skip or block it. For an order alone, such as a deploy that restarts the
   * controller going last. They don't enter the task's key.
   */
  readonly afterEnded?: ReadonlyArray<Step.Any>;
  /**
   * Steps that must pass first like `after`, on the task's critical path: a deploy gated on them waits
   * for them in the latency lane, such as a preview on a smoke test of what it deploys. Keep them few
   * and quick; checks a deploy only waits for belong in `after`.
   */
  readonly gate?: ReadonlyArray<Step.Any>;
  readonly report?: ReportSpec;
  /** Runs the task as `count` parallel shards. With `split`, each shard gets a share of the files; with `each`, at most `count` jobs run. */
  readonly shards?: { readonly count: number; readonly split?: Files.Files };
  /** Paths the task writes, added to the Nix store by content. Each becomes a step: `task.outputs.name`. */
  readonly outputs?: O;
  /**
   * How long the store keeps the task's outputs after the run that made or reused them, such as `"7 days"` for an
   * app's package of every release. The newest that passed stay however old they are, on each branch that exists. The default branch
   * says so for all of the project's outputs of the task but pull requests', and a pull request only for its own.
   * Without it they stay while a run inside retention names them, and those a later run may reuse for good. A task
   * whose outputs are gone runs again, also in a rerun of a later step, so leave this out of a deploy.
   */
  readonly keepOutputs?: Duration.Input;
  /**
   * A JSON file the task writes, decoded with `schema` once its command passed: the task's value, which
   * `needs` and `cmd` hand to other steps. Only what the schema decodes reaches the journal, and the file
   * itself never enters the store, so it may hold secrets the schema leaves out.
   */
  readonly value?: { readonly path: string; readonly schema: Schema.Decoder<A> };
  /** Environment variables pointing at secret files. Trusted runs only. */
  readonly secrets?: { readonly [env: string]: SecretRef };
  readonly env?: { readonly [env: string]: string };
  readonly platform?: Platform;
  /**
   * `"never"`: the task runs every time, also where its rule reuses results, such as a task that checks
   * the machine rather than the code. The rule's `reuse` still applies to its other steps. A rerun
   * (`calder rerun`) takes its result from the run it repeats where it passed there with the same key and
   * secrets, unless `--force`. `"key"`: the task takes an earlier result with its key also when it runs
   * after an action, which otherwise rules that out: `after` only orders it, and its key covers what it
   * reads, such as a store build that waits for a deploy so its upload never meets an older server.
   * Steps after it still count the action. A task with a `lease` takes a result only from the last run
   * whose step held that lease, so it runs again after one that failed or was cancelled.
   */
  readonly reuse?: "never" | "key";
  /**
   * `false`: the task runs on the controller's host, never on an agent that only takes load off it,
   * such as a task that writes to a directory only that host has. Tasks of another `platform` still
   * run on their platform's agents. `"always"`: it runs on an agent only, never on the controller's
   * host, and waits for one however long, such as a task that needs a toolchain only the agents' hosts
   * provide. As with any task of another `platform`, one whose platform has no agent that takes the run's
   * pool dies; so does a preview rule's task (not one split by `each`), whose secrets stay on the
   * controller's host.
   */
  readonly offload?: false | "always";
  /**
   * Store paths the task deploys, by the environment variable that gets each path, such as
   * `{ CALDER_BUNDLE: bundle }`. The task waits for those steps; holding the lease, it publishes each path
   * to the binary cache first, kept as that variable's release of the step.
   */
  readonly artifacts?: { readonly [env: string]: Step<string, any, any, any> };
  /**
   * `true`: the task holds the deploy lease while its command runs, like `Release.promote`: the project's,
   * in another branch's run the branch's own, or in a pull request's the pull request's, so its previews
   * and their removal take turns.
   * One deploy at a time, and once the same task of a newer run held the lease, this one is skipped
   * instead of running, as is one whose branch moved on, except that a push's run of the default branch
   * may still deploy with the project's lease while no newer revision's run began to. Trusted runs only.
   *
   * A name holds a lease of that name instead, with the same rules, for deploys that neither wait for
   * the project's others nor hold them up, such as an app store build. In a pull request's run it holds
   * the pull request's all the same.
   */
  readonly lease?: true | string;
  /**
   * Hosts a pull request's task may reach over HTTPS on private addresses, such as its preview on a private
   * network: exact names, or `*.example.org` for subdomains. The project's `reach` in the controller's
   * config must cover each. Only a preview rule's task may name them, so a fork's pull request never
   * gets them, and they give no secrets: the task stays in the pull request's sandbox and runs on an agent.
   * Trusted runs reach the network anyway.
   */
  readonly reach?: ReadonlyArray<string>;
  /**
   * An exit code that means the task didn't do its work and that's no failure, such as a deploy to a
   * host that is offline. The step ends as skipped, with the last line the command printed as the reason.
   */
  readonly skipCode?: number;
  /**
   * An exit code that means the task failed in a way no rerun fixes until someone acts, such as a store
   * that refuses a release for a setting in its console. The step fails as any other, but it starts no
   * rerun of the deploy; a rerun that another failed step starts, or `calder rerun`, runs it again.
   */
  readonly noRetryCode?: number;
  /**
   * For a deploy, such as a task with a `lease`: its command runs `calder-pass` just before stopping it
   * stops being harmless, such as before an upload. A superseded run's started deploy finishes, but one
   * with this stops until `calder-pass` asks to go on, once an active run builds its step with another
   * key and none may take its result.
   * From then on it finishes; `calder-pass` fails once the deploy stopped, and the command must then
   * not go on.
   */
  readonly pointOfNoReturn?: boolean;
}

/** What a task with `each` shares by default: the root manifest and lockfiles. */
const dependencyFiles = Files.optional(
  Files.glob(
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "bun.lock",
    "bun.lockb",
    "package-lock.json",
    "yarn.lock",
    ".npmrc",
  ),
);

const check = strict<Options<any, any, any>>("Task.make", {
  shell: true,
  setup: true,
  run: true,
  inputs: true,
  each: true,
  after: true,
  afterEnded: true,
  gate: true,
  report: true,
  shards: true,
  outputs: true,
  keepOutputs: true,
  value: true,
  secrets: true,
  env: true,
  platform: true,
  reuse: true,
  offload: true,
  artifacts: true,
  lease: true,
  reach: true,
  skipCode: true,
  noRetryCode: true,
  pointOfNoReturn: true,
});

const checkShards = strict<NonNullable<Options<any, any, any>["shards"]>>("Task.make shards", {
  count: true,
  split: true,
});

/**
 * A command in a pinned toolchain, run in a persistent workspace of the repository. It is keyed by the
 * git tree ids of its inputs, its setup's key, the toolchain, the command and the values it interpolates.
 */
export const make = <R = never, const O extends { readonly [name: string]: string } = {}, A = void>(
  name: string,
  options: Options<R, O, A>,
): Step<A, TaskFailed, R, O> => {
  check(options, name);

  if (options.shards !== undefined) checkShards(options.shards, name);

  return makeStep("task", name, {
    _tag: "Task",
    shell: options.shell,
    setup: options.setup,
    run: options.run,
    // Every file's key would change with every commit if each one read the whole repository.
    inputs: options.inputs ?? (options.each === undefined ? Files.all() : dependencyFiles),
    each: options.each,
    after: [...(options.after ?? []), ...(options.gate ?? [])],
    gate: options.gate ?? [],
    afterEnded: options.afterEnded ?? [],
    report: options.report,
    shards:
      options.shards === undefined
        ? undefined
        : { count: options.shards.count, split: options.shards.split },
    outputs: options.outputs ?? {},
    keepOutputs:
      // Forever is what they have without a limit, and JSON has no word for it.
      options.keepOutputs === undefined || Duration.toMillis(options.keepOutputs) === Infinity
        ? undefined
        : Duration.toMillis(options.keepOutputs),
    value: options.value,
    secrets: options.secrets ?? {},
    env: options.env ?? {},
    platform: options.platform,
    reuse: options.reuse,
    offload: options.offload,
    lease: options.lease,
    reach: options.reach ?? [],
    artifacts: options.artifacts ?? {},
    skipCode: options.skipCode,
    noRetryCode: options.noRetryCode,
    pointOfNoReturn: options.pointOfNoReturn === true,
  }) as Step<A, TaskFailed, R, O>;
};
