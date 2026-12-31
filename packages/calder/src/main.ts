#!/usr/bin/env bun
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Domain, NotFound, Refused } from "@calder-ci/api";
import { Event, Calder } from "@calder-ci/core";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import * as Agent from "./Agent.ts";
import * as Build from "./Build.ts";
import * as HostMemory from "./HostMemory.ts";
import * as Check from "./Check.ts";
import * as Cli from "./Cli.ts";
import * as Controller from "./controller/Main.ts";
import * as Gen from "./Gen.ts";
import * as Operator from "./Operator.ts";
import { Pool } from "./Protocol.ts";
import * as Remote from "./Remote.ts";
import * as Watch from "./Watch.ts";
import * as Load from "./worker/Load.ts";
import * as Worker from "./worker/Main.ts";

const system = `${process.arch === "arm64" ? "aarch64" : "x86_64"}-${process.platform === "darwin" ? "darwin" : "linux"}`;

const repository = Argument.String("dir").pipe(
  Argument.withDescription("The repository, by default the current directory"),
  Argument.withDefault("."),
);

const runId = Argument.String("run").pipe(
  Argument.withDescription("The run id, such as calder-12"),
);

const url = Flag.String("url").pipe(
  Flag.withDescription("The controller (default $CALDER_URL, then https://ci.schnau.dev)"),
  Flag.withDefault(process.env.CALDER_URL ?? "https://ci.schnau.dev"),
);

const controller = Command.make(
  "controller",
  {
    config: Flag.String("config").pipe(
      Flag.withDescription(
        "The controller's JSON config (default $CALDER_CONFIG, then /etc/calder/config.json)",
      ),
      Flag.withDefault(process.env.CALDER_CONFIG ?? "/etc/calder/config.json"),
    ),
  },
  ({ config }) => Layer.launch(Controller.layer(config)),
).pipe(Command.withDescription("Run the controller service"));

const worker = Command.make(
  "worker",
  { job: Argument.String("job").pipe(Argument.withDescription("The job id")) },
  ({ job }) =>
    Worker.run(
      job,
      // A worker in its agent host's unit (`calder agent --units`) reaches the controller through the socket its agent serves.
      process.env.CALDER_CONTROLLER !== undefined &&
        process.env.CALDER_WORKSPACES !== undefined &&
        process.env.CALDER_TOKEN_FILE !== undefined
        ? {
            controller: process.env.CALDER_CONTROLLER,
            workspaces: process.env.CALDER_WORKSPACES,
            tokenFile: process.env.CALDER_TOKEN_FILE,
          }
        : process.env.CALDER_URL !== undefined &&
            process.env.CALDER_TOKEN !== undefined &&
            process.env.CALDER_WORKSPACES !== undefined
          ? {
              remote: {
                url: process.env.CALDER_URL,
                workspaces: process.env.CALDER_WORKSPACES,
                ...(process.env.CALDER_EVALUATOR_STORE === undefined
                  ? {}
                  : { store: process.env.CALDER_EVALUATOR_STORE }),
                ...(process.env.CALDER_PUBLISH === undefined
                  ? {}
                  : { publish: process.env.CALDER_PUBLISH }),
              },
              token: process.env.CALDER_TOKEN,
            }
          : {
              socket: process.env.CALDER_SOCKET ?? "/run/calder/worker.sock",
              tokenFile: process.env.CALDER_TOKEN_FILE ?? `/run/calder/jobs/${job}.token`,
            },
    ),
).pipe(Command.withDescription("Run one job; the controller or an agent starts it"));

const agent = Command.make(
  "agent",
  {
    url: Flag.String("url").pipe(Flag.withDescription("The controller's URL")),
    tokenFile: Flag.String("token-file").pipe(
      Flag.withDescription("A file with the agent's token"),
    ),
    name: Flag.String("name").pipe(Flag.withDescription("The name the agent registers under")),
    slots: Flag.Int("slots").pipe(
      Flag.withDescription("How many jobs to run at once (default 1)"),
      Flag.withDefault(1),
    ),
    slotsFile: Flag.String("slots-file").pipe(
      Flag.withDescription(
        "A file with the number of jobs to take right now, which the host rewrites; replaces --slots",
      ),
      Flag.optional,
    ),
    memory: Flag.Int("memory").pipe(
      Flag.withDescription(
        "Bytes its jobs may hold together: it takes a job only while the job's expected peak fits beside the running jobs'",
      ),
      Flag.optional,
    ),
    each: Flag.Int("each").pipe(
      Flag.withDescription(
        "Bytes a job reserves whose step has no recorded peak, with --memory (default: memory / slots)",
      ),
      Flag.optional,
    ),
    headroom: Flag.Int("headroom").pipe(
      Flag.withDescription(
        "Bytes of the host's available memory to leave to its other work: it reports the host's memory to the controller, which gives it a job beside others only while what is available beyond this has room for it and the host doesn't stall on memory, and starts each job in its pool's uncapped unit. Default: $CALDER_HEADROOM",
      ),
      Flag.withFallbackConfig(Config.Int("CALDER_HEADROOM")),
      Flag.optional,
    ),
    reach: Flag.Int("reach").pipe(
      Flag.withDescription(
        "With --headroom, the most its jobs could hold on the host, which the controller places jobs by instead of --memory; --memory stays what a controller without --headroom fills. Default: $CALDER_REACH",
      ),
      Flag.withFallbackConfig(Config.Int("CALDER_REACH")),
      Flag.optional,
    ),
    workspaces: Flag.String("workspaces").pipe(
      Flag.withDescription("Where workers keep task slots and extracted .calder/ directories"),
    ),
    admission: Flag.String("admission").pipe(
      Flag.withDescription(
        "A command whose lease subcommand prints ready once the host admits a job",
      ),
      Flag.optional,
    ),
    portableOnly: Flag.Boolean("portable-only").pipe(
      Flag.withDescription(
        "Take only tasks of other systems that may run on this one, and of this platform's own jobs only those that get no secret or are larger than every plain agent of it holds, which then need what they use on this host too",
      ),
      Flag.withDefault(false),
    ),
    evaluator: Flag.String("evaluator").pipe(
      Flag.withDescription(
        "Take the controller's evaluation jobs only, no tasks, and push the derivations they evaluate to this store, the controller's (such as ssh-ng://nix-ssh@controller)",
      ),
      Flag.optional,
    ),
    evaluationStore: Flag.String("evaluation-store").pipe(
      Flag.withDescription(
        "Take the controller's evaluation jobs too, of the pools it runs and while they fit --memory, and push the derivations they evaluate to this store, the controller's (such as ssh-ng://nix-ssh@controller). The agent pushes a unit's, so the store's key stays with it. Default: $CALDER_EVALUATION_STORE",
      ),
      // A host's unit sets it in the environment, which an agent that still runs an older controller's
      // Calder (agent-follow) ignores, where it would refuse a flag it doesn't know and never start.
      Flag.withFallbackConfig(Config.String("CALDER_EVALUATION_STORE")),
      Flag.optional,
    ),
    units: Flag.String("units").pipe(
      Flag.withDescription(
        "Start each job's worker as this host's sandboxed unit of its pool, calder-job-<pool>@<job>.service, and so take pull requests' jobs too; each job gets a directory here with its token and sockets. The units' names are a controller's, so its host can't run such an agent",
      ),
      Flag.optional,
    ),
    sandbox: Flag.String("sandbox").pipe(
      Flag.withDescription(
        "With --units on a host without systemd: run pull requests' jobs through this command, `<command> run <pool> <job> <dir> <calder...>` and `<command> stop <pool> [<job>]`, one job of a pool at a time; trusted jobs stay child processes",
      ),
      Flag.optional,
    ),
    pools: Flag.String("pools").pipe(
      Flag.withDescription(
        "The pools whose jobs to take, comma-separated, such as pr,trusted (default: those whose group calder-<pool> the host has with --units, else trusted)",
      ),
      Flag.optional,
    ),
    deploys: Flag.String("deploys").pipe(
      Flag.withDescription(
        "Deploy this host, by the name pipelines' Deploy.host steps give it; its deploys take no slot, so with --slots 0 the agent only deploys. Needs --switch",
      ),
      Flag.optional,
    ),
    switch: Flag.String("switch").pipe(
      Flag.withDescription(
        "The host's command that switches it: `<command> <system>` makes the host run the system, exits 0, or 4 when some units failed, and finishes even when the worker that ran it stops",
      ),
      Flag.optional,
    ),
    builds: Flag.Int("builds").pipe(
      Flag.withDescription(
        "How many of the controller's builds of this platform to run at once, beside --slots: the host's Nix daemon builds them, outside the jobs' units and --memory. Needs --publish (default $CALDER_BUILDS, else 0)",
      ),
      Flag.withFallbackConfig(Config.Int("CALDER_BUILDS")),
      Flag.withDefault(0),
    ),
    extraBuildMemory: Flag.Int("extra-build-memory").pipe(
      Flag.withDescription(
        "Run up to twice --builds: each build beyond them takes one of --slots and holds this many bytes, as a job that needs them does (default $CALDER_EXTRA_BUILD_MEMORY)",
      ),
      Flag.withFallbackConfig(Config.Int("CALDER_EXTRA_BUILD_MEMORY")),
      Flag.optional,
    ),
    evaluations: Flag.Int("evaluations").pipe(
      Flag.withDescription(
        "How many build evaluations to run at once beside --slots, while the host's memory has room for each; with 0 they take slots (default $CALDER_EVALUATIONS, else 0)",
      ),
      Flag.withFallbackConfig(Config.Int("CALDER_EVALUATIONS")),
      Flag.withDefault(0),
    ),
    publish: Flag.String("publish").pipe(
      Flag.withDescription(
        "The host's command that puts a build's outputs, its arguments, into the binary cache and returns once the cache serves them, such as nix-cache-publish (default $CALDER_PUBLISH_COMMAND)",
      ),
      Flag.withFallbackConfig(Config.String("CALDER_PUBLISH_COMMAND")),
      Flag.optional,
    ),
    buildMinFree: Flag.Int("build-min-free").pipe(
      Flag.withDescription(
        "Minimum free bytes on /nix/store to take new Nix builds: below this the agent skips new builds while running builds, normal jobs, evaluations and deploys go on (default $CALDER_BUILD_MIN_FREE)",
      ),
      Flag.withFallbackConfig(Config.Int("CALDER_BUILD_MIN_FREE")),
      Flag.optional,
    ),
    reservedBuildMinFree: Flag.Int("reserved-build-min-free").pipe(
      Flag.withDescription(
        "Lower minimum free bytes on /nix/store for controller Nix builds that hold a reservation on this host: while free space stays at or above this floor, reserved builds still run here when ordinary builds wait below --build-min-free (default $CALDER_RESERVED_BUILD_MIN_FREE)",
      ),
      Flag.withFallbackConfig(Config.Int("CALDER_RESERVED_BUILD_MIN_FREE")),
      Flag.optional,
    ),
  },
  (flags) => {
    const pools = Option.getOrNull(flags.pools)?.split(",") ?? null;

    const buildMinFree = Option.getOrNull(flags.buildMinFree);
    const reservedBuildMinFree = Option.getOrNull(flags.reservedBuildMinFree);

    if (buildMinFree !== null && (!Number.isSafeInteger(buildMinFree) || buildMinFree <= 0))
      return Effect.die(new Error("--build-min-free is bytes above 0"));

    if (reservedBuildMinFree !== null) {
      if (!Number.isSafeInteger(reservedBuildMinFree) || reservedBuildMinFree <= 0)
        return Effect.die(new Error("--reserved-build-min-free is bytes above 0"));

      if (buildMinFree === null)
        return Effect.die(new Error("--reserved-build-min-free requires --build-min-free"));

      if (reservedBuildMinFree >= buildMinFree)
        return Effect.die(new Error("--reserved-build-min-free must be below --build-min-free"));
    }

    return Option.isSome(flags.deploys) !== Option.isSome(flags.switch)
      ? Effect.die(new Error("--deploys and --switch go together"))
      : Option.isSome(flags.headroom) && HostMemory.headroomOf(flags.headroom.value) === null
        ? Effect.die(new Error("--headroom is bytes above 0"))
        : Option.isSome(flags.reach) && HostMemory.headroomOf(flags.reach.value) === null
          ? Effect.die(new Error("--reach is bytes above 0"))
          : Option.isSome(flags.headroom) &&
              Option.isNone(flags.memory) &&
              Option.isNone(flags.reach)
            ? Effect.die(
                new Error(
                  "--headroom admits jobs by the host's memory and places them by --reach or --memory: give one",
                ),
              )
            : Option.isSome(flags.reach) && Option.isNone(flags.headroom)
              ? Effect.die(new Error("--reach places jobs by the host's memory, with --headroom"))
              : flags.builds < 0 || (flags.builds > 0 && Option.isNone(flags.publish))
                ? Effect.die(
                    new Error(
                      "--builds needs --publish: the controller and other hosts read what an agent built from the binary cache",
                    ),
                  )
                : flags.evaluations < 0 ||
                    (flags.evaluations > 0 && Option.isNone(flags.evaluationStore))
                  ? Effect.die(
                      new Error(
                        "--evaluations is how many evaluations run beside the slots of an agent with --evaluation-store",
                      ),
                    )
                  : Option.isSome(flags.evaluator) && Option.isSome(flags.evaluationStore)
                    ? Effect.die(
                        new Error(
                          "an evaluator agent takes evaluations only, and --evaluation-store has an agent take them too: choose one",
                        ),
                      )
                    : Option.isSome(flags.units) && Option.isSome(flags.evaluator)
                      ? Effect.die(
                          new Error(
                            "an evaluator agent runs its workers itself: --units and --evaluator don't go together",
                          ),
                        )
                      : Option.isSome(flags.evaluationStore) &&
                          (Option.isNone(flags.units) || Option.isSome(flags.sandbox))
                        ? Effect.die(
                            new Error(
                              "--evaluation-store needs --units without --sandbox: an evaluation's unit is what bounds its memory, and a pull request's runs sandboxed there",
                            ),
                          )
                        : Option.isSome(flags.sandbox) && Option.isNone(flags.units)
                          ? Effect.die(
                              new Error(
                                "--sandbox needs --units, where its jobs get their directories",
                              ),
                            )
                          : pools !== null && !pools.every(Schema.is(Pool))
                            ? Effect.die(
                                new Error(
                                  `--pools names a pool other than ${Pool.literals.join(", ")}`,
                                ),
                              )
                            : Agent.run({
                                ...flags,
                                platform: system,
                                calder: Build.command,
                                slotsFile: Option.getOrNull(flags.slotsFile),
                                memory: Option.getOrNull(flags.memory),
                                each: Option.getOrNull(flags.each),
                                headroom: Option.getOrNull(flags.headroom),
                                reach: Option.getOrNull(flags.reach),
                                admission: Option.getOrNull(flags.admission),
                                evaluator: Option.getOrNull(flags.evaluator),
                                evaluationStore: Option.getOrNull(flags.evaluationStore),
                                units: Option.getOrNull(flags.units),
                                sandbox: Option.getOrNull(flags.sandbox),
                                publish: Option.getOrNull(flags.publish),
                                extraBuildMemory: Option.getOrNull(flags.extraBuildMemory),
                                buildMinFree,
                                reservedBuildMinFree: Option.getOrNull(flags.reservedBuildMinFree),
                                pools,
                                deploys:
                                  Option.isSome(flags.deploys) && Option.isSome(flags.switch)
                                    ? {
                                        host: flags.deploys.value,
                                        switch: flags.switch.value,
                                      }
                                    : null,
                              });
  },
).pipe(Command.withDescription("Run the controller's jobs for this host's platform"));

const gen = Command.make("gen", { dir: repository }, ({ dir }) =>
  Effect.gen(function* () {
    const outputs = yield* Gen.gen(dir, system);
    yield* Console.log(
      `wrote .calder/flake.ts (${outputs.packages.length} packages, ${outputs.checks.length} checks, ${outputs.devShells.length} dev shells)`,
    );

    if (outputs.created) yield* Console.log("wrote .calder/ci.ts with the standard pipeline");
  }),
).pipe(
  Command.withDescription(
    "Write .calder/flake.ts and .calder/tsconfig.json, and the standard .calder/ci.ts if there is none",
  ),
);

const plan = Command.make(
  "plan",
  {
    dir: repository,
    event: Flag.String("event").pipe(
      Flag.withDescription(
        "push[:<branch>], pr[:<number>], closed[:<number>], check[:<ref>], schedule:<cron> or manual[:<json object>] (default push:main)",
      ),
      Flag.withDefault("push:main"),
    ),
    base: Flag.String("base").pipe(
      Flag.withDescription("The branch a pull request or check goes into"),
      Flag.withDefault("main"),
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDescription(
        "Print the plan as JSON, such as for the checks a branch protection should require",
      ),
      Flag.withDefault(false),
    ),
  },
  ({ dir, event, base, json }) =>
    Effect.gen(function* () {
      const parsed = yield* Cli.parseEvent(event, base);
      const pipelineDir = resolve(dir, ".calder");

      // A link from an older `calder gen` may point at a Calder that is gone; planning repairs it.
      if (existsSync(pipelineDir)) Gen.linkCheckout(pipelineDir);
      const project = yield* Load.project(pipelineDir);

      const planned = yield* Calder.plan(project, parsed);

      if (json) {
        const steps = planned.steps.map(({ kind, name, target, needs, after, exits }) => ({
          kind,
          name,
          target,
          needs,
          after,
          exits,
        }));

        yield* Console.log(
          JSON.stringify(
            { event: planned.event, trust: planned.trust, reuse: planned.reuse, steps },
            null,
            2,
          ),
        );

        return yield* Check.checkFiles(dir, project);
      }

      yield* Console.log(
        `${Event.describe(planned.event)}: ${planned.trust}, reuse ${planned.reuse}`,
      );

      for (const step of planned.steps) {
        const deps = [
          ...step.needs.map((n) => `needs ${n}`),
          ...step.exits.map((n) => `exit ${n}`),
          ...step.after.map((n) => `after ${n}`),
        ];

        yield* Console.log(
          `  ${step.kind.padEnd(6)} ${step.name}${step.target ? "" : " (pulled in)"}${deps.length > 0 ? `  ← ${deps.join(", ")}` : ""}`,
        );
      }

      yield* Check.checkFiles(dir, project);
    }),
).pipe(
  Command.withDescription(
    "Show the steps an event would run, without running them; fails when a path or pattern matches no file",
  ),
);

/** `calder audit`: the nightly audit of a project's footprint records, now. */
const audit = Command.make(
  "audit",
  {
    project: Argument.String("project").pipe(
      Argument.withDescription("The project, as calder projects lists it"),
    ),
    url,
  },
  ({ project, url }) =>
    Effect.gen(function* () {
      const client = yield* Remote.client;
      // The controller audits on when the connection drops, and asking again under the same request
      // follows that audit, or gets its result once it ended.
      const request = randomUUID();
      const mismatches = yield* Cli.reconnecting(client.audit({ project, request }));

      if (mismatches.length === 0)
        yield* Console.log(
          `${project}: every footprint record that holds at the default branch's head agrees with a fresh evaluation`,
        );

      for (const m of mismatches) {
        yield* Console.log(
          `${m.attr}: recorded ${m.recorded ?? "nothing"}, evaluated ${m.evaluated ?? "nothing"}; dropped its records`,
        );

        if (m.missed.length > 0)
          yield* Console.log(`  the fresh evaluation also read ${m.missed.join(", ")}`);
      }

      if (mismatches.length > 0)
        return yield* Effect.fail(new Error(`${mismatches.length} records were wrong`));
    }).pipe(Effect.scoped, Effect.provide(Remote.layer(url))),
).pipe(
  Command.withDescription(
    "Evaluate a project's default branch head afresh and drop the footprint records it contradicts",
  ),
);

/** `calder trigger`: a branch head like a push, or with `--inputs` a manual run of the rules taking them. */
const trigger = Command.make(
  "trigger",
  {
    project: Argument.String("project").pipe(
      Argument.withDescription("The project, as calder projects lists it"),
    ),
    branch: Flag.String("branch").pipe(
      Flag.withDescription("The branch whose head to run (default the default branch)"),
      Flag.optional,
    ),
    schedule: Flag.String("schedule").pipe(
      Flag.withDescription(
        "Run what this cron schedule of the project runs, on the default branch",
      ),
      Flag.optional,
    ),
    inputs: Flag.String("inputs").pipe(
      Flag.withDescription(
        'A JSON object, such as {"release":"ios"}; runs the On.manual rules it matches instead',
      ),
      Flag.withSchema(Schema.fromJsonString(Event.Manual.fields.inputs)),
      Flag.optional,
    ),
    url,
  },
  ({ project, branch, schedule, inputs, url }) =>
    Effect.gen(function* () {
      const client = yield* Remote.client;

      const run = yield* client.trigger({
        project,
        ...Option.match(branch, { onNone: () => ({}), onSome: (b) => ({ branch: b }) }),
        ...Option.match(schedule, { onNone: () => ({}), onSome: (cron) => ({ schedule: cron }) }),
        ...Option.match(inputs, { onNone: () => ({}), onSome: (i) => ({ inputs: i }) }),
      });

      const ended = yield* Cli.follow(client, run);

      if (ended.status !== "passed")
        return yield* Effect.fail(new Error(`${ended.id} ${ended.status}`));
    }).pipe(Effect.scoped, Effect.provide(Remote.layer(url))),
).pipe(
  Command.withDescription(
    "Run a branch head, a schedule or manual inputs on the controller and follow it until it ends",
  ),
);

/**
 * `calder check`: runs the working copy the way a pull request would, before anything is pushed for
 * review. Later runs of the same inputs reuse its results.
 */
const check = Command.make(
  "check",
  {
    dir: repository,
    key: Flag.String("key").pipe(
      Flag.withDescription(
        "Names the check, so a newer one under the same key replaces it (default the commit)",
      ),
      Flag.optional,
    ),
    background: Flag.Boolean("background").pipe(
      Flag.withDescription("Start the check and return; it only takes slots nothing else wants"),
      Flag.withDefault(false),
    ),
    release: Flag.Boolean("release").pipe(
      Flag.withDescription(
        "The full check of a release: it goes before other waiting work, and a newer one replaces it",
      ),
      Flag.withDefault(false),
    ),
    url,
  },
  ({ dir, key, background, release, url }) =>
    Effect.gen(function* () {
      const named = yield* Check.keyOf({ key: Option.getOrUndefined(key), release, background });
      const client = yield* Remote.client;

      const submitted = yield* Check.submit(client, resolve(dir), {
        ...(named === undefined ? {} : { key: named }),
        background,
      });

      // A background check runs on its own; its ref stays until the next check under the same key.
      if (background)
        return yield* Console.log(
          `${submitted.run.id} checks ${submitted.copy.sha.slice(0, 12)} in the background`,
        );

      const ended = yield* Cli.follow(client, submitted.run).pipe(
        Effect.ensuring(Check.drop(submitted.copy, submitted.remote, submitted.pushed)),
      );

      if (ended.status !== "passed")
        return yield* Effect.fail(new Error(`the check ${ended.status}`));
    }).pipe(Effect.scoped, Effect.provide(Remote.layer(url))),
).pipe(
  Command.withDescription(
    "Run the working copy (jj or git) like a pull request, before pushing it",
  ),
);

/** `calder watch <root>...`: background checks of the jj workspaces under the roots as their snapshots settle. */
const watch = Command.make(
  "watch",
  {
    roots: Argument.String("root").pipe(
      Argument.withDescription("Directories with jj workspaces below them"),
      Argument.variadic(),
    ),
    settle: Flag.Int("settle").pipe(
      Flag.withDescription(
        "Seconds a snapshot has to stay the same before it is checked (default 120)",
      ),
      Flag.withDefault(120),
    ),
    url,
  },
  ({ roots, settle, url }) =>
    Effect.gen(function* () {
      const client = yield* Remote.client;
      yield* Watch.watch(
        client,
        roots.map((r) => resolve(r)),
        { every: 30_000, settle: settle * 1000 },
      );
    }).pipe(Effect.scoped, Effect.provide(Remote.layer(url))),
).pipe(
  Command.withDescription("Check jj workspaces in the background once their snapshots settle"),
);

/** `calder runs [project]`: recent runs, newest first. */
const runs = Command.make(
  "runs",
  {
    project: Argument.String("project").pipe(
      Argument.withDescription("Only this project's runs"),
      Argument.optional,
    ),
    limit: Flag.Int("limit").pipe(
      Flag.withDescription("How many runs to list (default 20, at most 200)"),
      Flag.withDefault(20),
    ),
    url,
  },
  ({ project, limit, url }) =>
    Effect.gen(function* () {
      const client = yield* Remote.client;

      const listed = yield* client.runs({
        limit,
        ...Option.match(project, { onNone: () => ({}), onSome: (p) => ({ project: p }) }),
      });

      if (listed.runs.length === 0) {
        return yield* Console.log(
          Option.match(project, {
            onNone: () => "no runs yet",
            onSome: (p) => `no runs of ${p}; calder projects lists the projects`,
          }),
        );
      }

      // A running run's failed steps too, which would otherwise show only once it ends.
      const failed = yield* Effect.forEach(
        listed.runs,
        (r) =>
          r.status === "failed" ||
          (r.status === "running" && (r.counts["failed"] ?? 0) + (r.counts["died"] ?? 0) > 0)
            ? client.run({ id: r.id }).pipe(
                Effect.map((d) => Cli.failedSteps(d.steps)),
                Effect.orElseSucceed(() => []),
              )
            : Effect.succeed([]),
        { concurrency: 5 },
      );

      const now = Date.now();

      for (const line of Cli.table(
        listed.runs.map((r, i) => [
          r.id,
          Cli.runStatus(r, failed[i]!, now),
          Event.describe(r.event),
          r.commit.sha.slice(0, 12),
          Cli.ago(now - r.createdAt),
          r.title ?? r.commit.title,
        ]),
      ))
        yield* Console.log(line);
    }).pipe(Effect.scoped, Effect.provide(Remote.layer(url))),
).pipe(
  Command.withDescription(
    "List recent runs with their status, event, commit and age, newest first",
  ),
);

/** `calder projects`: the projects and how their default branch fares. */
const projects = Command.make("projects", { url }, ({ url }) =>
  Effect.gen(function* () {
    const client = yield* Remote.client;
    const overview = yield* client.overview();
    const now = Date.now();

    for (const line of Cli.table(
      overview.projects.map((p) => [
        p.name,
        p.repo,
        p.defaultBranch,
        ...(p.main === null
          ? ["no runs yet", "", ""]
          : [p.main.status, p.main.id, Cli.ago(now - p.main.createdAt)]),
        Cli.delivery(p.delivery, now),
      ]),
    ))
      yield* Console.log(line);
  }).pipe(Effect.scoped, Effect.provide(Remote.layer(url))),
).pipe(
  Command.withDescription(
    "List the projects with the latest run of each default branch, and how far a deploying one's deploy is behind it",
  ),
);

/** `calder hosts`: the hosts agents deploy and what each runs. */
const hosts = Command.make("hosts", { url }, ({ url }) =>
  Effect.gen(function* () {
    const client = yield* Remote.client;
    const overview = yield* client.overview();
    const now = Date.now();

    if (overview.hosts === undefined)
      return yield* Effect.fail(new Error("the controller is too old to list hosts"));

    for (const line of Cli.table(overview.hosts.map((h) => Cli.hostRow(h, now))))
      yield* Console.log(line);

    for (const r of overview.reservations ?? []) yield* Console.log(Cli.reservationLine(r));

    for (const line of Cli.behindLines(overview)) yield* Console.log(line);
  }).pipe(Effect.scoped, Effect.provide(Remote.layer(url))),
).pipe(
  Command.withDescription(
    "List the hosts agents deploy with their agent, the system each runs and boots, when its agent reported it, whether it runs its newest promotion or since when it hasn't, and its last switch; then what each agent's jobs reserved of its memory, and which waiting job it keeps room for; then the agents on another Calder build than the controller's",
  ),
);

const rerun = Command.make(
  "rerun",
  {
    run: runId,
    force: Flag.Boolean("force").pipe(
      Flag.withDescription(
        "Start a new run of the revision that isn't a rerun of this one, so deploys run again; other steps are reused by their key as in any new run of its event, builds included",
      ),
      Flag.withDefault(false),
    ),
    url,
  },
  ({ run, force, url }) =>
    Effect.gen(function* () {
      const client = yield* Remote.client;
      const created = yield* client.rerun({ runId: run, ...(force ? { force } : {}) });
      yield* Console.log(
        created.id === run
          ? `${run} runs its failed steps again, and what they blocked`
          : `${created.id}: ${created.commit.sha.slice(0, 12)} ${created.commit.title}`,
      );
    }).pipe(Effect.scoped, Effect.provide(Remote.layer(url))),
).pipe(
  Command.withDescription(
    "Run a run's failed steps again in the same run, also while it runs, with what they blocked; a run without a failed step runs again as a new run",
  ),
);

/**
 * `calder merge <project> <pr>`: Calder merges the pull request once it is green and up to date with its
 * base, and says where it waits. Without a pull request, the project's merge queue.
 */
const merge = Command.make(
  "merge",
  {
    project: Argument.String("project").pipe(
      Argument.withDescription("The project, as calder projects lists it"),
    ),
    pr: Argument.Int("pr").pipe(
      Argument.withDescription("The pull request number; without it, the queue is listed"),
      Argument.optional,
    ),
    cancel: Flag.Boolean("cancel").pipe(
      Flag.withDescription(
        "Take the pull request out of the merge queue instead; its own run goes on",
      ),
      Flag.withDefault(false),
    ),
    url,
  },
  ({ project, pr, cancel, url }) =>
    Effect.gen(function* () {
      const client = yield* Remote.client;

      if (cancel) {
        if (Option.isNone(pr))
          return yield* Effect.die(
            new Error("--cancel takes a pull request: calder merge --cancel <project> <pr>"),
          );
        yield* client.cancelMerge({ project, pr: pr.value });

        return yield* Console.log(
          `${project} #${pr.value} is out of the merge queue; its own run goes on, and calder merge ${project} ${pr.value} queues it again`,
        );
      }

      if (Option.isNone(pr)) {
        for (const line of Cli.mergeQueue(yield* client.mergeQueue({ project }), Date.now()))
          yield* Console.log(line);

        return;
      }

      const request = yield* client.merge({ project, pr: pr.value });

      // The request stands even when the controller can't say where it waits, such as one that predates the queue's RPC.
      const position = yield* client.mergeQueue({ project }).pipe(
        Effect.map((queue) => Cli.position(queue, pr.value, Date.now())),
        Effect.catchCause(() => Effect.undefined),
      );

      for (const line of Cli.requested(project, request, position)) yield* Console.log(line);
    }).pipe(Effect.scoped, Effect.provide(Remote.layer(url))),
).pipe(
  Command.withDescription(
    "Merge a pull request once it is green and up to date with its base, and say where it waits; without one, list the merge queue",
  ),
);

/** `calder status <run>`: the run and each step's status, with why it failed. */
const status = Command.make("status", { run: runId, url }, ({ run, url }) =>
  Effect.gen(function* () {
    const client = yield* Remote.client;
    const detail = yield* client.run({ id: run });
    const r = detail.run;
    const now = Date.now();
    const total = Cli.took((r.finishedAt ?? now) - r.createdAt);
    const steps = detail.steps;
    yield* Console.log(
      `${r.project} #${r.number} ${Cli.runStatus(r, (r.away?.length ?? 0) > 0 ? Cli.failedSteps(steps) : [], now)}${r.error ? `: ${r.error}` : ""}  ${r.commit.sha.slice(0, 12)} ${r.commit.title}`,
    );

    const critical = steps.filter(
      (s) => s.critical === true && s.queuedAt !== null && s.startedAt !== null,
    );

    yield* Console.log(
      [
        r.finishedAt === null ? `  ${total} so far` : `  took ${total}`,
        r.plannedAt === null || r.plannedAt === undefined
          ? null
          : `planned in ${Cli.took(r.plannedAt - r.createdAt)}`,
        typeof r.planDied === "string" ? `planned twice because ${r.planDied}` : null,
        critical.length === 0
          ? null
          : `the critical path (·) waited ${Cli.took(critical.reduce((sum, s) => sum + s.startedAt! - s.queuedAt!, 0))} for slots`,
      ]
        .filter((part) => part !== null)
        .join("; "),
    );
    const rows = Cli.timings(steps, now);
    const lines = Cli.table(rows);

    for (const [i, step] of steps.filter((s) => s.kind !== "output").entries()) {
      yield* Console.log(
        `  ${lines[i]!.trimEnd()}${Domain.unneeded(step) ? " (not needed: no task that starts from it ran)" : ""}`,
      );

      for (const o of step.outputs)
        yield* Console.log(
          `    ${o.name}: ${url.replace(/\/$/, "")}/${Domain.outputPath(r.id, step.name, o.name)}`,
        );
    }

    // What fills the agents that waiting steps wait for.
    const waits = steps.filter((s) => s.status === "queued").map((s) => s.waiting ?? "");

    if (!waits.some(Cli.waitsForAgent)) return;

    for (const r of Cli.awaited(waits, (yield* client.overview()).reservations ?? []))
      yield* Console.log(`  ${Cli.reservationLine(r)}`);
  }).pipe(Effect.scoped, Effect.provide(Remote.layer(url))),
).pipe(
  Command.withDescription(
    "Show a run's steps with how long each waited and ran, what waiting ones wait for, why failed ones failed, and links to their outputs",
  ),
);

/**
 * `calder logs <run> [step]`: the output of a step, or of every step with its name in front. Of a run
 * that failed, only the steps that failed, unless `--all`.
 */
const logs = Command.make(
  "logs",
  {
    run: runId,
    step: Argument.String("step").pipe(
      Argument.withDescription("Only this step's output"),
      Argument.optional,
    ),
    all: Flag.Boolean("all").pipe(
      Flag.withDescription(
        "Of a run that failed, print every step's output, not only the failed steps'",
      ),
      Flag.withDefault(false),
    ),
    follow: Flag.Boolean("follow").pipe(
      Flag.withDescription(
        "Keep printing new lines until the step ends, or the run without a step",
      ),
      Flag.withAlias("f"),
      Flag.withDefault(false),
    ),
    limit: Flag.Int("limit").pipe(
      Flag.withDescription("How many of the last lines so far to print (default 5000)"),
      Flag.optional,
    ),
    url,
  },
  ({ run, step, all, follow, limit, url }) =>
    Effect.gen(function* () {
      const client = yield* Remote.client;

      const print = (one: string | undefined, prefixed: boolean) =>
        Cli.logs(
          client,
          {
            runId: run,
            follow,
            ...(one === undefined ? {} : { step: one }),
            ...Option.match(limit, { onNone: () => ({}), onSome: (n) => ({ limit: n }) }),
          },
          (line) => {
            const where = [
              prefixed ? line.step : null,
              line.shard === null ? null : `#${line.shard}`,
            ]
              .filter((x) => x !== null)
              .join(" ");

            return Console.log(
              `${where === "" ? "" : `${where} | `}${line.stream === "calder" ? "[calder] " : ""}${line.text}`,
            );
          },
        );

      if (Option.isSome(step)) return yield* print(step.value, false);

      const detail = yield* follow
        ? Cli.reconnecting(client.run({ id: run }))
        : client.run({ id: run });

      const failed = detail.run.status === "failed" && !all ? Cli.failedSteps(detail.steps) : [];

      if (failed.length === 0) return yield* print(undefined, true);
      yield* Console.error(`${run} failed in ${failed.join(", ")}; --all prints every step`);

      for (const name of failed) yield* print(name, true);
    }).pipe(Effect.scoped, Effect.provide(Remote.layer(url))),
).pipe(
  Command.withDescription(
    "Print a step's output, or every step's with its name in front; of a failed run, the failed steps'",
  ),
);

/** `calder wait <run>`: blocks until the run or a step ends, then says how in one line. */
const wait = Command.make(
  "wait",
  {
    run: runId,
    step: Flag.String("step").pipe(
      Flag.withDescription("Wait for this step instead of the whole run"),
      Flag.optional,
    ),
    url,
  },
  ({ run, step, url }) =>
    Effect.gen(function* () {
      const client = yield* Remote.client;

      const end = yield* Cli.wait(client, {
        run,
        ...Option.match(step, { onNone: () => ({}), onSome: (s) => ({ step: s }) }),
      });

      yield* Console.log(end.line);

      if (!end.passed) yield* Effect.sync(() => (process.exitCode = 1));
    }).pipe(Effect.scoped, Effect.provide(Remote.layer(url))),
).pipe(
  Command.withDescription(
    "Wait until a run, or one step of it, ends, and say in one line how; exits 1 unless it passed",
  ),
);

const cancel = Command.make("cancel", { run: runId, url }, ({ run, url }) =>
  Effect.gen(function* () {
    const client = yield* Remote.client;
    yield* client.cancel({ runId: run });
    yield* Console.log(`cancelled ${run}`);
  }).pipe(Effect.scoped, Effect.provide(Remote.layer(url))),
).pipe(Command.withDescription("Cancel a run that hasn't ended"));

const subcommands = [
  controller,
  worker,
  agent,
  gen,
  plan,
  check,
  watch,
  trigger,
  audit,
  runs,
  projects,
  hosts,
  status,
  logs,
  wait,
  rerun,
  cancel,
  merge,
];

const calder = Command.make("calder").pipe(
  Command.withDescription(
    "Calder plans and runs the pipelines in .calder/ci.ts, here or on its controller",
  ),
  Command.withSubcommands(subcommands),
);

/** The parser would answer a mistyped subcommand with the whole help; a list of the subcommands says enough. */
const unknownSubcommand = Effect.suspend(() => {
  const typed = process.argv[2];
  const names: ReadonlyArray<string> = subcommands.map((c) => c.name);

  return typed === undefined || typed.startsWith("-") || names.includes(typed)
    ? Effect.void
    : Effect.fail(
        new Error(`${typed} is not a subcommand; try ${Cli.closest(typed, names).join(", ")}`),
      );
});

// What the controller refuses, runs it doesn't know and failed checks are for people to read: one line, exit code 1.
const told = (e: unknown): e is NotFound | Refused | Error =>
  e instanceof NotFound || e instanceof Refused || e instanceof Error;

unknownSubcommand.pipe(
  Effect.andThen(Command.run(calder, { version: "0.1.0" })),
  // The parser has printed the help and what was wrong with the arguments.
  Effect.catchIf(CliError.isCliError, () => Effect.sync(() => (process.exitCode = 1))),
  Effect.catchIf(told, (e) =>
    Console.error(`calder: ${Operator.explain(e)}`).pipe(
      Effect.andThen(Effect.sync(() => (process.exitCode = 1))),
    ),
  ),
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
);
