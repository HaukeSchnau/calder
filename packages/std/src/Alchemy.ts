import {
  Action,
  Cmd,
  cmd,
  CurrentRun,
  type Files,
  type Flake,
  PullRequest,
  Secret,
  type Setup,
  type Step,
  Task,
} from "@calder-ci/core";
import { strict } from "@calder-ci/core/Options";
import type * as Schema from "effect/Schema";
import * as Release from "./Release.ts";

/** How the repository's Alchemy stack deploys. */
export interface Stack<A = void> {
  /** The dev shell with node and pnpm, or bun for `runner: "bun"`, and nix when the stack's build runs it. */
  readonly shell?: Flake.FlakeRef<"devShells">;
  /** The installed dependencies the CLI runs from: `Pnpm.install`, or `Bun.install` with `runner: "bun"`. */
  readonly setup: Setup.Setup;
  /**
   * What starts the CLI: the installed `node_modules/.bin/alchemy` by default, `bun alchemy` with `"bun"`.
   * Not `pnpm exec`, which checks the install again before every command: 8 s of a deploy on srv-2.
   */
  readonly runner?: "pnpm" | "bun";
  /**
   * The project's secret with a dotenv file of the providers' credentials, for `--env-file`. With
   * `ALCHEMY_STATE_STORE_URL` and `ALCHEMY_STATE_STORE_TOKEN`, the workers.dev URL and bearer token of the
   * Cloudflare state store the stack uses, the CLI starts from them instead of fetching the token through a
   * preview Worker, and a deploy reads its `outputs` from the store with one request.
   */
  readonly env: string;
  /**
   * The directory the CLI runs in, relative to the repository root, when the stack and its package
   * aren't at the root. The setup installs that package (`dir` of `Pnpm.install`), and `config` is
   * relative to it.
   */
  readonly dir?: string;
  /** The stack file, when it isn't `alchemy.run.ts`. */
  readonly config?: string;
  /**
   * More of the project's secrets the stack reads, by the environment variable that gets its file's
   * path, such as `{ FLEET_TOKEN_FILE: "placement-token" }` for a `Fleet.Placement`.
   */
  readonly secrets?: { readonly [env: string]: string };
  /**
   * What the stack returns, as the value of its deploys: `name` is the stack's (`Alchemy.Stack(name, ...)`),
   * `schema` decodes its outputs. Outputs the schema leaves out, such as secrets, never reach Calder.
   */
  readonly outputs?: { readonly name: string; readonly schema: Schema.Decoder<A> };
}

const checkStack = strict<Stack<unknown>>("Alchemy stack", {
  shell: true,
  setup: true,
  runner: true,
  env: true,
  dir: true,
  config: true,
  secrets: true,
  outputs: true,
});

/**
 * Store paths a deploy hands the stack, by the environment variable that gets each path, such as
 * `{ CALDER_BUNDLE: bundle }` (`Task`'s `artifacts`). They are the deploy's only inputs from the run, so
 * a deploy waits for them and nothing else unless told to, and it publishes them to the binary cache
 * first, for a host that substitutes them.
 */
export interface Artifacts {
  readonly [env: string]: Step.Step<string, any, any, any>;
}

/**
 * A stage name: one word, since the CLI gets it as an argument, and not `pr-<number>`, the stages of
 * pull requests' previews. A pipeline with another name fails to load, like a `cmd` it can't parse.
 */
export const stageName = (stage: string) => {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(stage)) {
    throw new Error(
      `Alchemy stage "${stage}": use letters, digits, ".", "_" and "-", starting with a letter or digit`,
    );
  }

  if (/^pr-\d+$/.test(stage))
    throw new Error(
      `Alchemy stage "${stage}" is a pull request's preview stage; pick another name`,
    );

  return stage;
};

/** Where a deploy writes the stack's outputs for the task's value; `git clean` removes it before the next task. */
const outputsFile = ".calder-alchemy-outputs.json";

const shellOf = (stack: Stack<unknown>) => ({
  ...(stack.shell === undefined ? {} : { shell: stack.shell }),
  ...(stack.secrets === undefined
    ? {}
    : {
        secrets: Object.fromEntries(
          Object.entries(stack.secrets).map(([env, name]) => [env, Secret.file(name)]),
        ),
      }),
});

const quote = (words: ReadonlyArray<string>) =>
  words.map((word) => `'${word.replaceAll("'", `'\\''`)}'`).join(" ");

/**
 * The script every command runs: in the stack's directory, `alchemy <verb>` of stage `$1` with the env
 * file `$2`, and with `outputs` then the stack's outputs into the file the task's value comes from.
 *
 * Alchemy's CLI keeps the Cloudflare state store's token in a cache it never writes when `CI` is set, so
 * every command fetched it again through a preview Worker. With the store's URL and token in the env file,
 * the script writes that cache into an `ALCHEMY_HOME` of the command's own, since the trusted jobs of every
 * project share HOME; its run log stays in HOME. A cached token the store refuses makes the CLI fetch it
 * as before, and the outputs then come from `alchemy state read`, which prints status lines before them,
 * so the file keeps what starts at the line `{`. The token goes to curl on stdin, never in its arguments.
 */
const script = <A>(stack: Stack<A>, verb: "deploy" | "destroy" | "plan") => {
  const config = stack.config === undefined ? "" : ` --config ${quote([stack.config])}`;
  const outputs = verb === "deploy" ? stack.outputs : undefined;
  const cache = `"$ALCHEMY_HOME"/profiles/default/state-stores`;

  return [
    "set -euo pipefail",
    "root=$PWD",
    ...(stack.dir === undefined ? [] : [`cd ${quote([stack.dir])}`]),
    // Alchemy keeps its daily npm version check in .alchemy, which git clean removes before every task,
    // so each command waited up to 3 s for npm. Remove this once Alchemy keeps that cache elsewhere.
    `if [ -n "\${CI_CACHE_ROOT:-}" ]; then mkdir -p .alchemy && ln -sfn "$CI_CACHE_ROOT/alchemy-version-check.json" .alchemy/version-check.json; fi`,
    // Alchemy decides on its telemetry before it reads the env file.
    "export DO_NOT_TRACK=1",
    `export ALCHEMY_HOME="$(mktemp -d)"`,
    // Agents' workers have no private /tmp, where the task's TMPDIR lasts until the slot's next task.
    `trap 'rm -rf "$ALCHEMY_HOME"' EXIT`,
    `mkdir -p "$HOME/.alchemy/logs" && ln -s "$HOME/.alchemy/logs" "$ALCHEMY_HOME/logs"`,
    `dotenv() { sed -n "s/^$1=//p" "$2"; }`,
    `url=$(dotenv ALCHEMY_STATE_STORE_URL "$2") token=$(dotenv ALCHEMY_STATE_STORE_TOKEN "$2") account=$(dotenv CLOUDFLARE_ACCOUNT_ID "$2")`,
    // The cache holds each store by its Worker's name, the first label of its workers.dev URL.
    `if [ -n "$url" ] && [ -n "$token" ]; then store=\${url#https://} && mkdir -p ${cache} && printf '{"stores":{"%s":{"url":"%s","authToken":"%s","accountId":"%s"}}}' "\${store%%.*}" "$url" "$token" "$account" > ${cache}/cloudflare.json; fi`,
    stack.runner === "bun"
      ? `alchemy() { bun alchemy "$@"; }`
      : `alchemy() { node_modules/.bin/alchemy "$@"; }`,
    // `plan` has no --yes: without it the CLI changes nothing, the state store included.
    `alchemy ${verb}${config} --stage "$1"${verb === "plan" ? "" : " --yes"} --env-file "$2"`,
    ...(outputs === undefined
      ? []
      : [
          `if [ -z "$token" ] || ! printf 'header = "Authorization: Bearer %s"\\n' "$token" | curl -fsS --config - -o "$root"/${outputsFile} "$url"/state/stacks/${quote([outputs.name])}/stages/"$1"/output; then`,
          `  alchemy state read ${quote([`${outputs.name}/`])}"$1"/output${config} --env-file "$2" | sed -n '/^{/,$p' > "$root"/${outputsFile}`,
          "fi",
        ]),
  ].join("\n");
};

/** Literal command text, which splits on whitespace like a template's, or a value interpolated whole. */
type Part = { readonly text: string } | Cmd.Interpolation;

/** A command from literal text and interpolations in order, for commands whose interpolations vary. */
const command = (parts: ReadonlyArray<Part>) => {
  const strings: Array<string> = [""];
  const values: Array<Cmd.Interpolation> = [];

  for (const part of parts) {
    if (typeof part === "object" && "text" in part) strings[strings.length - 1] += part.text;
    else {
      values.push(part);
      strings.push("");
    }
  }

  return cmd(
    Object.assign(strings, { raw: strings }) as unknown as TemplateStringsArray,
    ...values,
  );
};

const run = <A>(stack: Stack<A>, verb: "deploy" | "destroy" | "plan", stage: ReadonlyArray<Part>) =>
  command([
    { text: "bash -c " },
    script(stack, verb),
    { text: " calder-alchemy " },
    ...stage,
    { text: " " },
    Secret.file(stack.env),
  ]);

const valueOf = <A>(stack: Stack<A>) =>
  stack.outputs === undefined ? {} : { value: { path: outputsFile, schema: stack.outputs.schema } };

export interface DeployOptions {
  readonly stage: string;
  /** The step's name, `deploy-<stage>` by default. */
  readonly name?: string;
  readonly after?: ReadonlyArray<Step.Any>;
  readonly artifacts?: Artifacts;
  /**
   * What the stack reads, such as its directory. With them, the deploy is keyed like any task, by these
   * files, its setup, toolchain, command, artifacts and the names of its secrets, not their contents, and
   * a rule that reuses results takes its step's latest result with that key instead of deploying again.
   * Without, it runs every time its rule does. A rule with `reuse: "none"` or `"builds"`, such as an
   * hourly schedule that repairs drift, still runs it every time, and so does a deploy after an action
   * or a step that never reuses.
   */
  readonly inputs?: Files.Files;
}

const checkDeploy = strict<DeployOptions>("Alchemy.deploy", {
  stage: true,
  name: true,
  after: true,
  artifacts: true,
  inputs: true,
});

/**
 * `alchemy deploy --stage <stage>`, holding the project's deploy lease: one deploy at a time, and a
 * run that a newer one replaced doesn't deploy. On a push, it doesn't deploy once the branch moved
 * past its revision. The stack gets the lease's fencing token as `FLEET_FENCE` and the revision as
 * `CALDER_REVISION`. It runs every time its rule does, since Alchemy only changes what differs from its
 * state, unless it names its `inputs`, and except in a rerun of a run where it passed with the same key
 * and secrets and no newer run deployed since (`calder rerun --force` runs it). Its value is the stack's
 * `outputs`.
 */
export const deploy = <A = void>(stack: Stack<A>, options: DeployOptions) => {
  const name = options.name ?? `deploy-${options.stage}`;
  checkStack(stack, name);
  checkDeploy(options, name);

  return Task.make(name, {
    ...shellOf(stack),
    setup: stack.setup,
    after: options.after ?? [],
    lease: true,
    ...(options.inputs === undefined ? { reuse: "never" as const } : { inputs: options.inputs }),
    run: run(stack, "deploy", [{ text: stageName(options.stage) }]),
    ...(options.artifacts === undefined ? {} : { artifacts: options.artifacts }),
    ...valueOf(stack),
  });
};

export interface PlanOptions {
  readonly stage: string;
  readonly name?: string;
  readonly artifacts?: Artifacts;
}

const checkPlan = strict<PlanOptions>("Alchemy.plan", { stage: true, name: true, artifacts: true });

/**
 * `alchemy plan --stage <stage>`: what a deploy of the revision would change, without changing anything,
 * so a pull request whose deploy can't work fails before it merges, such as one whose stack doesn't
 * evaluate or whose provider or state store refuses it. It takes no lease and runs every time. A stack that
 * reads the deploy's `artifacts` while it plans gets them too.
 */
export const plan = <A>(stack: Stack<A>, options: PlanOptions) => {
  const name = options.name ?? `plan-${options.stage}`;
  checkStack(stack, name);
  checkPlan(options, name);

  return Task.make(name, {
    ...shellOf(stack),
    setup: stack.setup,
    reuse: "never",
    run: run(stack, "plan", [{ text: stageName(options.stage) }]),
    ...(options.artifacts === undefined ? {} : { artifacts: options.artifacts }),
  });
};

export interface ReadyOptions<A> {
  readonly name: string;
  readonly readiness: (outputs: A) => string;
}

const checkReady = strict<ReadyOptions<any>>("Alchemy.ready", { name: true, readiness: true });

/**
 * Waits until the URL `readiness` reads from the deploy's outputs reports the run's revision as its
 * JSON `revision`. Its value is the deploy's outputs, so steps after it can read them.
 */
export const ready = <A>(deployed: Step.Step<A, any, any, any, any>, options: ReadyOptions<A>) => {
  checkReady(options, options.name);

  return Action.make(options.name, { needs: { outputs: deployed } }, function* ({ outputs }) {
    const current = yield* CurrentRun;
    yield* Release.awaitReadiness(options.readiness(outputs), current.revision);

    return outputs;
  });
};

export interface PreviewOptions<A> {
  readonly url: (pr: number, outputs: A) => string;
  readonly after?: ReadonlyArray<Step.Any>;
  /** Steps the deploy waits for on its critical path, such as a smoke test of what it deploys (`Task.make`'s `gate`). */
  readonly gate?: ReadonlyArray<Step.Any>;
  readonly artifacts?: Artifacts;
  readonly readiness?: (outputs: A) => string;
  /** `Task`'s `skipCode`: the stack exits with it when it deploys no preview this time. */
  readonly skipCode?: number;
}

const checkPreview = strict<PreviewOptions<any>>("Alchemy.preview", {
  url: true,
  after: true,
  gate: true,
  artifacts: true,
  readiness: true,
  skipCode: true,
});

/**
 * A pull request's own stage, `pr-<number>`, for `On.preview`: deployed on every update, holding the
 * pull request's lease so its deploys take turns, then linked from Calder's comment on the pull request. `url` gets the stack's `outputs` too, such as a preview's
 * URL. With `readiness`, the link waits until the preview reports the pull request's revision.
 */
export const preview = <A = void>(stack: Stack<A>, options: PreviewOptions<A>) => {
  checkStack(stack, "preview");
  checkPreview(options, "preview");

  const upload = Task.make("preview", {
    ...shellOf(stack),
    setup: stack.setup,
    after: options.after ?? [],
    gate: options.gate ?? [],
    lease: true,
    reuse: "never",
    run: run(stack, "deploy", [{ text: "pr-" }, Cmd.pullRequest]),
    ...(options.artifacts === undefined ? {} : { artifacts: options.artifacts }),
    ...(options.skipCode === undefined ? {} : { skipCode: options.skipCode }),
    ...valueOf(stack),
  });

  const link = Action.make("preview-url", { needs: { outputs: upload } }, function* ({ outputs }) {
    const pr = yield* PullRequest;
    const current = yield* CurrentRun;

    if (options.readiness !== undefined)
      yield* Release.awaitReadiness(options.readiness(outputs), current.revision);
    yield* pr.comment(`Preview: ${options.url(pr.number, outputs)}`);

    return outputs;
  });

  return [upload, link] as const;
};

/** Removes a closed pull request's stage, for `On.pullRequestClosed`, holding the pull request's lease like its previews. */
export const destroy = <A>(stack: Stack<A>) => {
  checkStack(stack, "destroy-preview");

  return Task.make("destroy-preview", {
    ...shellOf(stack),
    setup: stack.setup,
    lease: true,
    reuse: "never",
    run: run(stack, "destroy", [{ text: "pr-" }, Cmd.pullRequest]),
  });
};
