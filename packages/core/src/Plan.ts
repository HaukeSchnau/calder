import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, type Event } from "./Event.ts";
import type { Project } from "./Calder.ts";
import * as Files from "./Files.ts";
import { matchesBranch, type Reuse, type Rule } from "./On.ts";
import { dependencies, isStep, type Kind, type Step, taskSecrets } from "./Step.ts";

export class PlanError extends Schema.TaggedError<PlanError>("@calder-ci/core/PlanError")(
  "PlanError",
  {
    message: Schema.String,
  },
) {}

export interface PlannedStep {
  readonly step: Step.Any;
  readonly name: string;
  readonly kind: Kind;
  /** Steps whose values this one reads. */
  readonly needs: ReadonlyArray<string>;
  /**
   * Steps this one runs after whatever their outcome: those an action reads through `Step.exit`, and a
   * task's `afterEnded`.
   */
  readonly exits: ReadonlyArray<string>;
  /** Steps that must pass first, including the implicit required checks. */
  readonly after: ReadonlyArray<string>;
  /** The required checks among `after`, added because the step has grants. */
  readonly required: ReadonlyArray<string>;
  /** The steps among `after` on this one's critical path: a task's `gate`. */
  readonly gates: ReadonlyArray<string>;
  /** Requested by a rule rather than pulled in by another step. */
  readonly target: boolean;
  /** Downstream of an action, so its result is never reused. */
  readonly neverReuse: boolean;
  /**
   * A step only a preview rule reaches that a same-repo pull request runs as a trusted job: a task that
   * reads secrets, which the run grants, or an action, such as one that waits for the preview's readiness
   * on the private network.
   */
  readonly preview: boolean;
}

export interface Plan {
  readonly trust: "pr" | "trusted";
  readonly reuse: Reuse;
  readonly event: Event;
  /** Topologically ordered: every step comes after what it depends on. */
  readonly steps: ReadonlyArray<PlannedStep>;
  /** Every step the project's rules can reach, by name. */
  readonly universe: ReadonlyMap<string, Step.Any>;
  /** The project's schedules, so the controller knows when to plan the default branch. */
  readonly schedules: ReadonlyArray<string>;
  /** The branches the project's push rules name, so the controller can drop a push to another branch without planning it. */
  readonly pushes: ReadonlyArray<string>;
  readonly get: (step: Step.Any | string) => PlannedStep | undefined;
  readonly runs: (step: Step.Any) => boolean;
  readonly needs: (step: Step.Any) => ReadonlyArray<Step.Any>;
  readonly waitsFor: (step: Step.Any) => ReadonlyArray<Step.Any>;
}

export interface Options {
  /** Pull request filters known to be unchanged. Without a diff every rule runs. */
  readonly unchanged?: ReadonlySet<Files.Files>;
  /** Status contexts that branch protection requires, such as `calder/qa`. */
  readonly requiredChecks?: ReadonlyArray<string>;
  /**
   * "pr" when the controller doesn't trust the run's code, such as a push of a branch a bot pushes, which
   * then runs like a pull request. A pull request or check is "pr" either way.
   */
  readonly trust?: "pr" | "trusted";
}

const fail = (message: string) => PlanError.make({ message });

const matches = (rule: Rule<any, any>, event: Event, options: Options): boolean => {
  const t = rule.trigger;

  switch (event._tag) {
    case "PullRequest":
    case "Check":
      if (t._tag === "Preview") return event._tag === "PullRequest" && event.fork === false;

      return t._tag === "PullRequest" && (t.when === undefined || !options.unchanged?.has(t.when));
    case "PullRequestClosed":
      return t._tag === "PullRequestClosed";
    case "Push":
      return t._tag === "Push" && matchesBranch(t.branch, event.branch);
    case "Schedule":
      return t._tag === "Schedule" && t.cron === event.cron;
    case "Manual":
      return t._tag === "Manual" && Schema.is(Schema.Struct(t.inputs))(event.inputs);
  }
};

const hasGrants = (step: Step.Any) =>
  (step.def._tag === "Action" &&
    (step.def.grants.deploy === true || (step.def.grants.secrets?.length ?? 0) > 0)) ||
  (step.def._tag === "Task" &&
    (taskSecrets(step.def).length > 0 || step.def.lease !== undefined)) ||
  step.def._tag === "Deploy";

/**
 * Hosts a task reaches on private addresses (Task `reach`): a grant only previews give, but one that keeps
 * the task in the pull request's sandbox, so it doesn't make it a trusted job (`preview`).
 */
const reaches = (step: Step.Any) => step.def._tag === "Task" && (step.def.reach?.length ?? 0) > 0;

/** What a preview may hold: a task's secrets, the pull request's own deploy lease, and hosts to reach. */
const previewable = (step: Step.Any) => step.def._tag === "Task";

const sameBuild = (a: Step.Any, b: Step.Any) =>
  a.def._tag === "Build" &&
  b.def._tag === "Build" &&
  a.def.ref.output === b.def.ref.output &&
  a.def.ref.name === b.def.ref.name &&
  a.def.reserve?.agent === b.def.reserve?.agent &&
  a.def.reserve?.memory === b.def.reserve?.memory &&
  a.policies.length === 0 &&
  b.policies.length === 0;

/** Every step reachable from the project's rules, by name. Two different steps with one name are an error. */
export const universe = (project: Project): Effect.Effect<Map<string, Step.Any>, PlanError> =>
  Effect.gen(function* () {
    const byName = new Map<string, Step.Any>();
    const seen = new Set<Step.Any>();

    const visit = (step: Step.Any): PlanError | undefined => {
      if (seen.has(step)) return undefined;
      seen.add(step);
      const existing = byName.get(step.name);

      if (existing !== undefined && existing !== step && !sameBuild(existing, step)) {
        return fail(`two different steps are named "${step.name}"`);
      }

      if (existing === undefined) byName.set(step.name, step);

      for (const dep of dependencies(step)) {
        const error = visit(dep.step);

        if (error) return error;
      }

      return undefined;
    };

    for (const rule of project.rules) {
      if (rule.trigger._tag === "PullRequest" && rule.trigger.when !== undefined) {
        const lists = Files.includeless(rule.trigger.when);

        if (lists.length > 0)
          return yield* fail(
            `On.pullRequest's when has globs that only leave files out, ${lists.map((l) => JSON.stringify(l)).join(", ")}: add one that includes files`,
          );
      }

      for (const target of rule.targets) {
        if (!isStep(target))
          return yield* fail(`a rule lists something that isn't a step: ${String(target)}`);
        const error = visit(target);

        if (error) return yield* error;
      }
    }

    return byName;
  });

/**
 * Resolves which steps an event runs and how they depend on each other. Pure: it never runs user code
 * and reads nothing but the project, so pipelines can be tested with `Calder.plan`.
 */
export const plan = (
  project: Project,
  event: Event,
  options: Options = {},
): Effect.Effect<Plan, PlanError> =>
  Effect.gen(function* () {
    const all = yield* universe(project);
    const canonical = (step: Step.Any) => all.get(step.name) ?? step;

    const rules = project.rules.filter((rule) => matches(rule, event, options));

    const trust: "pr" | "trusted" =
      event._tag === "PullRequest" || event._tag === "Check" || options.trust === "pr"
        ? "pr"
        : "trusted";

    const reuse: Reuse = rules.some((r) => r.reuse === "none")
      ? "none"
      : rules.some((r) => r.reuse === "builds")
        ? "builds"
        : (rules[0]?.reuse ?? (trust === "pr" ? "all" : "builds"));

    if (event._tag === "Manual" && rules.length === 0) {
      return yield* fail(`no manual rule takes the inputs ${JSON.stringify(event.inputs)}`);
    }

    const required = (options.requiredChecks ?? []).map((context) => {
      const name = context.startsWith("calder/") ? context.slice("calder/".length) : undefined;

      return { context, name };
    });

    const planned = new Map<string, PlannedStep>();
    /** Actions and the steps after them, which an earlier result can't stand in for. */
    const ofActions = new Set<string>();
    const order: Array<string> = [];

    const names = (keep: (rule: Rule<any, any>) => boolean) =>
      new Set(rules.filter(keep).flatMap((r) => r.targets.map((t) => canonical(t).name)));

    const previews = names((r) => r.trigger._tag === "Preview");
    const plain = names((r) => r.trigger._tag !== "Preview");
    const targets = new Set([...plain, ...previews]);
    const state = new Map<string, "visiting" | "done">();

    // A step reached from a plain rule is visited as one first, so a preview never vouches for it.
    const visit = (
      input: Step.Any,
      path: ReadonlyArray<string>,
      preview: boolean,
    ): PlanError | undefined => {
      const step = canonical(input);
      const mark = state.get(step.name);

      if (mark === "done") return undefined;

      if (mark === "visiting")
        return fail(`steps depend on each other in a cycle: ${[...path, step.name].join(" → ")}`);
      state.set(step.name, "visiting");

      if (trust === "pr" && (hasGrants(step) || reaches(step)) && !(preview && previewable(step))) {
        const secrets =
          step.def._tag === "Action"
            ? (step.def.grants.secrets ?? [])
            : step.def._tag === "Task"
              ? taskSecrets(step.def)
              : [];

        const named =
          secrets.length > 0
            ? `: the secret${secrets.length === 1 ? "" : "s"} ${secrets.map((n) => `"${n}"`).join(", ")}`
            : step.def._tag === "Task" && reaches(step)
              ? `: it reaches ${step.def.reach!.join(", ")}`
              : "";

        return fail(
          preview
            ? `previews don't run actions with grants, but "${step.name}" is one${named}`
            : event._tag === "PullRequest" || event._tag === "Check"
              ? `pull-request runs don't run steps with grants or secrets, but "${step.name}" has them${named}`
              : `this ${describe(event)} has code Calder doesn't trust, so it runs like a pull request, without steps with grants or secrets, but "${step.name}" has them${named}`,
        );
      }

      const def = step.def;

      if (def._tag === "Setup" && def.run.steps.length > 0) {
        return fail(
          `setup "${step.name}" interpolates other steps; its command can only depend on its inputs`,
        );
      }

      if (def._tag === "Task" && def.each !== undefined && reaches(step)) {
        return fail(
          `"${step.name}" checks files one by one, and such a task can't reach hosts; give the files to one that runs them all`,
        );
      }

      if (
        def._tag === "Task" &&
        def.each !== undefined &&
        (typeof def.run !== "function" || def.report === undefined)
      ) {
        return fail(
          `"${step.name}" checks files one by one, so its run must take the shard's files and it needs a report`,
        );
      }

      if (def._tag === "Task" || def._tag === "Setup") {
        const written =
          def._tag === "Setup" ? [def.inputs] : [def.inputs, def.each, def.shards?.split];

        const lists = written.flatMap((files) =>
          files === undefined ? [] : Files.includeless(files),
        );

        if (lists.length > 0) {
          return fail(
            `"${step.name}" has globs that only leave files out, ${lists.map((l) => JSON.stringify(l)).join(", ")}: add one that includes files`,
          );
        }
      }

      if (
        def._tag === "Task" &&
        def.setup !== undefined &&
        def.setup.def._tag === "Setup" &&
        def.setup.def.platform !== def.platform
      ) {
        return fail(
          `"${step.name}" runs on ${def.platform ?? "the controller's platform"} but its setup "${def.setup.name}" on ${def.setup.def.platform ?? "the controller's platform"}`,
        );
      }

      const deps = dependencies(step).map((d) => ({ ...d, step: canonical(d.step) }));
      const needs = deps.filter((d) => d.via === "needs").map((d) => d.step.name);
      const exits = deps.filter((d) => d.via === "exit").map((d) => d.step.name);
      const after = deps.filter((d) => d.via === "after").map((d) => d.step.name);

      const conflict = after.find((name) => exits.includes(name));

      if (conflict !== undefined) {
        return fail(
          `"${step.name}" waits for "${conflict}" to pass and runs whatever its outcome, which contradict each other`,
        );
      }

      const implicit: Array<string> = [];

      if (trust === "trusted" && step.kind === "action" && hasGrants(step)) {
        for (const r of required) {
          if (r.name === undefined) {
            return fail(
              `branch protection requires "${r.context}", which Calder doesn't report; required checks must be calder/<step>`,
            );
          }

          if (!all.has(r.name)) {
            return fail(
              `branch protection requires "${r.context}", but no step is named "${r.name}"`,
            );
          }

          if (r.name !== step.name && !after.includes(r.name)) implicit.push(r.name);
        }
      }

      for (const name of [...needs, ...exits, ...after, ...implicit]) {
        const error = visit(all.get(name)!, [...path, step.name], preview);

        if (error) return error;
      }

      const upstream = [...needs, ...exits, ...after, ...implicit].map((n) => planned.get(n)!);

      if (step.kind === "action" || upstream.some((p) => ofActions.has(p.name)))
        ofActions.add(step.name);

      // Whether an earlier result still holds: not after an action, unless only `after` orders the step after
      // one and it opts in (Task `reuse: "key"`). Steps after it still count the action.
      const reads =
        def._tag === "Task" && def.reuse === "key"
          ? [...needs, ...exits, ...implicit].map((n) => planned.get(n)!)
          : upstream;

      planned.set(step.name, {
        step,
        name: step.name,
        kind: step.kind,
        needs: unique(needs),
        exits: unique(exits),
        after: unique([...after, ...implicit]),
        required: unique(implicit),
        gates: def._tag === "Task" ? unique(def.gate.map((s) => canonical(s).name)) : [],
        target: targets.has(step.name),
        neverReuse:
          step.kind === "action" || reads.some((p) => ofActions.has(p.name) || p.neverReuse),
        preview: trust === "pr" && preview && (hasGrants(step) || step.kind === "action"),
      });
      state.set(step.name, "done");
      order.push(step.name);

      return undefined;
    };

    for (const [preview, group] of [
      [false, plain],
      [true, previews],
    ] as const) {
      for (const name of group) {
        const error = visit(all.get(name)!, [], preview);

        if (error) return yield* error;
      }
    }

    const steps = order.map((name) => planned.get(name)!);

    const get = (step: Step.Any | string) =>
      planned.get(typeof step === "string" ? step : step.name);

    return {
      trust,
      reuse,
      event,
      steps,
      universe: all,
      schedules: unique(
        project.rules.flatMap((r) => (r.trigger._tag === "Schedule" ? [r.trigger.cron] : [])),
      ),
      pushes: unique(
        project.rules.flatMap((r) => (r.trigger._tag === "Push" ? [r.trigger.branch] : [])),
      ),
      get,
      runs: (step) => planned.has(step.name),
      needs: (step) => (get(step)?.needs ?? []).map((n) => all.get(n)!),
      waitsFor: (step) => (get(step)?.after ?? []).map((n) => all.get(n)!),
    };
  });

const unique = <A>(xs: ReadonlyArray<A>): ReadonlyArray<A> => [...new Set(xs)];
