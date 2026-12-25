import {
  Action,
  type Base,
  CurrentRun,
  type Files,
  Flake,
  Calder,
  Nix,
  On,
  type Step,
} from "@calder-ci/core";
import { strict } from "@calder-ci/core/Options";
import * as Alchemy from "./Alchemy.ts";
import * as Environments from "./Environments.ts";
import * as Release from "./Release.ts";
import * as Vp from "./Vp.ts";

/** The parts of `.calder/flake.ts` the standard pipeline reads. */
export interface StandardFlake {
  readonly checks: { readonly [name: string]: Flake.FlakeRef<"checks"> };
  /** Without `projectRelease` there is nothing to deploy, and the default branch only runs the checks. */
  readonly packages: {
    readonly projectRelease?: Flake.FlakeRef<"packages">;
    readonly [name: string]: Flake.FlakeRef<"packages"> | undefined;
  };
}

export interface StandardOptions {
  readonly flake: StandardFlake;
  /** Checks beyond the flake's own, such as tasks running the repository's QA. They run on both events. */
  readonly checks?: ReadonlyArray<Step.Step<unknown, unknown, never, any>>;
  /**
   * Vite+'s checks besides `checks` (`Vp.tasks`): `check` runs `vp check` and `test` runs `vp test`. Off
   * unless given, since a repository may run the same in tasks of its own.
   */
  readonly vp?: Vp.TasksOptions;
  /** A URL whose JSON `revision` must report the deployed commit before the deploy counts. */
  readonly readiness?: string;
  /**
   * Systems whose hosts run the release besides the controller's. Each gets a build of
   * `packages.<system>.projectRelease`, `release-<system>`, which Nix sends to a remote builder of it;
   * pull requests build them too, and the promotion gives each host the release of its system. `release`
   * always builds the controller's system, and the promotion deploys it there; listing that system too is
   * allowed but only adds a step that builds the same derivation again.
   */
  readonly releaseSystems?: ReadonlyArray<Step.Platform>;
  /**
   * The Alchemy stack with the release's `Fleet.Placement`: its hostname, secrets and limits on its
   * host. The default branch deploys it before the promotion, so a release starts with them.
   */
  readonly placement?: Alchemy.Stack<unknown>;
  /**
   * Same-repo pull requests also plan the placement (`placement-plan`, `alchemy plan`), so one whose deploy
   * can't work fails before it merges. Off unless set: the plan reads the secrets the placement's deploy
   * reads, so a pull request's run has to get them too.
   */
  readonly planDeploys?: boolean;
  /** Steps that run on the default branch after the release is live, such as app store builds. */
  readonly afterDeploy?: (
    promote: Step.Step<unknown, unknown, Base, {}, { readonly deploy: true }>,
  ) => ReadonlyArray<Step.Any>;
  readonly defaultBranch?: string;
  readonly shared?: Files.Files;
  /**
   * A cron schedule that runs every check on the default branch without reusing anything, for tasks
   * with `each` the check that their keys still cover what their files depend on.
   */
  readonly nightly?: string;
}

const checkStandard = strict<StandardOptions>("Project.standard", {
  flake: true,
  checks: true,
  vp: true,
  readiness: true,
  releaseSystems: true,
  placement: true,
  planDeploys: true,
  afterDeploy: true,
  defaultBranch: true,
  shared: true,
  nightly: true,
});

/**
 * The pipeline every project of the fleet runs: each flake check is a step, plus `checks`; pull
 * requests run them and build the release; the default branch reuses identical results (also from
 * same-repo pull requests) and promotes the release once every check passed.
 */
export const standard = (options: StandardOptions): Calder.Project => {
  checkStandard(options);
  const checks = checksOf(options);
  const branch = options.defaultBranch ?? "main";
  const shared = options.shared === undefined ? {} : { shared: options.shared };

  const nightly =
    options.nightly === undefined ? [] : [On.schedule(options.nightly, { reuse: "none" }, checks)];

  const ref = options.flake.packages.projectRelease;

  if (ref === undefined) {
    return Calder.project({
      ...shared,
      rules: [On.pullRequest(checks), On.push(branch, checks), ...nightly],
    });
  }

  const release = Nix.build(ref, { name: "release" });
  const systems = [...new Set(options.releaseSystems ?? [])];

  const releases = Object.fromEntries(
    systems.map((system) => [
      system,
      Nix.build(Flake.attr(Flake.attrPath(ref, system)), { name: `release-${system}` }),
    ]),
  );

  const place =
    options.placement === undefined
      ? []
      : [Alchemy.deploy(options.placement, { stage: "prod", name: "placement", after: checks })];

  const promote = Action.make(
    "promote",
    { needs: { release, ...releases }, after: [...checks, ...place], grants: { deploy: true } },
    function* ({ release, ...others }) {
      const run = yield* CurrentRun;

      return yield* Release.promote(
        { ...others, [run.system]: release },
        options.readiness === undefined ? {} : { readiness: options.readiness },
      );
    },
  );

  return Calder.project({
    ...shared,
    rules: [
      On.pullRequest([...checks, release, ...Object.values(releases)]),
      ...(options.placement === undefined || options.planDeploys !== true
        ? []
        : [
            On.preview([
              Alchemy.plan(options.placement, { stage: "prod", name: "placement-plan" }),
            ]),
          ]),
      On.push(branch, [promote, ...(options.afterDeploy?.(promote) ?? [])]),
      ...nightly,
    ],
  });
};

export interface AlchemyOptions<A = void> {
  readonly flake: Pick<StandardFlake, "checks">;
  readonly stack: Alchemy.Stack<A>;
  /** Checks beyond the flake's own. They run on pull requests and pushes, and gate every deploy. */
  readonly checks?: ReadonlyArray<Step.Step<unknown, unknown, never, any>>;
  /** As in `standard`: Vite+'s checks, which gate every deploy like `checks`. */
  readonly vp?: Vp.TasksOptions;
  /** The stage the default branch deploys, `prod` by default. */
  readonly production?: string;
  /**
   * Previews of same-repo pull requests at the URL `url` gives from the pull request's number and the
   * stack's `outputs`, removed when the pull request closes.
   */
  readonly previews?: { readonly url: (pr: number, outputs: A) => string };
  readonly defaultBranch?: string;
  readonly shared?: Files.Files;
  /** As in `standard`: a cron schedule that runs every check without reusing anything. */
  readonly nightly?: string;
  /** As in `standard`: same-repo pull requests plan the production stage. */
  readonly planDeploys?: boolean;
}

const checkAlchemy = strict<AlchemyOptions<any>>("Project.alchemy", {
  flake: true,
  stack: true,
  checks: true,
  vp: true,
  production: true,
  previews: true,
  defaultBranch: true,
  shared: true,
  nightly: true,
  planDeploys: true,
});

const checkAlchemyPreviews = strict<NonNullable<AlchemyOptions<any>["previews"]>>(
  "Project.alchemy previews",
  { url: true },
);

/**
 * The pipeline of a project its Alchemy stack deploys: pull requests and pushes run the checks, and
 * the default branch deploys the production stage once they passed. With `previews`, a same-repo pull
 * request deploys a stage of its own after its checks, and closing it removes the stage. A preset of
 * `Environments.project`, which composes environments, previews before checks and readiness.
 */
export const alchemy = <A = void>(options: AlchemyOptions<A>): Calder.Project => {
  checkAlchemy(options);

  if (options.previews !== undefined) checkAlchemyPreviews(options.previews);
  const checks = checksOf(options);
  const branch = options.defaultBranch ?? "main";

  return Environments.project({
    stack: options.stack,
    checks,
    environments: { [options.production ?? "prod"]: { on: { push: branch }, after: checks } },
    defaultBranch: branch,
    ...(options.shared === undefined ? {} : { shared: options.shared }),
    ...(options.nightly === undefined ? {} : { nightly: options.nightly }),
    ...(options.planDeploys === undefined ? {} : { planDeploys: options.planDeploys }),
    // Previews wait for every check in its usual turn, unlike `previews.after`, which gates them.
    ...(options.previews === undefined
      ? {}
      : {
          rules: Environments.preview(
            { stack: options.stack },
            { url: options.previews.url, after: checks },
          ),
        }),
  });
};

/** Each flake check as a build, then `checks`, then Vite+'s. */
const checksOf = (options: Pick<AlchemyOptions<unknown>, "flake" | "checks" | "vp">) => [
  ...Object.entries(options.flake.checks).map(([name, ref]) => Nix.build(ref, { name })),
  ...(options.checks ?? []),
  ...(options.vp === undefined ? [] : Vp.tasks(options.vp)),
];
