import { Calder, type Files, On, type Step } from "@calder-ci/core";
import { strict } from "@calder-ci/core/Options";
import type * as Schema from "effect/Schema";
import * as Alchemy from "./Alchemy.ts";

/** What deploys an environment: pushes to a branch, or `calder trigger --inputs` with matching inputs. */
export type Trigger = { readonly push: string } | { readonly manual: Schema.Struct.Fields };

export interface Environment<A> {
  readonly on: Trigger;
  /** Steps that must pass before it deploys, such as the checks. Its artifacts it waits for anyway. */
  readonly after?: ReadonlyArray<Step.Any>;
  /**
   * What its deploy hands the stack besides the project's `artifacts`, and in place of one by the same
   * variable, such as over-the-air updates signed for it alone. Only its deploy builds them: pull
   * requests and its plan don't, so they may need secrets only its trigger's runs get.
   */
  readonly artifacts?: Alchemy.Artifacts;
  /**
   * Steps that run once it is deployed and ready, such as an OTA update or app store builds. They get
   * the step that deployed it, whose value is the stack's outputs, to wait for or read.
   */
  readonly then?: (deployed: Step.Step<A, any, any, any, any>) => ReadonlyArray<Step.Any>;
}

export interface Options<A> {
  /** The stack, whose stages are the environments and the previews `pr-<number>`. */
  readonly stack: Alchemy.Stack<A>;
  /** Checks that pull requests and pushes to `defaultBranch` run. Deploys wait for them only where `after` says so. */
  readonly checks?: ReadonlyArray<Step.Step<unknown, unknown, never, any>>;
  /**
   * What every deploy hands the stack, by environment variable, such as `{ CALDER_BUNDLE: bundle }`. Pull
   * requests build them; a deploy that holds the lease publishes them to the binary cache first.
   */
  readonly artifacts?: Alchemy.Artifacts;
  /**
   * The URL, from the stack's outputs, whose JSON `revision` must report the deployed commit before an
   * environment or a preview counts as ready.
   */
  readonly readiness?: (outputs: A) => string;
  /**
   * A stage `pr-<number>` for each same-repo pull request, deployed once its artifacts are built, so it
   * doesn't wait for the checks unless `after` says so. Calder's comment on the pull request links it at
   * `url` and reports the checks next to it. Closing the pull request destroys the stage.
   */
  readonly previews?: Previews<A>;
  /** Each environment by its stage name, which is what the stack sees as its stage. */
  readonly environments: { readonly [stage: string]: Environment<A> };
  readonly defaultBranch?: string;
  readonly shared?: Files.Files;
  /** A cron schedule that runs every check on the default branch without reusing anything. */
  readonly nightly?: string;
  /**
   * Same-repo pull requests also plan each stage that pushes to the default branch deploy (`plan-<stage>`,
   * `alchemy plan`), so one whose deploy can't work fails before it merges. Off unless set: the plan reads
   * the secrets the stage's deploy reads, so a pull request's run has to get them too.
   */
  readonly planDeploys?: boolean;
  /** More rules of the project, such as a mobile pipeline's. */
  readonly rules?: ReadonlyArray<On.Rule<"pr" | "trusted", any>>;
  /** Files the merge queue regenerates with a command when merges conflict only in them (`Calder.project`). */
  readonly regenerated?: ReadonlyArray<Calder.Regenerated>;
}

export interface Previews<A> {
  readonly url: (pr: number, outputs: A) => string;
  /**
   * Steps the preview waits for, on its critical path: they take the latency lane with it, so keep
   * them few and quick, such as a smoke test of what it deploys.
   */
  readonly after?: ReadonlyArray<Step.Any>;
  /**
   * An exit code with which the stack deploys no preview and that's no failure, such as when the host
   * has no room for another or the pull request changes nothing that deploys. The preview, its link
   * and `then` end as skipped, with the last line the stack printed as the reason, and the run can
   * still pass.
   */
  readonly skipCode?: number;
  /** Steps such as E2E tests against the preview. Like the rest of a pull request's, they may not have grants. */
  readonly then?: (
    deployed: Step.Step<A, any, any, any, any>,
  ) => ReadonlyArray<Step.Step<any, any, any, any>>;
}

/** What `deploy` and `preview` take of `project`'s options. */
export type Deploys<A> = Pick<Options<A>, "stack" | "artifacts" | "readiness">;

const checkDeploys = (fn: string) =>
  strict<Deploys<any>>(fn, { stack: true, artifacts: true, readiness: true });

const checkDeployOptions = checkDeploys("Environments.deploy");

const checkDeployEnvironment = strict<Pick<Environment<any>, "after">>("Environments.deploy", {
  after: true,
});

/** The steps that deploy one environment: `deploy-<stage>`, then `ready-<stage>` when there is a readiness URL. */
export const deploy = <A>(
  options: Deploys<A>,
  stage: string,
  environment: Pick<Environment<A>, "after"> = {},
) => {
  checkDeployOptions(options, stage);
  checkDeployEnvironment(environment, stage);

  const deployed = Alchemy.deploy(options.stack, {
    stage,
    ...(environment.after === undefined ? {} : { after: environment.after }),
    ...(options.artifacts === undefined ? {} : { artifacts: options.artifacts }),
  });

  const ready =
    options.readiness === undefined
      ? undefined
      : Alchemy.ready(deployed, { name: `ready-${stage}`, readiness: options.readiness });

  return { deployed, ready, last: (ready ?? deployed) as Step.Step<A, any, any, any, any> };
};

export interface PreviewOptions<A> extends Pick<Previews<A>, "url" | "then" | "skipCode"> {
  readonly gate?: ReadonlyArray<Step.Any>;
  readonly after?: ReadonlyArray<Step.Any>;
}

const checkPreviewOptions = checkDeploys("Environments.preview");

const checkPreview = strict<PreviewOptions<any>>("Environments.preview", {
  url: true,
  then: true,
  skipCode: true,
  gate: true,
  after: true,
});

/**
 * The rules of the previews: a same-repo pull request deploys stage `pr-<number>` on each update and
 * Calder's comment links it, then closing the pull request destroys the stage. The deploy waits for
 * `gate` on its critical path and for `after` in their usual turn.
 */
export const preview = <A>(options: Deploys<A>, preview: PreviewOptions<A>) => {
  checkPreviewOptions(options);
  checkPreview(preview);

  const [deployed, link] = Alchemy.preview(options.stack, {
    url: preview.url,
    ...(preview.gate === undefined ? {} : { gate: preview.gate }),
    ...(preview.after === undefined ? {} : { after: preview.after }),
    ...(preview.skipCode === undefined ? {} : { skipCode: preview.skipCode }),
    ...(options.artifacts === undefined ? {} : { artifacts: options.artifacts }),
    ...(options.readiness === undefined ? {} : { readiness: options.readiness }),
  });

  return [
    On.preview([
      deployed,
      link,
      ...(preview.then?.(link as Step.Step<A, any, any, any, any>) ?? []),
    ]),
    On.pullRequestClosed([Alchemy.destroy(options.stack)]),
  ];
};

const ruleOf = (trigger: Trigger, targets: ReadonlyArray<Step.Any>) =>
  "push" in trigger
    ? On.push(trigger.push, targets)
    : On.manual({ inputs: trigger.manual }, targets);

const checkProject = strict<Options<any>>("Environments.project", {
  stack: true,
  checks: true,
  artifacts: true,
  readiness: true,
  previews: true,
  environments: true,
  defaultBranch: true,
  shared: true,
  nightly: true,
  planDeploys: true,
  rules: true,
  regenerated: true,
});

const checkPreviews = strict<Previews<any>>("Environments.project previews", {
  url: true,
  after: true,
  skipCode: true,
  then: true,
});

const checkEnvironment = strict<Environment<any>>("Environments.project environment", {
  on: true,
  after: true,
  artifacts: true,
  then: true,
});

/**
 * The pipeline of a project whose Alchemy stack deploys its environments: pull requests run the checks
 * and build the artifacts, same-repo pull requests deploy a preview of their own, and each environment
 * deploys its stage when its trigger fires. Every deploy holds the project's lease, checks on a push
 * that the branch still points at its revision, publishes the artifacts, hands the stack the lease's
 * fencing token, and waits for readiness before the steps after it run.
 */
export const project = <A = void>(options: Options<A>): Calder.Project => {
  checkProject(options);

  if (options.previews !== undefined) checkPreviews(options.previews);

  for (const [stage, environment] of Object.entries(options.environments))
    checkEnvironment(environment, stage);

  const checks = options.checks ?? [];
  const artifacts = Object.values(options.artifacts ?? {});
  const branch = options.defaultBranch ?? "main";

  const deploys: Deploys<A> = {
    stack: options.stack,
    ...(options.artifacts === undefined ? {} : { artifacts: options.artifacts }),
    ...(options.readiness === undefined ? {} : { readiness: options.readiness }),
  };

  const previews =
    options.previews === undefined
      ? []
      : preview(deploys, {
          url: options.previews.url,
          ...(options.previews.after === undefined ? {} : { gate: options.previews.after }),
          ...(options.previews.then === undefined ? {} : { then: options.previews.then }),
          ...(options.previews.skipCode === undefined
            ? {}
            : { skipCode: options.previews.skipCode }),
        });

  const environments = Object.entries(options.environments).map(([name, environment]) => {
    const stage = Alchemy.stageName(name);

    const { deployed, ready, last } = deploy(
      environment.artifacts === undefined
        ? deploys
        : { ...deploys, artifacts: { ...deploys.artifacts, ...environment.artifacts } },
      stage,
      environment.after === undefined ? {} : { after: environment.after },
    );

    return ruleOf(environment.on, [
      deployed,
      ...(ready === undefined ? [] : [ready]),
      ...(environment.then?.(last) ?? []),
    ]);
  });

  const plans =
    options.planDeploys !== true
      ? []
      : Object.entries(options.environments)
          .flatMap(([name, environment]) =>
            "push" in environment.on && On.matchesBranch(environment.on.push, branch)
              ? [
                  Alchemy.plan(options.stack, {
                    stage: Alchemy.stageName(name),
                    ...(options.artifacts === undefined ? {} : { artifacts: options.artifacts }),
                  }),
                ]
              : [],
          )
          .filter((plan) => !namesTarget(options.rules, plan.name));

  return Calder.project({
    ...(options.shared === undefined ? {} : { shared: options.shared }),
    ...(options.regenerated === undefined ? {} : { regenerated: options.regenerated }),
    rules: [
      On.pullRequest([...checks, ...artifacts]),
      ...previews,
      ...(plans.length === 0 ? [] : [On.preview(plans)]),
      On.push(branch, checks),
      ...environments,
      ...(options.nightly === undefined
        ? []
        : [On.schedule(options.nightly, { reuse: "none" }, [...checks, ...artifacts])]),
      ...(options.rules ?? []),
    ],
  });
};

/** Whether a project's own rules already list a step with this name, which a generated one would collide with. */
const namesTarget = (
  rules: ReadonlyArray<On.Rule<"pr" | "trusted", any>> | undefined,
  name: string,
) => (rules ?? []).some((rule) => rule.targets.some((target) => target.name === name));
