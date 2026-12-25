import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";
import { Failure, Result } from "./Calder.ts";
import { strict } from "./Options.ts";
import { make as makeStep, type Step } from "./Step.ts";

/** What a host deploy did: the system the host ran before and the one it runs now, which its probes passed on. */
export class Deployed extends Result<Deployed>("@calder-ci/core")(
  "Deployed",
  {
    host: Schema.String,
    previous: Schema.String,
    current: Schema.String,
    healthy: Schema.Boolean,
    /** Units the switch left failed that no probe names, which don't fail the deploy. */
    failedUnits: Schema.Array(Schema.String),
  },
  { render: "text", label: "deployed" },
) {}

/**
 * A host deploy that didn't leave the host on its system: the switch failed or a probe did, and the host
 * went back to `previous`. `current` is what it runs now, `previous` again unless going back failed too.
 */
export class DeployFailed extends Failure<DeployFailed>("@calder-ci/core")("DeployFailed", {
  host: Schema.String,
  previous: Schema.String,
  current: Schema.String,
  reason: Schema.String,
  /** Whether the host went back to `previous`; false when it never left it or going back failed. */
  rolledBack: Schema.Boolean,
}) {
  override get message() {
    return this.rolledBack
      ? `${this.reason}; ${this.host} went back to ${this.previous}`
      : `${this.reason}; ${this.host} runs ${this.current}`;
  }
}

/** What a promotion did: the generation it made the system the host should run, which its reconciler applies. */
export class Promoted extends Result<Promoted>("@calder-ci/core")(
  "Promoted",
  {
    host: Schema.String,
    generation: Schema.Number,
    system: Schema.String,
  },
  { render: "text", label: "promoted" },
) {}

export interface Options {
  /** The host, by the name its agent deploys it under (`calder agent --deploys <host>`). */
  readonly host: string;
  /** The build of the host's system, such as a NixOS toplevel: its output is what the host switches to. */
  readonly system: Step<string, any, any, any>;
  /**
   * What the host must show after its switch, or it goes back to the system it ran: units that are
   * active (systemd hosts) and URLs that answer 2xx, all within `within` (3 minutes by default). A unit
   * the switch left failed that isn't a probe is reported in the value and fails nothing.
   */
  readonly probes?: {
    readonly units?: ReadonlyArray<string>;
    readonly urls?: ReadonlyArray<string>;
    readonly within?: Duration.Input;
  };
  /** Steps that must pass first, such as the checks. */
  readonly after?: ReadonlyArray<Step.Any>;
  /** Steps that must end first, whatever their outcome. */
  readonly afterEnded?: ReadonlyArray<Step.Any>;
  /** `deploy-<host>` by default. */
  readonly name?: string;
}

const known = {
  host: true,
  system: true,
  probes: true,
  after: true,
  afterEnded: true,
  name: true,
} as const;

const probeOptions = { units: true, urls: true, within: true } as const;

/** The step `Deploy.<fn>` makes, once its options and probes are ones this Calder knows. */
const deployStep = (
  fn: "host" | "promote" | "trial",
  options: Options,
  name: string,
  kind: { readonly trial?: true; readonly promote?: true } = {},
) => {
  strict<Options>(`Deploy.${fn}`, known)(options, name);

  if (options.probes !== undefined)
    strict<NonNullable<Options["probes"]>>(`Deploy.${fn} probes`, probeOptions)(
      options.probes,
      name,
    );

  return makeStep("deploy", name, {
    _tag: "Deploy",
    host: options.host,
    system: options.system,
    probes: {
      units: options.probes?.units ?? [],
      urls: options.probes?.urls ?? [],
      within: Duration.fromInputUnsafe(options.probes?.within ?? "3 minutes"),
    },
    after: options.after ?? [],
    afterEnded: options.afterEnded ?? [],
    ...kind,
  });
};

/**
 * Makes `system` what a host should run, from the default branch: the controller pins the system in the
 * binary cache as `host-<host>`, records it as the host's newest generation, and the step passes. The pin
 * keeps the system past the cache's retention only on a controller that publishes to the cache
 * (`cache.publish`); one that only reads it records the generation all the same. The host's
 * reconciler in the controller then has the agent that deploys `host` apply it, once no other switch of the
 * host runs and whenever that agent is connected, such as after a sleeping host wakes: it realises the system
 * with a garbage collector root, switches through the host's switch command, runs the probes, and goes back
 * to the system it ran when the switch or a probe fails. A host that already runs the system only runs the
 * probes. A newer run's promotion of the same step replaces an older one's, which then promotes nothing, and
 * so does a run whose branch moved on, unless it may still deploy (Task `lease`). Trusted runs of the default branch only.
 */
export const promote = (options: Options): Step<Promoted> =>
  deployStep("promote", options, options.name ?? `deploy-${options.host}`, {
    promote: true,
  }) as Step<Promoted>;

/**
 * `promote`, then waits for the host's reconciler to apply that generation: the step passes with what the
 * host ran before and runs now, or fails when the switch or a probe did and the host went back. It waits
 * while the host's agent is away without waking it, and while another switch of the host runs first. A
 * newer promotion of the host, by any run, ends the wait as skipped while this generation's switch hasn't
 * started; one that started is waited for. A cancelled run's promotion stays the host's until a newer one.
 */
export const host = (options: Options): Step<Deployed, DeployFailed> =>
  deployStep("host", options, options.name ?? `deploy-${options.host}`) as Step<
    Deployed,
    DeployFailed
  >;

export interface TrialOptions extends Omit<Options, "name"> {
  /** `trial-<host>` by default. */
  readonly name?: string;
}

/**
 * Switches a host to a system and probes it like `Deploy.host`, going back when the switch or a probe
 * fails, without making it what the host should run: a drill, such as one that proves a host goes back from
 * a broken system. The controller's reconciler for the host runs it once no other switch of the host runs,
 * under the fence the host already has, and the step waits for it, also while the host is away. A cancelled
 * run's trial that started finishes. Trusted runs of the default branch only.
 */
export const trial = (options: TrialOptions): Step<Deployed, DeployFailed> =>
  deployStep("trial", options, options.name ?? `trial-${options.host}`, { trial: true }) as Step<
    Deployed,
    DeployFailed
  >;
