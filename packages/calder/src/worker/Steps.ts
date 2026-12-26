import {
  Busy,
  Cache,
  Cmd,
  CurrentRun,
  Event,
  Flake,
  Fleet,
  Git,
  Calder,
  PullRequest,
  Rejected,
  Report,
  Secret,
  Step,
} from "@calder-ci/core";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import * as Exec from "#/Exec.ts";
import { sha256 } from "#/Keys.ts";
import * as Publish from "#/Publish.ts";
import { fetchWithin, only } from "#/StorePaths.ts";
import { nixSettings, nixVersion } from "#/NixSettings.ts";
import { link, sdkPath } from "#/Gen.ts";
import type { Job as JobSpec, JobResult, Outcome, Records, RunInfo } from "#/Protocol.ts";
import * as Values from "#/Values.ts";
import { fetching, gitEnv, Job, reconnecting } from "./Client.ts";
import * as BuildFailure from "./BuildFailure.ts";
import * as NixLog from "./NixLog.ts";
import * as Pass from "./Pass.ts";
import * as Policies from "./Policies.ts";
import * as Repo from "./Repo.ts";
import * as Resolve from "./Resolve.ts";
import { paths } from "./Resolve.ts";
import * as Workspace from "./Workspace.ts";

type StepJob = Extract<JobSpec, { readonly _tag: "Step" }>;

const isCalderFailure = (
  error: unknown,
): error is { readonly _tag: string; readonly message: string } =>
  typeof error === "object" &&
  error !== null &&
  [...Calder.registry.values()].some(
    (entry) =>
      error instanceof (entry.schema as unknown as abstract new (...args: never) => unknown),
  );

/** Turns the exit of a step body into what the controller journals. Typed failures stay typed; the rest died. */
const toResult = <A>(
  exit: Exit.Exit<A, unknown>,
  extra: { readonly outputs?: Record<string, string>; readonly key?: string | null } = {},
): JobResult => {
  if (Exit.isSuccess(exit)) {
    return {
      _tag: "Passed",
      value: Values.encode(exit.value),
      outputs: extra.outputs ?? {},
      key: extra.key ?? null,
    };
  }

  const failure = Cause.findErrorOption(exit.cause);

  if (Option.isSome(failure) && isCalderFailure(failure.value)) {
    return {
      _tag: "Failed",
      error: Values.encode(failure.value),
      tag: failure.value._tag,
      message: failure.value.message,
      key: extra.key ?? null,
      outputs: extra.outputs ?? {},
    };
  }

  return { _tag: "Died", message: Cause.pretty(exit.cause) };
};

// Gitea's host runners gave jobs the system profile (curl, ssh, ...) and pipelines rely on it.
export const hostPath = existsSync("/run/current-system/sw/bin")
  ? ":/run/current-system/sw/bin"
  : "";

const env = (
  run: RunInfo,
  step: string,
  extra: Record<string, string> = {},
): Record<string, string | undefined> => ({
  ...process.env,
  PATH: `${process.env.PATH ?? ""}${hostPath}`,
  CI: "true",
  CALDER: "1",
  CALDER_RUN: run.id,
  CALDER_PROJECT: run.project,
  CALDER_STEP: step,
  CALDER_REVISION: run.revision,
  CI_PROJECT_ID: run.project,
  NIX_CONFIG: "experimental-features = nix-command flakes",
  ...extra,
});

// ---------------------------------------------------------------------------------------------- build

/** How many of a failed dependency's last log lines a build repeats at its end, as many as Nix's default `log-lines`. */
const tailLines = 25;

export const build = (job: StepJob, step: Step.Any, attr: string) =>
  Effect.gen(function* () {
    const self = yield* Job;
    const { emit, log, remote } = self;
    // The controller sends a build only once it has its derivation (Runs.ts `evaluation`).
    const drv = job.derivation;

    if (drv === null)
      return { _tag: "Died", message: `${attr} has no derivation to build` } satisfies JobResult;

    if (remote !== null) {
      const missing = yield* derivationHere(self, drv);

      if (missing !== null) return missing;
    }

    yield* log("calder", `nix build ${attr}`);
    const ref = `${drv}^*`;
    let lost = false;

    const attempt = Effect.gen(function* () {
      const out: Array<string> = [];
      const parse = NixLog.parser();
      /** What Nix said, which says whether it failed for an infrastructure reason. */
      const said: Array<string> = [];
      /** The last lines of each derivation's build log. */
      const tails = new Map<string, Array<string>>();

      const exitCode = yield* Exec.stream(
        [
          "nix",
          "build",
          "--no-link",
          "--print-out-paths",
          "--log-format",
          "internal-json",
          "-L",
          "--",
          ref,
        ],
        { env: env(job.run, step.name) },
        (stream, line) =>
          Effect.gen(function* () {
            if (stream === "stdout") {
              out.push(line.trim());

              return;
            }

            if (line.includes("failed to obtain derivation of") && line.includes(drv)) lost = true;

            for (const msg of parse(line, Date.now())) {
              if (msg._tag === "Activity")
                yield* emit({ _tag: "Activity", activity: msg.activity });
              else {
                // A build's own output, such as a test's "Broken pipe", says nothing about Nix's builders.
                if (msg.buildLog !== true) said.push(msg.text);
                else if (msg.drv !== undefined) {
                  const tail = tails.get(msg.drv) ?? [];
                  tail.push(msg.text);

                  if (tail.length > tailLines) tail.shift();
                  tails.set(msg.drv, tail);
                }

                yield* log(msg.error ? "stderr" : "stdout", msg.text);
              }
            }
          }),
      );

      if (exitCode !== 0) {
        const cause = BuildFailure.infrastructure(said);

        if (cause !== null) return yield* Calder.Infrastructure.make({ attr, drv, cause });
        const failed = BuildFailure.failedDerivation(said);

        // Nix says why a dependency failed long before the end of the log, where every derivation that
        // needs it says only that a dependency failed, so the step's excerpt would show just that.
        if (failed === null || failed === drv) return yield* Calder.BuildFailed.make({ attr, drv });
        // What Nix said of it, such as a fixed-output derivation's expected and actual hashes.
        const why = said.filter((line) => line.includes(`'${failed}'`));

        // Nix gives the last lines itself for a local build.
        const tail = why.some((line) => /last \d+ log lines:/i.test(line))
          ? []
          : (tails.get(failed) ?? []);

        yield* log("calder", `${failed} failed to build:`);

        for (const line of why) yield* log("calder", line);

        if (tail.length > 0) yield* log("calder", `the last ${tail.length} lines of its log:`);

        for (const line of tail) yield* log("calder", `> ${line}`);

        return yield* Calder.BuildFailed.make({ attr, drv, failed });
      }

      return out.find((l) => l.startsWith("/nix/store/")) as Calder.StorePath;
    });

    // The controller roots a run's derivations once its plan or evaluation has them (Runs.ts
    // `rootDerivations`), so this is for a derivation the store lost anyway: one evaluated before the
    // controller rooted it, or one whose root couldn't be made. Evaluating the attribute again writes it back.
    // An agent's worker evaluates nothing: a derivation its store lost again stays an infrastructure failure,
    // which the controller builds itself.
    const again = Effect.catchIf(
      attempt,
      () => lost && remote === null,
      () =>
        Effect.gen(function* () {
          lost = false;
          yield* log("calder", `the store lost ${drv}, so ${attr} is evaluated again`);

          const evaluated = yield* Exec.run(
            ["nix", "eval", "--raw", `${job.run.flake}#${attr}.drvPath`],
            { env: env(job.run, step.name) },
          ).pipe(
            Effect.map((out) => out.trim()),
            Effect.orElseSucceed(() => null),
          );

          // Evaluating again won't give it back either, so trying again would only repeat this: no
          // infrastructure failure.
          if (evaluated !== drv) {
            yield* log(
              "calder",
              evaluated === null
                ? `evaluating ${attr} again failed`
                : `${attr} evaluates to ${evaluated} now, not ${drv}`,
            );

            return yield* Calder.BuildFailed.make({ attr, drv });
          }

          return yield* attempt;
        }),
    );

    const exit = yield* Effect.exit(Policies.apply(again, step.policies));
    const result = toResult(exit, { key: drv });

    if (remote === null) return result;

    // What kept this host's Nix from building, rather than the build itself, such as a feature none of its
    // builders has, ends the job without a build result, and the controller builds it itself.
    if (result._tag === "Failed" && result.tag === "Infrastructure")
      return { _tag: "Died", message: `on this agent: ${result.message}` } satisfies JobResult;

    if (result._tag !== "Passed") return result;

    return yield* published(self, drv, result);
  });

/**
 * On an agent: makes sure this host's store has the derivation to build, which the controller's plan or an
 * agent's evaluation made in the controller's store. One it lacks the controller puts into the binary cache
 * (`cacheDerivation`), with its closure, and Nix substitutes it from there: `nix build` of a derivation's own
 * path fetches the derivation and builds nothing. Returns the job's result when that failed, or null.
 */
const derivationHere = (self: Job["Service"], drv: string) =>
  Effect.gen(function* () {
    if ((yield* Exec.exec(["nix-store", "--check-validity", ...only([drv])])).exitCode === 0)
      return null;
    yield* self.log(
      "calder",
      `this host's store lacks ${drv}, so it comes from the binary cache, which the controller puts it in`,
    );
    const started = Date.now();
    const seconds = () => Math.round((Date.now() - started) / 1000);

    const asked = yield* reconnecting(
      self.client.cacheDerivation({ job: self.id, token: self.token }),
    ).pipe(Effect.exit);

    if (Exit.isFailure(asked))
      return {
        _tag: "Died",
        message: `the controller couldn't put ${drv} in the binary cache: ${Cause.pretty(asked.cause).split("\n")[0]}`,
      } satisfies JobResult;

    const fetched = yield* Exec.exec([
      "nix",
      "--extra-experimental-features",
      "nix-command",
      "build",
      "--no-link",
      "--",
      drv,
    ]);

    if (fetched.exitCode !== 0)
      return {
        _tag: "Died",
        message: `this host couldn't fetch ${drv} from the binary cache: ${fetched.stderr.trim().split("\n").at(-1) ?? `exit code ${fetched.exitCode}`}`,
      } satisfies JobResult;

    yield* self.log("calder", `fetched it in ${seconds()} s`);

    return null;
  });

/**
 * On an agent: puts a passed build's outputs into the binary cache, which every later step reads them from,
 * and passes once it serves them. The agent's host publishes them (`calder agent --publish`): a worker the
 * agent started runs its command itself, one in a unit asks the agent to (ControllerProxy `serve`). A publish
 * that failed ends the job without a result, and the controller builds it itself.
 */
const published = (
  self: Job["Service"],
  drv: string,
  result: Extract<JobResult, { readonly _tag: "Passed" }>,
) =>
  Effect.gen(function* () {
    const remote = self.remote!;

    const answer: Publish.Published =
      remote.publish !== undefined
        ? yield* Publish.outputs(remote.publish, drv)
        : remote.bridged === true
          ? yield* Effect.tryPromise(() =>
              fetch(`${remote.url}/publish`, {
                method: "POST",
                // Bun aborts a fetch idle for 5 to 6 minutes (its 300 s default, swept once a minute), and the agent answers once the cache serves the outputs.
                timeout: false,
              }).then(async (response) => {
                const body = (await response.json().catch(() => null)) as {
                  readonly ok?: unknown;
                  readonly message?: unknown;
                } | null;

                return {
                  ok: response.ok && body?.ok === true,
                  message:
                    typeof body?.message === "string"
                      ? body.message
                      : `the agent answered ${response.status}`,
                };
              }),
            ).pipe(
              Effect.catch((error) =>
                Effect.succeed({
                  ok: false,
                  message: `the agent couldn't be asked: ${error.message}`,
                }),
              ),
            )
          : { ok: false, message: "this agent publishes nothing (calder agent --publish)" };

    if (!answer.ok)
      return {
        _tag: "Died",
        message: `publishing the outputs to the binary cache failed: ${answer.message}`,
      } satisfies JobResult;

    yield* self.log("calder", answer.message);

    return result;
  });

/** What the evaluation may hold: what the controller gave it on its agent, else its unit's limit. */
const given = (what: NonNullable<StepJob["evaluate"]>) =>
  Resolve.jobMemory(undefined, undefined, what.memory?.toString());

/**
 * The builds a plan left unevaluated, evaluated in the same shards as a plan,
 * recording what they read for the plans after them. The job fails only where Nix does,
 * such as for a flake that doesn't load; each build then evaluates its own attribute.
 */
export const evaluate = (job: StepJob, what: NonNullable<StepJob["evaluate"]>) =>
  Effect.gen(function* () {
    const { log } = yield* Job;
    const say = (text: string) => log("calder", text);

    // This worker drops its roots of the derivations once it stops, which a push still copying would need.
    if (!(yield* pushesHoldRoots))
      return {
        _tag: "Died",
        message:
          "this worker's agent is older than it and holds no roots of what it pushes, so the controller evaluates these builds",
      } satisfies JobResult;
    const repo = yield* Repo.make(job.run.mirror, job.run.revision);
    const recorder = yield* Resolve.recorder(job.run, repo);
    const attrs = [...new Set(what.builds.map((b) => b.attr))];
    yield* say(
      `evaluating the ${attrs.length} builds the plan left for when the first of them runs`,
    );

    if ((yield* Job).remote !== null)
      yield* say(
        contextNote(yield* nixSettings.pipe(Effect.orElseSucceed(() => null)), what.controller),
      );

    const stream = yield* streaming(what);

    const evaluated = yield* Resolve.derivations(
      job.run,
      attrs,
      evaluationCache((yield* Job).remote, job.run.trust),
      say,
      given(what),
      { recorder },
    ).pipe(
      Effect.provideService(Resolve.Reported, stream.reported),
      // Loading the flake alone outgrew the memory: so would every build's.
      Effect.catchTags({
        TooLarge: (e) =>
          Effect.succeed({
            derivations: new Map(),
            errors: new Map(),
            tooLarge: new Map(attrs.map((a) => [a, e])),
          } as Resolve.Evaluated),
      }),
    );

    const early = yield* stream.drained;
    const derivation = (attr: string) => evaluated.derivations.get(attr) ?? null;

    const uses = yield* Resolve.buildEdges(
      [
        ...what.planned,
        ...what.builds.flatMap((b) =>
          derivation(b.attr) === null ? [] : [{ name: b.name, drv: derivation(b.attr)!.drv }],
        ),
      ],
      stream.graph,
    );

    const result = {
      _tag: "Evaluated",
      derivations: Object.fromEntries(what.builds.map((b) => [b.name, derivation(b.attr)])),
      tooLarge: Object.fromEntries(
        what.builds.flatMap((b) => {
          const e = evaluated.tooLarge.get(b.attr);

          return e === undefined ? [] : [[b.name, e.message]];
        }),
      ),
      uses: Object.fromEntries(uses),
      errors: Object.fromEntries(
        what.builds.flatMap((b) => {
          const error = evaluated.errors.get(b.attr);

          return error === undefined ? [] : [[b.name, error]];
        }),
      ),
      ...(evaluated.recorded === undefined ? {} : { recorded: evaluated.recorded }),
      ...(evaluated.peak === undefined || evaluated.peak === 0
        ? {}
        : { peak: evaluated.peak + process.memoryUsage().rss }),
    } satisfies JobResult;

    return yield* pushed(result, early);
  }).pipe(
    Effect.scoped,
    Effect.catchTags({
      Unrooted: (e) => Effect.succeed({ _tag: "Died", message: e.message } satisfies JobResult),
    }),
    withDerivationRoots,
  );

/**
 * Whether a push holds roots of what it copies until its copy ended: this worker's own copy does, as its
 * child, and an agent's does where the agent says so (ControllerProxy `serve`).
 */
const pushesHoldRoots = Effect.gen(function* () {
  const { remote } = yield* Job;

  if (remote === null || remote.store !== undefined || remote.bridged !== true) return true;

  return yield* Effect.promise(() =>
    fetch(`${remote.url}/push`).then(
      (response) => response.ok,
      () => false,
    ),
  );
});

/**
 * Hands the controller each build's derivation as the evaluation gets it (WorkerRpcs `evaluated`), so the
 * build goes on before the evaluation ends, pushed to the controller's store first (`push`). One batch at
 * a time, the next with what came meanwhile: a push costs seconds whatever it sends. A failed push or
 * report, or a controller that doesn't know the call, ends it: the result names every build, and the push
 * at the end sends what this didn't.
 */
const streaming = (what: NonNullable<StepJob["evaluate"]>) =>
  Effect.gen(function* () {
    const self = yield* Job;
    const landed = yield* Queue.unbounded<readonly [string, Resolve.Derivation] | "ended">();
    /** Derivations it pushed that the controller holds roots of, and the references it found uses from. */
    const pushed = new Set<string>();
    const graph = new Map<string, ReadonlyArray<string>>();
    const known = [...what.planned];
    /** The derivations it reported, by build: an edge to one names it again (Runs `applyEvaluated`). */
    const given = new Map<string, Resolve.Derivation>();

    const batch = (some: ReadonlyArray<readonly [string, Resolve.Derivation]>) =>
      Effect.gen(function* () {
        const started = Date.now();

        const builds = some.flatMap(([attr, d]) =>
          what.builds.flatMap((b) => (b.attr === attr ? [{ name: b.name, derivation: d }] : [])),
        );

        const drvs = [...new Set(builds.map((b) => b.derivation.drv))];
        const sent = yield* push(drvs);

        if (!sent.ok) return yield* Effect.fail(`pushing them failed: ${sent.message}`);
        known.push(...builds.map((b) => ({ name: b.name, drv: b.derivation.drv })));
        builds.forEach((b) => given.set(b.name, b.derivation));
        const uses = yield* Resolve.buildEdges(known, graph);
        const used = builds.flatMap((b) => uses.get(b.name) ?? []);

        const held = yield* reconnecting(
          self.client.evaluated({
            job: self.id,
            token: self.token,
            derivations: Object.fromEntries([
              ...used.flatMap((n) => (given.has(n) ? [[n, given.get(n)!] as const] : [])),
              ...builds.map((b) => [b.name, b.derivation] as const),
            ]),
            uses: Object.fromEntries(
              builds.flatMap((b) => (uses.has(b.name) ? [[b.name, uses.get(b.name)!]] : [])),
            ),
          }),
        );

        // The push at the end sends again what the controller holds no root of.
        for (const d of held) pushed.add(d);

        yield* self.log(
          "calder",
          `reported the derivations of ${builds.length} builds, such as ${builds[0]?.name}, in ${Math.round((Date.now() - started) / 1000)} s`,
        );
      });

    const reporting = yield* Effect.gen(function* () {
      while (true) {
        const some = yield* Queue.takeAll(landed);
        const builds = some.filter((x) => x !== "ended");

        if (builds.length > 0) yield* batch(builds);

        if (builds.length < some.length) return;
      }
    }).pipe(
      Effect.catchCause((cause) =>
        self.log(
          "calder",
          `the derivations go to the controller only once the evaluation ends: ${Cause.pretty(cause).split("\n")[0]}`,
        ),
      ),
      Effect.forkScoped,
    );

    return {
      reported: (attr: string, d: Resolve.Derivation) =>
        Queue.offer(landed, [attr, d]).pipe(Effect.asVoid),
      /** Ends it once it reported what the evaluation got, with the derivations the controller holds. */
      drained: Queue.offer(landed, "ended").pipe(
        Effect.andThen(Fiber.join(reporting)),
        Effect.as(pushed as ReadonlySet<string>),
      ),
      graph,
    };
  });

const withDerivationRoots = <A, E, R>(evaluation: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const { id, remote } = yield* Job;

    if (remote === null) return yield* evaluation;
    const dir = join(remote.workspaces, ".derivations", id);

    return yield* evaluation.pipe(
      Effect.provideService(Resolve.DerivationRoots, dir),
      Effect.ensuring(Effect.sync(() => rmSync(dir, { recursive: true, force: true }))),
    );
  });

/**
 * The audit's evaluation (`evaluate.audit`, Resolve.ts `audit`): the records it contradicts and those it
 * couldn't check, with nothing pushed, since the controller compares derivations and builds none of them.
 * A worker whose Nix settings differ from those the records were picked under (`controller`), such as an
 * agent's or one after the host switched Nix, checks none: its derivations could differ from
 * what the records hold, and every record it contradicts is dropped.
 */
export const audit = (job: StepJob, what: NonNullable<StepJob["evaluate"]>, held: Records) =>
  Effect.gen(function* () {
    const { log } = yield* Job;
    const say = (text: string) => log("calder", text);
    const mine = yield* nixSettings.pipe(Effect.orElseSucceed(() => null));

    // An import-from-derivation setting Nix didn't say ("?") may be either.
    if (
      mine === null ||
      what.controller === undefined ||
      mine.ifd === "?" ||
      mine.features === "?" ||
      differs(mine, what.controller)
    )
      return {
        _tag: "Died",
        message: `this worker checks no records, since its Nix settings may not be those they were picked under: ${contextNote(mine, what.controller)}`,
      } satisfies JobResult;

    const repo = yield* Repo.make(job.run.mirror, job.run.revision);
    yield* say(`checking ${held.evaluations.length} footprint records against a fresh evaluation`);
    const { mismatches, unchecked } = yield* Resolve.audit(job.run, repo, held, say, given(what));

    return {
      _tag: "Evaluated",
      derivations: {},
      tooLarge: {},
      uses: {},
      mismatches,
      unchecked,
    } satisfies JobResult;
  });

interface Settings {
  readonly nix: string;
  readonly ifd: string;
  readonly config: string;
  readonly features?: string | undefined;
}

/** Whether two hosts' Nix settings (`nixSettings`) evaluate differently. */
const differs = (a: Settings, b: Settings) =>
  a.nix !== b.nix || a.ifd !== b.ifd || a.config !== b.config || a.features !== b.features;

/**
 * What an agent's evaluation log says about its Nix: the version, import-from-derivation setting and
 * `NIX_CONFIG` hash it evaluates with, and a warning when they differ from the controller's, under which trusted runs' plans
 * look for records. Then the default branch's run after a merge evaluates again what the pull request did.
 */
export const contextNote = (agent: Settings | null, controller: Settings | undefined) => {
  if (agent === null) return "could not read this agent's Nix version";

  const describe = (s: typeof agent) =>
    `${s.nix}, allow-import-from-derivation ${s.ifd}, NIX_CONFIG ${s.config}${s.features === undefined ? "" : `, features ${s.features || "none"}`}`;

  const mine = `this agent evaluates with ${describe(agent)}`;

  if (controller === undefined || !differs(agent, controller)) return mine;

  return (
    `${mine}; warning: the controller has ${describe(controller)}, ` +
    "so its runs can't take what this evaluation records and evaluate these builds again"
  );
};

/**
 * Where an evaluation caches what attributes evaluated to. On an agent, pull requests' and trusted runs'
 * evaluations of one revision read the same mirror, so each trust keeps its own cache: a trusted run
 * would otherwise take what a pull request's evaluation put there without checking it. Local workers
 * of each pool run as their own user, with a home of their own (Resolve.ts `localCache`).
 */
export const evaluationCache = (
  remote: { readonly workspaces: string } | null,
  trust: RunInfo["trust"],
) => (remote === null ? Resolve.localCache(trust) : join(remote.workspaces, ".cache", trust));

/**
 * On an agent: pushes the derivations an evaluation got, with what they depend on, to the controller's
 * store, whose builds realise them, but those `already` pushed as they came (`streaming`).
 */
export const pushed = (
  result: Extract<JobResult, { _tag: "Evaluated" }>,
  already: ReadonlySet<string> = new Set(),
) =>
  Effect.gen(function* () {
    const { log } = yield* Job;

    const drvs = [
      ...new Set(Object.values(result.derivations).flatMap((d) => (d === null ? [] : [d.drv]))),
    ].filter((d) => !already.has(d));

    if (drvs.length === 0) return result as JobResult;
    const sent = yield* push(drvs);

    if (!sent.ok)
      return {
        _tag: "Died",
        message: `pushing the derivations to the controller's store failed: ${sent.message}`,
      } satisfies JobResult;

    if (sent.said !== null)
      yield* log(
        "calder",
        `pushed the derivations of ${drvs.length} builds to the controller's store${sent.said}`,
      );

    return result;
  });

/**
 * On an agent: pushes derivations, with what they depend on, to the controller's store. Pushing computes
 * the closure here and sends only what the controller lacks: 8 s for infra's 25 builds when it lacks
 * nothing, 322 s for their whole 51k-path closure. Pulling from the controller asked for each path in
 * turn and copied nothing in 12 minutes. A worker in a unit asks its agent to push them (ControllerProxy
 * `serve`'s `push`), which holds the store's key. Here the controller's store is this host's.
 */
const push = (drvs: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { remote } = yield* Job;

    if (remote === null || drvs.length === 0) return { ok: true, said: null } as const;

    if (remote.store === undefined && remote.bridged === true) {
      // The agent holds roots of what it copies until its copy ended (Agent `push`), so this host's may go
      // whenever this stops. An older agent holds none, and gets no push (`evaluate`).
      const asked = yield* Effect.promise(() =>
        fetch(`${remote.url}/push`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ drvs }),
          // Bun aborts a fetch idle for 5 to 6 minutes (its 300 s default, swept once a minute), and the agent answers once the copy ended.
          timeout: false,
        })
          .then(async (response) => {
            const body = (await response.json().catch(() => null)) as {
              readonly ok?: unknown;
              readonly message?: unknown;
            } | null;

            return {
              ok: response.ok && body?.ok === true,
              message:
                typeof body?.message === "string"
                  ? body.message
                  : `the agent answered ${response.status}`,
            };
          })
          .catch((error: unknown) => ({
            ok: false,
            message: `the agent couldn't be asked: ${error instanceof Error ? error.message : String(error)}`,
          })),
      );

      return asked.ok
        ? ({ ok: true, said: `: ${asked.message}` } as const)
        : ({ ok: false, message: asked.message } as const);
    }

    if (remote.store === undefined)
      return {
        ok: false,
        message: "this agent has no store to push derivations to (calder agent --evaluation-store)",
      } as const;

    const started = Date.now();

    const copy = yield* Exec.exec([
      "nix",
      "--extra-experimental-features",
      "nix-command",
      "copy",
      "--derivation",
      "--to",
      remote.store,
      "--",
      ...only(drvs),
    ]);

    return copy.exitCode === 0
      ? ({ ok: true, said: ` in ${Math.round((Date.now() - started) / 1000)} s` } as const)
      : ({ ok: false, message: copy.stderr.trim().split("\n").slice(-3).join(" ") } as const);
  });

// ----------------------------------------------------------------------------------------------- task

// Tasks without a setup still read the repository's `.ci/` (preserve, environment, setup), the Gitea
// runners' contract. Remove this once no branch carries `.ci/`.
const preserved = (workspace: string): ReadonlyArray<string> => {
  const file = join(workspace, ".ci/preserve");

  if (!existsSync(file)) return [];

  return readFileSync(file, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
};

/**
 * Checks out the revision in the slot's checkout and removes everything `keep` doesn't name, or, when
 * what to keep couldn't be read, nothing.
 */
const checkout = (job: StepJob, src: string, keep: Exit.Exit<ReadonlyArray<string>, unknown>) =>
  Effect.gen(function* () {
    const self = yield* Job;
    const { log } = self;

    const git = (args: ReadonlyArray<string>) =>
      Exec.run(["git", "-C", src, ...args], { env: { ...process.env, ...gitEnv(self) } });

    if (!existsSync(join(src, ".git"))) yield* git(["init", "-q"]);

    // The locks a git killed in an earlier job on this slot left, such as by the OOM killer. The slot is
    // this job's alone, and an earlier job's processes ended with its unit (KillMode=control-group).
    const unlock = Repo.unlock(join(src, ".git")).pipe(
      Effect.flatMap((removed) =>
        removed.length === 0
          ? Effect.void
          : log("calder", `removed ${removed.join(", ")}, which a killed git left`),
      ),
    );

    yield* unlock;
    const started = Date.now();
    yield* git(["remote", "add", "origin", job.run.mirror]).pipe(
      Effect.catch(() => git(["remote", "set-url", "origin", job.run.mirror])),
    );

    if (self.remote === null) {
      // A local worker reads the mirror's objects in place, history included. A shallow fetch from it
      // packed the whole tree again every time: half a minute and 100 MB per t3code checkout. The
      // mirror never collects garbage, so what a slot read stays readable.
      writeFileSync(
        join(src, ".git", "objects", "info", "alternates"),
        `${join(job.run.mirror, "objects")}\n`,
      );
      rmSync(join(src, ".git", "shallow"), { force: true });
    } else {
      // Over a slow link the fetch is most of a checkout, and the slot often has the revision already.
      const has = yield* git(["cat-file", "-e", `${job.run.revision}^{commit}`]).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );

      if (!has)
        // A fetch that was killed left its locks, which the next attempt would fail on.
        yield* fetching(
          self.remote,
          git(["fetch", "-q", "--no-tags", "--depth=1", "origin", job.run.revision]).pipe(
            Effect.tapError(() => unlock),
          ),
        );
    }

    yield* git([
      "-c",
      "advice.detachedHead=false",
      "checkout",
      "-q",
      "-f",
      "--detach",
      job.run.revision,
    ]);

    if (Exit.isSuccess(keep))
      yield* git(["clean", "-q", "-ffdx", ...keep.value.flatMap((p) => ["-e", p])]);
    else
      yield* log(
        "calder",
        `kept what earlier jobs left in the checkout: ${Cause.pretty(keep.cause)}`,
      );

    // What `calder gen` sets up locally, so the repository's own tools (type-aware lint) resolve ci.ts too.
    if (existsSync(join(src, ".calder"))) link(join(src, ".calder", "node_modules"), sdkPath);
    yield* log(
      "calder",
      `checked out ${job.run.revision.slice(0, 12)} in ${Date.now() - started} ms`,
    );
  });

/**
 * Removes what the slot's next checkout would, and its TMPDIR, once the job ends and its outputs are
 * stored. Until then they took a host's disk for nothing: on m1 each t3code slot kept about 750 MB of
 * built apps between jobs, and m1's cleanup, short of disk, removed whole slots with their installs.
 * `keep` is what the checkout keeps, or why it couldn't be read, which leaves the checkout as it is.
 * Both parts run before either failure is logged, best effort: the job's result stands.
 */
const tidy = (
  src: string,
  keep: Exit.Exit<ReadonlyArray<string>, unknown>,
  tmp: string,
  log: Job["Service"]["log"],
) =>
  Effect.gen(function* () {
    // A job may have left a link as its checkout, which `git -C` would follow; the slot's next open
    // replaces it.
    const own = lstatSync(src, { throwIfNoEntry: false })?.isDirectory() === true;

    const cleaned = !own
      ? Exit.void
      : Exit.isSuccess(keep)
        ? yield* Effect.exit(
            Exec.run([
              "git",
              "-C",
              src,
              "clean",
              "-q",
              "-ffdx",
              ...keep.value.flatMap((p) => ["-e", p]),
            ]),
          )
        : keep;

    const removed = yield* Effect.exit(
      Effect.try(() => rmSync(tmp, { recursive: true, force: true })),
    );

    const parts: ReadonlyArray<Exit.Exit<unknown, unknown>> = [cleaned, removed];

    for (const exit of parts)
      if (Exit.isFailure(exit))
        yield* log("calder", `could not tidy the slot: ${Cause.pretty(exit.cause)}`).pipe(
          Effect.ignoreCause,
        );
  });

/** A snapshot only saves the next slot an install; failing to take one never fails the task. */
const remember = (slot: Workspace.Slot, deps: string) =>
  Workspace.remember(slot, deps).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        const { log } = yield* Job;
        yield* log("calder", `could not snapshot the slot: ${error.message}`);
      }),
    ),
  );

type SetupDef = Extract<Step.Any["def"], { readonly _tag: "Setup" }>;

/**
 * The flake's own nixpkgs as a flake reference: the root's input `nixpkgs` in the checkout's flake.lock,
 * which is where `nix develop` takes bash from for a flake (Nix's InstallableFlake::nixpkgsFlakeRef).
 * Nothing when the flake has none, and then `nix develop` takes the registry's either way.
 */
const lockedNixpkgs = (workspace: string) =>
  Effect.gen(function* () {
    const lock = JSON.parse(readFileSync(join(workspace, "flake.lock"), "utf8")) as {
      readonly root: string;
      readonly nodes: Record<
        string,
        {
          readonly inputs?: Record<string, string | ReadonlyArray<string>>;
          readonly locked?: object;
        }
      >;
    };

    // An input that follows another names the path to it from the root.
    const node = (from: string, name: string): string | undefined => {
      const input = lock.nodes[from]?.inputs?.[name];

      if (typeof input === "string" || input === undefined) return input;

      return input.reduce<string | undefined>(
        (at, step) => (at === undefined ? undefined : node(at, step)),
        lock.root,
      );
    };

    const locked = lock.nodes[node(lock.root, "nixpkgs") ?? ""]?.locked;

    if (locked === undefined) return undefined;
    const expr = `builtins.flakeRefToString (builtins.fromJSON (builtins.getEnv "CALDER_NIXPKGS"))`;

    return (yield* Exec.run(["nix", "eval", "--impure", "--raw", "--expr", expr], {
      env: { CALDER_NIXPKGS: JSON.stringify(locked) },
    })).trim();
  }).pipe(Effect.orElseSucceed(() => undefined));

/**
 * `argv` in the dev shell. With the shell's derivation from the plan, the one task keys name, `nix develop`
 * enters it without fetching and evaluating the flake. casa-crema's deploy spent 10.6 s of its 63 there:
 * Nix fetched the new revision from the mirror, copied its 20 MB tree to the store and evaluated the shell
 * again. The derivation took 0.5 s on srv-2 where the flake took 3.2 s. `nix develop` takes bash from the
 * registry's nixpkgs for a derivation and from the flake's own for a flake, so the flake's stands in for
 * the registry's. An agent's store lacks the controller's derivations, so it evaluates the flake.
 *
 * The shell's environment is the profile `profile`, a garbage collector root while it exists: `nix develop`
 * keeps it alive only through its `NIX_GCROOT` variable, which Nix finds in `/proc/<pid>/environ` on Linux
 * but not on macOS, where it reads only open files. m1's store runs below `min-free`, so every Nix command
 * there collects garbage, and studienbuch-1649's archive lost its shell's Node halfway through.
 */
export const inShell = (
  job: StepJob,
  workspace: string,
  shell: Flake.FlakeRef | undefined,
  argv: ReadonlyArray<string>,
  profile: string,
) =>
  Effect.gen(function* () {
    if (shell === undefined) return argv;
    const attr = Flake.attrPath(shell, job.run.system);
    const drv = job.shells?.[attr];
    const rooted = ["--profile", profile, "--command", ...argv];

    if (drv !== undefined && existsSync(drv)) {
      const nixpkgs = yield* lockedNixpkgs(workspace);

      // Nothing roots the derivation on an agent, so a garbage collection may have taken it meanwhile. Its file
      // alone says too little: on 26 Dec a stopped job had left it on the tower without Nix knowing it, and nine
      // steps failed there. The flake's evaluation registers it again.
      const valid = yield* Exec.exec(["nix-store", "--check-validity", ...only([drv])]).pipe(
        Effect.map((r) => r.exitCode === 0),
        Effect.orElseSucceed(() => false),
      );

      if (valid)
        return [
          "nix",
          "develop",
          `${drv}^*`,
          ...(nixpkgs === undefined ? [] : ["--override-flake", "nixpkgs", nixpkgs]),
          ...rooted,
        ];
    }

    // An agent's workspace is a shallow checkout, which Nix only takes when told so.
    const flake =
      job.run.flake === ""
        ? `git+file://${workspace}?rev=${job.run.revision}&shallow=1`
        : job.run.flake;

    return ["nix", "develop", `${flake}#${attr}`, ...rooted];
  });

/**
 * The bash that runs a setup's or task's command, its arguments; `legacy` sources `.ci/environment`.
 *
 * A step's stdout and stderr are sockets that every program of the step shares, and a program that ends
 * its own stdio shuts them down for all of them. Alchemy's CLI does so as it exits since 2.0.0-beta.88,
 * and whatever wrote after it in the step then died of a broken pipe without a word. The command writes
 * into pipes instead, which `cat` copies to the sockets, and a pipe ignores a shutdown. The `cat`s ignore
 * the SIGTERM the spawner sends the step's process group once the command exits nonzero, so they still
 * copy what is left in the pipes, and end once nothing holds them open.
 */
export const stepScript = (legacy: boolean) =>
  [
    "set -euo pipefail",
    `if [ -n "\${CALDER_PATH:-}" ]; then export PATH="$CALDER_PATH:$PATH"; fi`,
    ...(legacy ? ["if [ -f .ci/environment ]; then source .ci/environment; fi"] : []),
    "hash cat",
    // Ignored before they start, so a command that fails at once can't beat them to it.
    "trap '' TERM",
    "exec > >(exec cat) 2> >(exec cat >&2)",
    "trap - TERM",
    'exec "$@"',
  ].join("; ");

/**
 * Opens the job's slot for its key, checks out the revision keeping what the setup made, and runs
 * the setup when the slot doesn't start from a prepared copy, which then becomes the copy others
 * clone. Without a setup, the repository's `.ci/` stands in for it.
 */
const prepare = (
  job: StepJob,
  name: string,
  setup: SetupDef | undefined,
  legacyShell: Flake.FlakeRef | undefined,
) =>
  Effect.gen(function* () {
    const { log, redact, remote } = yield* Job;

    if (job.workspace === null) return yield* Effect.die(new Error(`${name} needs a workspace`));
    const shell = setup === undefined ? legacyShell : setup.shell;

    // The derivation of the shell that sets the slot up. A job that may run on another Linux system has a key
    // that names the controller's system's, and on an agent it enters the agent's.
    const entered =
      remote === null || shell === undefined
        ? undefined
        : job.shells?.[Flake.attrPath(shell, job.run.system)];

    const deps =
      job.deps === null || entered === undefined ? job.deps : sha256([job.deps, entered]);

    const opened = Date.now();

    const slot = yield* Workspace.open(
      isAbsolute(job.workspace) || remote === null
        ? job.workspace
        : join(remote.workspaces, job.workspace),
      deps,
    );

    if (slot.restored)
      yield* log("calder", `cloned a prepared workspace in ${Date.now() - opened} ms`);
    const workspace = slot.src;

    // What the slot's checkout keeps, or why it couldn't be read, such as a .ci/preserve that is a directory.
    const kept = Effect.exit(
      setup === undefined ? Effect.try(() => preserved(workspace)) : Effect.succeed(setup.keep),
    );

    yield* checkout(job, workspace, yield* kept);
    const tmp = freshTmp(slot.root);
    // The checked-out revision's list, which the slot's next checkout keeps too.
    const keep = yield* kept;

    yield* Effect.addFinalizer(() => tidy(workspace, keep, tmp, log));
    const roots = yield* jobRoots(slot.root);
    const profile = join(roots, "shell");

    const script = stepScript(setup === undefined);

    const extraEnv: Record<string, string> = {
      ...setup?.env,
      CALDER_PATH: (setup?.path ?? []).map((dir) => join(workspace, dir)).join(":"),
      TMPDIR: tmp,
      CI_CACHE_ROOT: slot.cache,
      // Node keeps compiled code under TMPDIR by default, which each task starts without. Every task of
      // the slot sharing one cache took a cold Alchemy deploy on srv-2 from 9 s to 6 s before its first
      // request. Only trusted jobs share it: a fork's task could plant code that a later task would run.
      ...(job.run.trust === "trusted"
        ? { NODE_COMPILE_CACHE: join(slot.cache, "node-compile-cache") }
        : {}),
      CI_WORKSPACE_SLOT: job.workspace.split("/").at(-1) ?? "",
    };

    const command =
      setup === undefined
        ? existsSync(join(workspace, ".ci/setup"))
          ? [".ci/setup"]
          : null
        : Cmd.render(setup.run, {});

    if (slot.fresh && command !== null) {
      const started = Date.now();
      const last = lastWords(redact);

      const exitCode = yield* Exec.stream(
        yield* inShell(
          job,
          workspace,
          shell,
          ["bash", "-c", script, "calder-setup", ...command],
          profile,
        ),
        { cwd: workspace, env: env(job.run, name, extraEnv) },
        (stream, line) => log(stream, last.see(line)),
      );

      if (exitCode !== 0) {
        return {
          _tag: "Failed",
          result: toResult(
            Exit.fail(Calder.TaskFailed.make({ exitCode, failures: [], ...last.said() })),
          ),
        } as const;
      }

      yield* log(
        "calder",
        `set up in ${Math.round((Date.now() - started) / 1000)} s; other slots clone this one`,
      );
    }

    if (slot.fresh && deps !== null) yield* remember(slot, deps);

    return {
      _tag: "Ready",
      slot,
      workspace,
      script,
      extraEnv,
      roots,
      profile,
      fresh: slot.fresh && command !== null,
    } as const;
  });

/**
 * A directory of the job's own for garbage collector roots, of its shell's profile (`inShell`) and of the store
 * paths it reads (`rooted`), removed when the job ends. It sits beside the slot, where the host's Nix daemon
 * finds it: a unit's TMPDIR is in its private /tmp, which the daemon doesn't see, so it would drop the roots as
 * stale. One a job of this slot left when its worker died goes when the next one opens the slot, which no other
 * job holds meanwhile.
 */
export const jobRoots = (slot: string) =>
  Effect.gen(function* () {
    const shells = join(dirname(slot), ".shells");
    const prefix = `${basename(slot)}-`;
    mkdirSync(shells, { recursive: true });

    for (const left of readdirSync(shells))
      if (left.startsWith(prefix)) rmSync(join(shells, left), { recursive: true, force: true });

    return yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(shells, prefix))),
      (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
    );
  });

/**
 * A slot's TMPDIR, emptied for each task: a real directory at a short path. Unix socket paths may be
 * at most 104 to 108 bytes (99 for dbus-daemon), and a workspace's own path, plus the
 * `nix-shell.XXXXXX` a dev shell nests in TMPDIR, left too little: Chromium couldn't create its
 * singleton socket. Not a link into the workspace, since tests that compare a temporary path with its
 * resolved form then fail. Under the real path of `/tmp`, because `tmpdir()` defaults to about 50
 * bytes on macOS, where `/tmp` itself is a link.
 */
export const freshTmp = (slot: string, root = "/tmp") => {
  const path = join(
    realpathSync(root),
    `calder-${createHash("sha256").update(slot).digest("hex").slice(0, 10)}`,
  );

  rmSync(path, { recursive: true, force: true });
  mkdirSync(path, { mode: 0o700 });

  return path;
};

/** A setup step: prepares its key's workspace unless a prepared copy exists. Its value says which. */
export const setup = (job: StepJob, step: Step.Any) =>
  Effect.gen(function* () {
    const def = step.def;

    if (def._tag !== "Setup") return yield* Effect.die(new Error(`${step.name} is not a setup`));
    const prepared = yield* prepare(job, step.name, def, undefined);

    if (prepared._tag === "Failed") return prepared.result;

    return toResult(Exit.succeed({ fresh: prepared.fresh }), { key: job.deps });
  }).pipe(Effect.scoped);

const shardFiles = (files: ReadonlyArray<string>, index: number, count: number) =>
  [...files].toSorted().filter((_, i) => i % count === index - 1);

const limitIn = (file: string) => {
  const text = existsSync(file) ? readFileSync(file, "utf8").trim() : "";

  return /^\d+$/.test(text) ? Number(text) : null;
};

/** The worker's cgroup, which its systemd unit limits. Hosts without cgroup v2, such as macOS agents, have none. */
const ownCgroup = () => {
  const line = existsSync("/proc/self/cgroup")
    ? /^0::(\/.*)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))
    : null;

  return line === null ? null : join("/sys/fs/cgroup", line[1]!);
};

/**
 * Go programs such as tsgo collect garbage only when their heap doubles, unaware of the cgroup, and
 * stall at memory.high. A soft limit just below it makes them collect first. Much lower starves them:
 * t3code's server typecheck keeps 3.7 GB live, and at two thirds of 4.5 GB it spent 1128 CPU-seconds
 * collecting garbage for a check that takes 187.
 */
export const goMemLimit = (cgroup = ownCgroup()): Record<string, string> => {
  const limit =
    cgroup === null
      ? null
      : (limitIn(join(cgroup, "memory.high")) ?? limitIn(join(cgroup, "memory.max")));

  return limit === null ? {} : { GOMEMLIMIT: `${Math.floor((limit * 0.9) / 2 ** 20)}MiB` };
};

/** A task's value: the JSON file it wrote, decoded with its schema. A task that wrote none died. */
const readValue = (
  workspace: string,
  value: { readonly path: string; readonly schema: Schema.Decoder<unknown> },
) =>
  Effect.try({
    try: (): unknown => JSON.parse(readFileSync(join(workspace, value.path), "utf8")),
    catch: (cause) => cause,
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(value.schema)),
    Effect.catch((error) =>
      Effect.die(new Error(`the task's value at ${value.path} is missing or invalid: ${error}`)),
    ),
  );

type TaskDef = Extract<Step.Any["def"], { readonly _tag: "Task" }>;

/** A task's artifacts as the store paths its environment variables get. */
const artifactPaths = (def: TaskDef, values: Record<string, unknown>) =>
  Object.entries(def.artifacts).flatMap(([env, s]) => {
    const value = values[s.name];

    return typeof value === "string" ? [[env, value] as const] : [];
  });

/**
 * What Calder adds to a task that holds the deploy lease: the lease, which the controller grants only
 * while the run's revision is its branch's head (latest wins per step), and the artifacts the task
 * declares in the binary cache. Publishing takes a while, so the head is looked at once more after it.
 * Returns the lease's fencing token for the command, or how the task ends without running: skipped, or
 * died when an artifact can't reach the cache.
 */
export const deploying = (
  self: Job["Service"],
  job: StepJob,
  name: string,
  def: TaskDef,
  values: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const { log } = self;
    const auth = { job: self.id, token: self.token };

    const lease = yield* Effect.acquireRelease(
      Effect.orDie(reconnecting(self.client.fleetAcquire({ ...auth, project: job.run.project }))),
      () => Effect.orDie(reconnecting(self.client.fleetRelease(auth))),
    );

    const end = (result: JobResult) => ({ _tag: "Ended", result }) as const;

    const skip = (reason: string) =>
      log("calder", reason).pipe(Effect.as(end({ _tag: "Skipped", reason })));

    if (lease._tag === "Replaced")
      return yield* skip(
        `#${lease.by} took ${name}'s deploy lease, so this older run doesn't deploy`,
      );

    if (lease._tag === "Stale") return yield* skip(`${lease.reason}, so this run doesn't deploy`);
    yield* log("calder", `holding the deploy lease, fence ${lease.fence}`);
    const artifacts = artifactPaths(def, values).filter(([, path]) => storePath.test(path));

    for (const [artifact, path] of artifacts) {
      const started = Date.now();

      const published = yield* Effect.exit(
        reconnecting(self.client.cachePublish({ ...auth, path, artifact })),
      );

      if (Exit.isFailure(published)) {
        const message = Cause.squash(published.cause);

        return end({
          _tag: "Died",
          message: message instanceof Error ? message.message : String(message),
        });
      }

      yield* log(
        "calder",
        `${artifact}: ${path} is in the binary cache (${Date.now() - started} ms)`,
      );
    }

    // Like the controller's check, Gitea not answering in time doesn't stop the deploy. The controller answers
    // for it within 10 s (Landing `current`), so it has to hear that first.
    const branch = job.run.event._tag === "PullRequestClosed" ? null : job.run.branch;

    if (artifacts.length > 0 && branch !== null) {
      const head = yield* Effect.exit(
        reconnecting(self.client.gitHead({ ...auth, branch })).pipe(Effect.timeout("20 seconds")),
      );

      if (Exit.isFailure(head))
        yield* log(
          "calder",
          `could not look at ${branch}'s head again, so this run deploys: ${Cause.pretty(head.cause).split("\n")[0]}`,
        );
      else if (head.value !== job.run.revision)
        return yield* skip(
          `${branch} moved on to ${head.value.slice(0, 12)}, so this run doesn't deploy`,
        );
    }

    return { _tag: "Held", fence: lease.fence } as const;
  });

const ansi = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** What a wrapper prints after the command it ran failed: pnpm, just, and Go's `exit status 1`. */
const wrapperNote = /^ELIFECYCLE\b|^error: Recipe `[^`]+` failed\b|^exit status \d+$/i;

/** Vitest's heading of one error outside its tests, whose message is the next line. */
const unhandledBanner = /^⎯+ (?:Unhandled (?:Error|Rejection|Source Error)|Uncaught Exception) ⎯+$/;

/** What Vitest says after an error outside its tests that it can assign to a file. */
const originated = /^This error originated in "(?:\.\.\/)*(.+?)" test file\./;

/**
 * Keeps the last line of a command's output that says something, which is usually why it ended: not
 * blank, without color codes, and not a wrapper's note that the command failed, such as pnpm's
 * `ELIFECYCLE Command failed with exit code 1`. It keeps the line redacted, then cut to 500 characters,
 * so a cut can't leave the head of a secret. Vitest prints an error outside its tests, such as a browser
 * that crashed, before its summary, so the first of those stands for the last line.
 */
export const lastWords = (redact: (text: string) => string) => {
  let last: string | undefined;
  let unhandled: string | undefined;
  let next = false;
  let error = "an error outside its tests";
  const strays = new Map<string, string>();

  return {
    /** Takes a line as it goes to the log. */
    see: (line: string) => {
      const text = line.replace(ansi, "").trim();

      if (text !== "" && !wrapperNote.test(text)) {
        last = redact(text).slice(0, 500);

        if (next) {
          error = last;
          unhandled ??= last;
        }

        next = unhandledBanner.test(text);
        const file = originated.exec(text)?.[1];

        if (file !== undefined) strays.set(file, error);
      }

      return line;
    },
    said: (): { readonly lastLine?: string } => {
      const line = unhandled ?? last;

      return line === undefined ? {} : { lastLine: line };
    },
    /** The errors outside its tests that Vitest named a file for, by that file. */
    strays: (): ReadonlyMap<string, string> => strays,
  };
};

export const task = (job: StepJob, step: Step.Any, values: Record<string, unknown>) =>
  Effect.gen(function* () {
    const def = step.def;

    if (def._tag !== "Task") return yield* Effect.die(new Error(`${step.name} is not a task`));
    const self = yield* Job;
    const { emit, log, redact, remote } = self;
    // Said first, so a superseded run's deploy may stop from its start until it asks to pass.
    const asks = def.pointOfNoReturn && (yield* Pass.announce(self));
    const setup = def.setup?.def._tag === "Setup" ? def.setup.def : undefined;
    const prepared = yield* prepare(job, step.name, setup, def.shell);

    if (prepared._tag === "Failed") return prepared.result;
    const { workspace, script, extraEnv, roots, profile } = prepared;

    if (remote !== null) yield* fetchInputs(self, values, roots);

    const shard = job.shard ?? { index: 1, count: 1 };
    let files: ReadonlyArray<string> = job.files ?? [];

    if (job.files === null && typeof def.run === "function" && def.shards?.split !== undefined) {
      const repo = yield* Repo.make(
        remote === null ? job.run.mirror : join(workspace, ".git"),
        job.run.revision,
      );

      files = shardFiles(yield* paths(repo, def.shards.split), shard.index, shard.count);
    }

    const command =
      typeof def.run === "function"
        ? def.run({ index: shard.index, count: shard.count, files })
        : def.run;

    const secretNames = Step.taskSecrets(def);
    const secrets = yield* secretFiles(job, step.name, secretNames);

    const secretEnv = Object.fromEntries(
      Object.entries(def.secrets).map(([env, ref]) => [env, secrets[ref.name]!.path]),
    );

    const pullRequest = Event.pullRequestNumber(job.run.event);

    const argv = Cmd.render(command, values, {
      secrets: Object.fromEntries(secretNames.map((name) => [name, secrets[name]!.path])),
      ...(pullRequest === undefined ? {} : { pullRequest }),
    });

    const leased =
      def.lease !== undefined ? yield* deploying(self, job, step.name, def, values) : undefined;

    if (leased?._tag === "Ended") return leased.result;

    if (remote === null)
      yield* fetchArtifacts(
        self,
        artifactPaths(def, values).map(([, path]) => path),
        roots,
      );

    const full = yield* inShell(
      job,
      workspace,
      def.shell,
      ["bash", "-c", script, "calder-task", ...argv],
      profile,
    );

    const passing = def.pointOfNoReturn
      ? {
          CALDER_PATH: [Pass.bin, extraEnv.CALDER_PATH].filter((dir) => dir !== "").join(":"),
          ...(asks ? yield* Pass.serve(self) : {}),
        }
      : {};

    const taskEnv = env(job.run, step.name, {
      ...goMemLimit(),
      ...extraEnv,
      CALDER_SHARD_INDEX: String(shard.index),
      CALDER_SHARD_COUNT: String(shard.count),
      ...Object.fromEntries(artifactPaths(def, values)),
      ...(leased === undefined ? {} : { FLEET_FENCE: String(leased.fence) }),
      ...def.env,
      ...secretEnv,
      ...passing,
    });

    // Asked here, not by the agent, whose own PATH keeps the old Nix after a host switch until it restarts.
    yield* emit({
      _tag: "Nix",
      version: yield* nixVersion.pipe(Effect.orElseSucceed(() => "none")),
    });

    let attempt = 0;
    let skipped: string | undefined;

    const once = Effect.gen(function* () {
      attempt += 1;

      if (attempt > 1) yield* emit({ _tag: "Attempt", attempt, reason: "retry" });

      // An attempt that writes no report must not report the previous attempt's tests again.
      if (def.report !== undefined) rmSync(join(workspace, def.report.path), { force: true });

      if (def.value !== undefined) rmSync(join(workspace, def.value.path), { force: true });
      yield* log("calder", `$ ${argv.join(" ")}`);
      const last = lastWords(redact);

      const exitCode = yield* Exec.stream(full, { cwd: workspace, env: taskEnv }, (stream, line) =>
        log(stream, last.see(line)),
      );

      if (def.skipCode !== undefined && exitCode === def.skipCode) {
        skipped = last.said().lastLine ?? `exited with ${exitCode}`;

        return undefined;
      }

      let failures: ReadonlyArray<Calder.TestFailure> = [];
      let unfinished: ReadonlyArray<string> = [];

      if (def.report !== undefined) {
        const path = join(workspace, def.report.path);

        if (existsSync(path)) {
          const results = yield* Effect.try(() =>
            Report.parse(def.report!, readFileSync(path, "utf8")),
          ).pipe(
            Effect.tapError((e) =>
              log("calder", `could not read the report ${def.report!.path}: ${e}`),
            ),
            Effect.orElseSucceed(() => []),
          );

          // Reporters name files by absolute path; the controller compares them with repository paths.
          const relative = (file: string | undefined) =>
            file === undefined
              ? null
              : file.startsWith(`${workspace}/`)
                ? file.slice(workspace.length + 1)
                : file;

          // A config that ignores such errors lets the command exit with 0.
          const strays = exitCode === 0 ? [] : Report.strays(results, last.strays());

          yield* emit({
            _tag: "Tests",
            results: [...results, ...strays].map((r) => ({
              ...r,
              file: relative(r.file),
              message: r.message ?? null,
            })),
          });
          failures = Report.failures(results);
          unfinished = Report.unfinished(results).map((file) => relative(file) ?? file);
        } else {
          yield* log("calder", `no report at ${def.report.path}`);
        }
      }

      if (exitCode !== 0)
        return yield* Calder.TaskFailed.make({
          exitCode,
          failures,
          ...(unfinished.length === 0 ? {} : { unfinished }),
          ...last.said(),
        });

      return def.value === undefined ? undefined : yield* readValue(workspace, def.value);
    });

    const exit = yield* Effect.exit(Policies.apply(once, step.policies));

    if (skipped !== undefined && Exit.isSuccess(exit))
      return { _tag: "Skipped", reason: skipped, byTask: true } satisfies JobResult;
    const passed = Exit.isSuccess(exit);

    const outputs: Record<string, string> = {};

    for (const [name, path] of Object.entries(def.outputs)) {
      const source = join(workspace, path);

      // A failed task keeps what it wrote, such as screenshots of what went wrong, and fails no worse for the rest.
      if (!passed && !existsSync(source)) continue;
      const storeName = `${step.name}-${name}`.replace(/[^A-Za-z0-9+._?=-]/g, "-");

      const stored =
        remote === null
          ? Exec.run(["nix", "store", "add", "--name", storeName, source]).pipe(
              Effect.map((out) => out.trim()),
            )
          : upload(self, storeName, source);

      const kept = yield* passed
        ? stored
        : stored.pipe(
            Effect.catchCause((cause) =>
              log("calder", `could not keep the output ${name}: ${Cause.pretty(cause)}`).pipe(
                Effect.as(null),
              ),
            ),
          );

      if (kept !== null) outputs[name] = kept;
    }

    return toResult(exit, { outputs });
  }).pipe(Effect.scoped);

const storePath = /^\/nix\/store\/[a-z0-9]{32}-([^/]+)$/;

/**
 * The command that makes `path` valid in this host's store, from the binary cache where it lacks it, and keeps it
 * there while the link `root` exists. Also for a path that is there already: on 26 Dec tower's collection deleted
 * the bundle a browser test had been serving for five minutes, and the test failed as if the app were broken. The
 * collector doesn't see that a process reads a path it was given as an argument.
 */
const rooted = (path: string, root: string) => [
  "nix-store",
  "--add-root",
  root,
  "--realise",
  ...only([path]),
];

/** Whether `path` is a derivation this host has, which realising it (`rooted`) would build. */
const wouldBuild = (path: string) => path.endsWith(".drv") && existsSync(path);

/** What the log says of a path that is here but has no root. */
const unkept = (path: string, r: { readonly stderr: string; readonly exitCode: number }) =>
  `could not keep ${path} from the garbage collector while the step runs: ${reasonOf(r)}`;

const reasonOf = (r: { readonly stderr: string; readonly exitCode: number }) =>
  r.stderr.trim().split("\n").at(-1) || `exit code ${r.exitCode}`;

/**
 * Makes the store paths a task interpolates valid on an agent's host until the job ends (`jobRoots`): builds
 * substitute from the binary cache, outputs of tasks that ran on the controller's host come from there.
 */
const fetchInputs = (self: Job["Service"], values: Record<string, unknown>, roots: string) =>
  Effect.forEach(
    Object.values(values),
    (value, i) =>
      Effect.gen(function* () {
        const match = typeof value === "string" ? storePath.exec(value) : null;

        if (match === null || wouldBuild(value as string)) return;
        const path = value as string;
        const root = join(roots, `input-${i}`);
        const kept = yield* Exec.exec(rooted(path, root));

        if (kept.exitCode === 0) return;

        // It is here, and only the root failed, as on a full disk.
        if ((yield* Exec.exec(["nix-store", "--check-validity", ...only([path])])).exitCode === 0)
          return yield* self.log("calder", unkept(path, kept));
        const dir = mkdtempSync(join(tmpdir(), "calder-input-"));
        yield* download(self, path, join(dir, "input.tar"));
        yield* Exec.run(["tar", "-x", "-C", dir, "-f", join(dir, "input.tar")]);

        const added = (yield* Exec.run([
          "nix",
          "store",
          "add",
          "--name",
          match[1]!,
          join(dir, match[1]!),
        ])).trim();

        rmSync(dir, { recursive: true, force: true });

        if (added !== path) return yield* Effect.die(new Error(`${path} arrived as ${added}`));
        const now = yield* Exec.exec(rooted(path, root));

        if (now.exitCode !== 0) yield* self.log("calder", unkept(path, now));
      }),
    { discard: true },
  );

/** Writes `path` from the controller's store to `file`, as a tar of one entry. */
export const download = (self: Job["Service"], path: string, file: string) =>
  fetching(
    self.remote,
    Effect.gen(function* () {
      const response = yield* Effect.tryPromise(() =>
        fetch(`${self.remote!.url}/store?path=${encodeURIComponent(path)}`, {
          headers: { Authorization: `Bearer ${self.id}:${self.token}` },
          // Bun aborts a fetch idle for 5 to 6 minutes (its 300 s default, swept once a minute), which the controller may take to answer.
          timeout: false,
        }),
      );

      // Its agent's proxy couldn't reach the controller (ControllerProxy `serve`), as a broken connection.
      if (response.status === 502) return yield* new Cause.UnknownError(502);

      if (!response.ok)
        return yield* Effect.die(new Error(`fetching ${path} failed: ${response.status}`));
      // A body the controller broke off fails the write.
      yield* Effect.tryPromise(() => Bun.write(file, response));
    }).pipe(Effect.mapError((e) => new Error(`fetching ${path} failed: ${e.cause}`))),
  ).pipe(Effect.orDie);

/**
 * Makes a task's artifacts valid on the controller's host until the job ends (`jobRoots`), before its command
 * reads them: a build reused from the binary cache may be all that's left of one this host's nightly collection deleted (F48). A leased task's
 * publish fetched them already. Other interpolated paths stay as they are, since infra's deploys name host
 * closures they never read. A path that can't be fetched leaves the command to fail on its own, saying why.
 */
export const fetchArtifacts = (self: Job["Service"], paths: ReadonlyArray<string>, roots: string) =>
  Effect.forEach(
    paths.filter((path) => storePath.test(path) && !wouldBuild(path)),
    (path, i) => {
      const here = existsSync(path);
      // One that is here needs only its root, which a deploy that holds its lease doesn't wait long for.
      const within = here ? "1 minute" : fetchWithin;

      return Exec.exec(rooted(path, join(roots, `artifact-${i}`))).pipe(
        Effect.timeoutOrElse({
          duration: within,
          orElse: () =>
            Effect.succeed({ stdout: "", stderr: `timed out after ${within}`, exitCode: -1 }),
        }),
        Effect.flatMap((r) => {
          if (here) return r.exitCode === 0 ? Effect.void : self.log("calder", unkept(path, r));

          return self.log(
            "calder",
            r.exitCode === 0
              ? `fetched ${path} from the binary cache`
              : `${path} isn't in this store, and fetching it from the binary cache failed; a rerun of the run builds it again: ${reasonOf(r)}`,
          );
        }),
      );
    },
    { discard: true },
  );

/** Sends an output to the controller, which adds it to its store under the same content-addressed path. */
export const upload = (self: Job["Service"], name: string, path: string) =>
  Effect.gen(function* () {
    const archive = join(mkdtempSync(join(tmpdir(), "calder-output-")), "output.tar");
    yield* Exec.run(["tar", "-c", "-f", archive, "-C", dirname(path), basename(path)]);

    return yield* fetching(
      self.remote,
      Effect.gen(function* () {
        const response = yield* Effect.tryPromise(() =>
          fetch(`${self.remote!.url}/outputs?name=${encodeURIComponent(name)}`, {
            method: "PUT",
            // A stream, not the file itself: Bun sends a file body to an http:// URL with sendfile(2), and on
            // macOS it fails the request with EAGAIN when sendfile reports EAGAIN after queueing every byte
            // (oven-sh/bun#45929), which broke m1's desktop-package publishes. Pass the file again once
            // fleet's Bun has that fix.
            body: Bun.file(archive).stream(),
            headers: { Authorization: `Bearer ${self.id}:${self.token}` },
            // Bun aborts a fetch idle for 5 to 6 minutes (its 300 s default, swept once a minute), which the controller may take to answer.
            timeout: false,
          }),
        );

        const text = yield* Effect.tryPromise(() => response.text());

        // Its agent's proxy couldn't reach the controller (ControllerProxy `serve`), as a broken connection.
        if (response.status === 502) return yield* new Cause.UnknownError(`502 ${text.trim()}`);

        if (!response.ok)
          return yield* Effect.die(
            new Error(`uploading ${name} failed: ${response.status} ${text}`),
          );

        return text.trim();
      }).pipe(Effect.mapError((e) => new Error(`uploading ${name} failed: ${e.cause}`))),
    ).pipe(
      Effect.orDie,
      Effect.ensuring(
        Effect.sync(() => rmSync(dirname(archive), { recursive: true, force: true })),
      ),
    );
  });

// --------------------------------------------------------------------------------------------- action

const outcome = (o: Outcome | undefined, step: string): Step.Outcome<unknown, unknown> => {
  if (o === undefined) return { _tag: "Blocked", step };

  switch (o._tag) {
    case "Passed":
      return { _tag: "Passed", step, value: Values.decode(o.value) };
    case "Failed":
      return { _tag: "Failed", step, error: Values.decode(o.error) };
    case "Died":
      return { _tag: "Died", step, message: o.message };
    case "Blocked":
      return { _tag: "Blocked", step };
  }
};

/** The values the body sees: step values for plain needs, outcomes for `Step.exit` and `Step.exits`. */
const inputsOf = (needs: Step.Needs, job: StepJob) =>
  Object.fromEntries(
    Object.entries(needs).map(([key, need]) => {
      if ("_tag" in need && need._tag === "Exit")
        return [key, outcome(job.inputs[need.step.name], need.step.name)];

      if ("_tag" in need && need._tag === "Exits")
        return [key, need.steps.map((s) => outcome(job.inputs[s.name], s.name))];
      const step = need as Step.Any;
      const o = job.inputs[step.name];

      return [key, o?._tag === "Passed" ? Values.decode(o.value) : undefined];
    }),
  );

interface SecretFile {
  readonly value: string;
  readonly path: string;
}

/**
 * Writes the secrets a step was granted to files only the step can read, in a directory that goes
 * away with the scope: agents' workers have no private /tmp.
 */
const secretFiles = (job: StepJob, step: string, names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const missing = names.filter((name) => job.secrets[name] === undefined);

    if (missing.length > 0) {
      const list = missing.map((name) => `"${name}"`).join(", ");

      // Delivery.ts `missingSecret` reads this message: a deploy that died of it starts no rerun.
      return yield* Effect.die(
        new Error(
          `${step} needs the secret ${list}, but project ${job.run.project} has none by that name ` +
            `(the NixOS module's vps.services.calder.projects.${job.run.project}.secrets)`,
        ),
      );
    }

    const files: Record<string, SecretFile> = {};

    if (names.length === 0) return files;

    const dir = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "calder-secrets-"))),
      (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
    );

    for (const name of names) {
      const value = job.secrets[name]!;
      const path = join(dir, name);
      writeFileSync(path, value, { mode: 0o600 });
      files[name] = { value, path };
    }

    return files;
  });

const services = (job: StepJob, project: Calder.Project, step: string, grants: Step.Grants) =>
  Effect.gen(function* () {
    const { client, id, token, log } = yield* Job;
    const auth = { job: id, token };
    const rpc = <A, E>(effect: Effect.Effect<A, E>) => Effect.orDie(reconnecting(effect));
    const run = job.run;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const descriptor = yield* Effect.cached(
      Resolve.inPlace(run.flake).pipe(
        Effect.flatMap(({ flake, env }) =>
          Exec.run(["nix", "eval", "--json", `${flake}#lib.project`], {
            env: { ...process.env, ...env },
          }),
        ),
        Effect.scoped,
        Effect.map((s) => JSON.parse(s) as unknown),
        Effect.orDie,
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    );

    let context = Context.make(CurrentRun, {
      id: run.id,
      project: run.project,
      revision: run.revision as Calder.Sha,
      branch: run.branch ?? undefined,
      trust: run.trust,
      event: run.event,
      system: run.system,
      descriptor,
    });

    if (run.trust === "trusted") {
      context = context.pipe(
        Context.add(Git, {
          head: (branch) =>
            rpc(client.gitHead({ ...auth, branch })).pipe(Effect.map((s) => Calder.Sha.make(s))),
        }),
        Context.add(Cache, {
          publish: (path, options) =>
            rpc(
              client.cachePublish({
                ...auth,
                path,
                ...(options?.system === undefined ? {} : { system: options.system }),
              }),
            ),
        }),
      );
    }

    if (run.event._tag === "PullRequest") {
      const pr = run.event;
      context = context.pipe(
        Context.add(PullRequest, {
          number: pr.number,
          base: pr.base,
          head: pr.head,
          comment: (markdown) => rpc(client.pullRequestComment({ ...auth, markdown })),
        }),
      );
    }

    // A check runs the pull-request rules without a pull request; its comments go to the log.
    if (run.event._tag === "Check") {
      context = context.pipe(
        Context.add(PullRequest, {
          number: 0,
          base: run.event.base,
          head: run.event.ref,
          comment: (markdown) => log("calder", `pull request comment:\n${markdown}`),
        }),
      );
    }

    if (grants.deploy === true && run.trust === "trusted") {
      context = context.pipe(
        Context.add(Fleet, {
          deploying: (projectName) =>
            Effect.acquireRelease(rpc(client.fleetAcquire({ ...auth, project: projectName })), () =>
              rpc(client.fleetRelease(auth)),
            ).pipe(
              Effect.flatMap((lease) =>
                lease._tag === "Stale"
                  ? Effect.die(
                      new Error(
                        "the controller called an action's lease stale, which only tasks get",
                      ),
                    )
                  : Effect.succeed(
                      lease._tag === "Replaced"
                        ? lease
                        : {
                            _tag: "Held" as const,
                            fence: lease.fence,
                            unreachable: lease.unreachable,
                            targets: lease.targets.map(({ host: target, system }) => ({
                              host: target,
                              system,
                              preflight: (descriptor: unknown) =>
                                reconnecting(
                                  client.fleetPreflight({ ...auth, target, descriptor }),
                                ).pipe(
                                  Effect.catchTags({
                                    FleetRejected: (e) =>
                                      Effect.fail(
                                        Rejected.make({
                                          target,
                                          status: e.status,
                                          reason: e.reason,
                                        }),
                                      ),
                                    Unauthorized: (e) => Effect.die(e),
                                    RpcClientError: (e) => Effect.die(e),
                                  }),
                                ),
                              deploy: (release: {
                                readonly revision: Calder.Sha;
                                readonly storePath: Calder.StorePath;
                              }) =>
                                reconnecting(
                                  client.fleetDeploy({
                                    ...auth,
                                    target,
                                    revision: release.revision,
                                    storePath: release.storePath,
                                  }),
                                ).pipe(
                                  Effect.catchTags({
                                    FleetBusy: () => Effect.fail(Busy.make({ target })),
                                    FleetRejected: (e) =>
                                      Effect.fail(
                                        Rejected.make({
                                          target,
                                          status: e.status,
                                          reason: e.reason,
                                        }),
                                      ),
                                    Unauthorized: (e) => Effect.die(e),
                                    RpcClientError: (e) => Effect.die(e),
                                  }),
                                ),
                              status: rpc(client.fleetStatus({ ...auth, target })),
                            })),
                          },
                    ),
              ),
            ),
        }),
      );
    }

    if (run.trust === "trusted") {
      const files = yield* secretFiles(job, step, grants.secrets ?? []);

      for (const [name, { value, path }] of Object.entries(files)) {
        // Code gets the value without the final newline a file may end with; the file keeps it.
        context = context.pipe(
          Context.add(Secret.tag(name), { value: Redacted.make(value.trim()), path }),
        );
      }
    }

    const base = Layer.succeedContext(context).pipe(Layer.merge(FetchHttpClient.layer));

    // ci.ts was type-checked: Calder.project only accepts rules whose services Base and the layer provide.
    return (
      project.layer === undefined ? base : Layer.provideMerge(project.layer, base)
    ) as Layer.Layer<unknown>;
  });

export const action = (job: StepJob, project: Calder.Project, step: Step.Any) =>
  Effect.gen(function* () {
    const def = step.def;

    if (def._tag !== "Action") return yield* Effect.die(new Error(`${step.name} is not an action`));
    const layer = yield* services(job, project, step.name, def.grants);
    const inputs = inputsOf(def.needs, job);
    const body = Effect.gen(() => def.body(inputs)) as Effect.Effect<unknown, unknown>;
    const { log } = yield* Job;

    // The worker's stdout reaches only the journal, so an action's logs go to its step's log.
    const toStepLog = Logger.make(({ message }) => {
      const parts = Array.isArray(message) ? message : [message];
      Effect.runFork(log("calder", parts.map(String).join(" ")));
    });

    const exit = yield* Effect.exit(
      Effect.scoped(Policies.apply(body, step.policies)).pipe(
        Effect.provide([layer, Logger.layer([toStepLog])]),
      ),
    );

    return toResult(exit);
  }).pipe(Effect.scoped);

/** Decoded values of a task's interpolated steps, for `cmd`. */
export const values = (job: StepJob): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(job.inputs).flatMap(([name, o]) =>
      o._tag === "Passed" ? [[name, Values.decode(o.value)]] : [],
    ),
  );
