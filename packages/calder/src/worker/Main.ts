import { Flake, Calder } from "@calder-ci/core";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Exec from "#/Exec.ts";
import { link, sdkPath } from "#/Gen.ts";
import * as MemoryNeed from "#/MemoryNeed.ts";
import type { Job as JobSpec, JobResult, PlanSpec, RunInfo } from "#/Protocol.ts";
import * as Client from "./Client.ts";
import * as Deploy from "./Deploy.ts";
import * as Egress from "./Egress.ts";
import * as Load from "./Load.ts";
import * as Redact from "./Redact.ts";
import * as Repo from "./Repo.ts";
import {
  checkFiles,
  FetchEnv,
  heldRecords,
  lock as lockFile,
  pullRequestChanges,
  resolve,
  withOwnNix,
} from "./Resolve.ts";
import * as Steps from "./Steps.ts";
import * as Tunnel from "#/Tunnel.ts";

/** The job's unit (`calder-job-<pool>@<id>`) an agent's worker runs in, or null outside one or without cgroup v2. */
const ownUnit = () => {
  const own = /^0::(\/.+)$/m.exec(read("/proc/self/cgroup") ?? "")?.[1]?.trim();

  return own === undefined || !/\/calder-job-[^/]+@[^/]+\.service$/.test(own) ? null : own;
};

/**
 * What the job's unit needs (MemoryNeed): the most it held that the kernel can't reclaim, read once a second
 * while it ran, or more for a job starved at a memory limit: what the controller sizes the step's later jobs
 * by on agents (Agents `memory`). Null for a worker outside such a unit, whose cgroup holds more than the
 * job, and where there is no cgroup v2 to read, as on macOS.
 */
const memoryNeed = (samples: MemoryNeed.Samples | null) => {
  const own = ownUnit();

  return own === null ? null : MemoryNeed.of(own, process.uptime() * 1000, undefined, samples);
};

const read = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};

const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

export const plan = (spec: Extract<JobSpec, { readonly _tag: "Plan" }>) =>
  Effect.gen(function* () {
    const project = yield* Load.project(spec.run.pipelineDir);

    const repo = yield* Repo.make(spec.run.mirror, spec.run.revision);
    const { unchanged, changed } = yield* pullRequestChanges(project, spec.run, repo);

    const planned = yield* Calder.plan(project, spec.run.event, {
      unchanged,
      requiredChecks: spec.requiredChecks,
      trust: spec.run.trust,
    });

    const generated = project.generated.map((ref) => Flake.attrPath(ref, spec.run.system));
    const refused = generated.filter((attr) => Flake.components(attr) === null);

    if (refused.length > 0) {
      return yield* Calder.PlanError.make({
        message: `generated: ${refused.join(", ")}: not an attribute path Calder builds (letters, digits and _'+- per name, or those and . in double quotes)`,
      });
    }

    // What a merge takes from a command's tree has to be a file of the repository's own.
    const badPaths = project.regenerated.flatMap((r) =>
      r.files.length === 0 || r.run.trim() === ""
        ? ["an entry without files or a command"]
        : r.files.filter(
            (file) =>
              file === "" || file.split("/").some((part) => ["", ".", "..", ".git"].includes(part)),
          ),
    );

    if (badPaths.length > 0) {
      return yield* Calder.PlanError.make({
        message: `regenerated: ${badPaths.join(", ")}: each entry needs a command and files at relative paths in the repository`,
      });
    }

    const empty: PlanSpec = {
      version: 1,
      app: null,
      trust: planned.trust,
      reuse: planned.reuse,
      schedules: planned.schedules,
      pushes: planned.pushes,
      generated,
      regenerated: project.regenerated,
      steps: [],
    };

    if (planned.steps.length === 0 && unchanged.size > 0) {
      yield* checkFiles(project, repo, changed);

      return { _tag: "Planned", plan: { ...empty, filtered: true } } satisfies JobResult;
    }

    // A push to a branch no rule names, or only the rules asked for: skip evaluating the flake.
    if (planned.steps.length === 0 || spec.rules === true)
      return { _tag: "Planned", plan: empty } satisfies JobResult;

    if (spec.audit === true) {
      const held =
        spec.records === undefined
          ? undefined
          : yield* heldRecords(planned, spec.run, repo, spec.records);

      return {
        _tag: "Planned",
        plan: { ...empty, ...(held === undefined ? {} : { held }) },
      } satisfies JobResult;
    }

    const plan = yield* resolve(planned, project, spec.run, repo, spec.earlier ?? undefined, {
      records: spec.records,
      changed,
    });

    return {
      _tag: "Planned",
      plan: { ...plan, generated, regenerated: project.regenerated },
    } satisfies JobResult;
  }).pipe(
    Effect.catchTags({
      LoadFailed: (e) =>
        Effect.succeed({ _tag: "PlanFailed", message: e.message } satisfies JobResult),
      PlanError: (e) =>
        Effect.succeed({ _tag: "PlanFailed", message: e.message } satisfies JobResult),
    }),
  );

/**
 * Builds one of the pipeline's `generated` outputs for a merge the merge queue made, and reports its store
 * path, which the controller roots and reads. The flake is the pull request's code, so this runs in the
 * pull-request pool and not as the controller.
 */
export const generate = (spec: Extract<JobSpec, { readonly _tag: "Generate" }>) =>
  Exec.exec([
    "nix",
    "--extra-experimental-features",
    "nix-command flakes",
    "build",
    "--no-link",
    "--print-out-paths",
    "--",
    `${spec.run.flake}#${spec.attr}`,
  ]).pipe(
    Effect.map((built): JobResult => {
      const outputs = built.stdout.trim().split("\n").filter(Boolean);

      if (built.exitCode !== 0) {
        const tail = built.stderr.trim().split("\n").slice(-20).join("\n");

        return { _tag: "Died", message: `nix build exited with ${built.exitCode}: ${tail}` };
      }

      return outputs.length === 1
        ? { _tag: "Generated", output: outputs[0]! }
        : { _tag: "Died", message: `${spec.attr} has ${outputs.length} outputs, not one` };
    }),
  );

/**
 * Runs one of the pipeline's `regenerated` commands for a merge the merge queue made, in an export of the
 * merge's tree, and reports the files it names, which the controller takes into the merge. Each has to be
 * a regular file the command left without conflict markers.
 */
export const regenerate = (spec: Extract<JobSpec, { readonly _tag: "Regenerate" }>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "calder-regenerate-"))),
    (dir) =>
      Effect.gen(function* () {
        const { files, run } = spec.regenerated;

        // The pool's HOME is shared by every pull request, and what the command leaves is committed into
        // another's merge, so it starts from a home and a TMPDIR of its own.
        const tree = join(dir, "tree");
        const home = join(dir, "home");
        const tmp = join(dir, "tmp");

        for (const made of [tree, home, tmp]) mkdirSync(made);

        yield* Exec.run(
          [
            "bash",
            "-c",
            `set -o pipefail; git --git-dir "$1" archive "$2" | tar -x -C "$3"`,
            "calder",
            spec.run.mirror,
            spec.run.revision,
            tree,
          ],
          { env: Repo.gitEnv },
        );

        const ran = yield* Exec.exec(["bash", "-c", run], {
          cwd: tree,
          env: {
            HOME: home,
            TMPDIR: tmp,
            PATH: `${process.env.PATH ?? ""}${Steps.hostPath}`,
            NIX_CONFIG: "experimental-features = nix-command flakes",
          },
        });

        if (ran.exitCode !== 0) {
          const tail = `${ran.stdout}\n${ran.stderr}`.trim().split("\n").slice(-20).join("\n");

          return {
            _tag: "Died",
            message: `${run} exited with ${ran.exitCode}: ${tail}`,
          } satisfies JobResult;
        }

        const taken: Record<string, { content: string; executable: boolean }> = {};

        for (const file of files) {
          const path = join(tree, file);
          const stat = lstatSync(path, { throwIfNoEntry: false });

          if (stat === undefined || !stat.isFile())
            return { _tag: "Died", message: `${run} left no file at ${file}` } satisfies JobResult;
          const content = readFileSync(path);

          if (/^(<{7}|>{7})( |$)/m.test(content.toString("latin1")))
            return {
              _tag: "Died",
              message: `${run} left conflict markers in ${file}`,
            } satisfies JobResult;
          taken[file] = {
            content: content.toString("base64"),
            executable: (stat.mode & 0o111) !== 0,
          };
        }

        return { _tag: "Regenerated", files: taken } satisfies JobResult;
      }),
    (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  );

/**
 * An agent's worker extracts the revision's `.calder/` itself, once per revision, with `node_modules` linked to
 * `sdk`. A copy extracted before a Calder upgrade is linked again, so its ci.ts loads with this Calder's std.
 */
export const pipelineDir = (spec: Extract<JobSpec, { readonly _tag: "Step" }>, sdk: string) =>
  Effect.gen(function* () {
    const job = yield* Client.Job;

    if (job.remote === null) return spec.run.pipelineDir;
    const root = join(job.remote.workspaces, ".revs", spec.run.project, spec.run.revision);
    const dir = join(root, ".calder");

    if (existsSync(join(dir, "ci.ts"))) {
      link(join(dir, "node_modules"), sdk);

      return dir;
    }

    const scratch = `${root}.${job.id}`;
    mkdirSync(scratch, { recursive: true });

    const git = (args: ReadonlyArray<string>) =>
      Exec.run(["git", "--git-dir", join(scratch, "git"), ...args], { env: Client.gitEnv(job) });

    yield* git(["init", "-q", "--bare"]);
    yield* Client.fetching(
      job.remote,
      git(["fetch", "-q", "--no-tags", "--depth=1", spec.run.mirror, spec.run.revision]),
    );
    yield* git([
      "archive",
      `--output=${join(scratch, "pipeline.tar")}`,
      spec.run.revision,
      ".calder",
    ]);
    yield* Exec.run(["tar", "-x", "-C", scratch, "-f", join(scratch, "pipeline.tar")]);
    rmSync(join(scratch, "git"), { recursive: true, force: true });
    link(join(scratch, ".calder", "node_modules"), sdk);

    if (existsSync(root)) rmSync(scratch, { recursive: true, force: true });
    else renameSync(scratch, root);

    return dir;
  });

/**
 * The run as an agent's worker evaluates it: from a full mirror of the project in the agent's
 * workspaces, fetched from the controller, so Nix gets the same source, `lastModified` and `revCount`, and
 * so the same derivations, as from the controller's mirror. A shallow copy would lack `revCount`.
 */
export const evaluatedRun = (spec: Extract<JobSpec, { readonly _tag: "Step" }>) =>
  Effect.gen(function* () {
    const job = yield* Client.Job;

    if (job.remote === null) return spec.run;
    const dir = join(job.remote.workspaces, ".mirrors");
    mkdirSync(dir, { recursive: true });
    const mirror = join(dir, `${spec.run.project}.git`);

    const git = (args: ReadonlyArray<string>) =>
      Exec.run(["git", "--git-dir", mirror, ...args], { env: Client.gitEnv(job) });

    // Jobs of one project share the mirror; a fetch holds it. A fetch killed with its worker left git's
    // own locks, which every later fetch would fail on. Not `.lock`, which a worker from before flock
    // reads as a process id, and would spin on, or remove under a holder.
    yield* lockFile(`${mirror}.flock`);
    const removed = yield* Repo.unlock(mirror);

    if (removed.length > 0)
      yield* job.log("calder", `removed ${removed.join(", ")}, which a killed git left`);

    if (!existsSync(join(mirror, "HEAD"))) {
      yield* git(["init", "-q", "--bare"]);
      // Objects of every revision fetched stay, though no ref points at them.
      yield* git(["config", "gc.auto", "0"]);
    }

    const has = yield* git(["cat-file", "-e", `${spec.run.revision}^{commit}`]).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

    // One ref, moved to the latest revision fetched, so the next fetch sends only what is new: Nix
    // evaluates a commit by its id, and the mirror never collects garbage.
    if (!has)
      yield* Client.fetching(
        job.remote,
        git([
          "fetch",
          "-q",
          "--no-tags",
          "--no-write-fetch-head",
          spec.run.mirror,
          `+${spec.run.revision}:refs/calder/last`,
        ]),
      );

    return { ...spec.run, mirror, flake: `git+file://${mirror}?rev=${spec.run.revision}` };
  }).pipe(Effect.scoped);

export const step = (spec: Extract<JobSpec, { readonly _tag: "Step" }>) =>
  Effect.gen(function* () {
    // An evaluation runs no ci.ts, only Calder's evaluator, but Nix evaluates the run's flake, which can
    // read what this worker's user can and copy it into the store: a pull request's runs in its sandbox.
    if (spec.evaluate !== undefined) {
      const job = yield* Client.Job;
      const run = yield* evaluatedRun(spec);
      // Nix fetches the flake's forge inputs from the controller's mirrors, like a local evaluation.
      const fetching = job.remote === null ? {} : Client.evaluationEnv(spec.run.mirrors, job);

      const { audit } = spec.evaluate;

      const evaluated = Effect.gen(function* () {
        return audit === undefined
          ? yield* Steps.evaluate({ ...spec, run }, spec.evaluate!)
          : yield* Steps.audit({ ...spec, run }, spec.evaluate!, audit);
      });

      return yield* evaluated.pipe(Effect.provideService(FetchEnv, fetching), withOwnNix);
    }

    const project = yield* Load.project(yield* pipelineDir(spec, sdkPath).pipe(Effect.orDie));
    const step = yield* Load.step(project, spec.step);
    const def = step.def;

    if (
      (yield* Client.Job).remote !== null &&
      def._tag !== "Task" &&
      def._tag !== "Setup" &&
      def._tag !== "Build"
    ) {
      return {
        _tag: "Died",
        message: "agents only run tasks, setups and builds",
      } satisfies JobResult;
    }

    switch (def._tag) {
      case "Build":
        return yield* Steps.build(spec, step, Flake.attrPath(def.ref, spec.run.system));
      case "Setup":
        return yield* Steps.setup(spec, step);
      case "Task":
        return yield* Steps.task(spec, step, Steps.values(spec));
      case "Action":
        return yield* Steps.action(spec, project, step);
      case "Output":
        return {
          _tag: "Died",
          message: "outputs are resolved by the controller",
        } satisfies JobResult;
      case "Deploy":
        return {
          _tag: "Died",
          message: "a host deploy runs on the host's agent, which the controller sends it to",
        } satisfies JobResult;
    }
  }).pipe(
    Effect.catchTags({
      LoadFailed: (e) => Effect.succeed({ _tag: "Died", message: e.message } satisfies JobResult),
    }),
  );

/**
 * `calder worker <job>`: fetches the job from the controller, runs it and reports the result. Local
 * workers use the socket and a token file. An agent hands its workers the controller's URL and the token,
 * or, for a worker in its host's unit (`calder agent --units`), a socket (`controller`) that leads to the
 * controller from the unit's own network namespace, and a token file.
 */
export const run = (
  id: string,
  options:
    | { readonly socket: string; readonly tokenFile: string }
    | { readonly remote: Client.Remote; readonly token: string }
    | { readonly controller: string; readonly workspaces: string; readonly tokenFile: string },
) =>
  Effect.gen(function* () {
    // An agent hands its worker the job's token in CALDER_TOKEN, and the job's commands inherit the
    // worker's environment.
    delete process.env.CALDER_TOKEN;

    if (process.env.CALDER_EGRESS !== undefined) yield* Egress.bridge(process.env.CALDER_EGRESS);

    const remote: Client.Remote | null =
      "remote" in options
        ? options.remote
        : "controller" in options
          ? {
              url: `http://127.0.0.1:${(yield* Tunnel.loopback(options.controller)).port}`,
              workspaces: options.workspaces,
              bridged: true,
            }
          : null;

    const token =
      "token" in options ? options.token : readFileSync(options.tokenFile, "utf8").trim();

    return yield* job(id, token, remote, "controller" in options).pipe(
      Effect.provide(
        remote === null
          ? Client.layerClient((options as { readonly socket: string }).socket)
          : Client.layerClientRemote(remote),
      ),
    );
  }).pipe(Effect.scoped);

/**
 * The run as a worker in a unit of an agent's host sees it, which reaches the controller only through its
 * agent's socket at `url`: the project's mirror, and an evaluation's flake inputs, which Runs.ts
 * `forEvaluator` names by the controller's `/git/` URLs.
 */
export const throughAgent = (run: RunInfo, url: string): RunInfo => ({
  ...run,
  mirror: `${url}/git/${run.project}.git`,
  mirrors: Object.fromEntries(
    Object.entries(run.mirrors).map(([input, target]) => [
      input,
      /^https?:\/\/[^/]+\/git\/[^/]+$/.test(target)
        ? `${url}/git/${target.slice(target.lastIndexOf("/") + 1)}`
        : target,
    ]),
  ),
});

/** Runs the job; a `bridged` worker reaches the controller's mirrors through its agent's socket too. */
const job = (id: string, token: string, remote: Client.Remote | null, bridged: boolean) =>
  Effect.gen(function* () {
    const connected = yield* Client.make(id, token, remote);
    const fetched = yield* Client.reconnecting(connected.client.job({ job: id, token }));

    // An apply reads no repository, so it has no run.
    const spec =
      bridged && remote !== null && fetched._tag !== "Apply"
        ? { ...fetched, run: throughAgent(fetched.run, remote.url) }
        : fetched;

    if (spec._tag !== "Apply") Object.assign(process.env, Repo.insteadOf(spec.run.mirrors));

    // Nothing the job prints, says or fails with leaves the worker with its secrets or its token in it.
    const redact = Redact.make([
      ...(spec._tag === "Step" ? Object.values(spec.secrets) : []),
      token,
    ]);

    const job: Client.Job["Service"] = {
      ...connected,
      client: {
        ...connected.client,
        pullRequestComment: (payload) =>
          connected.client.pullRequestComment({ ...payload, markdown: redact(payload.markdown) }),
        giteaDispatch: (payload) =>
          connected.client.giteaDispatch({
            ...payload,
            inputs: Object.fromEntries(
              Object.entries(payload.inputs).map(([k, v]) => [k, redact(v)]),
            ),
          }),
      },
      emit: (event) => connected.emit(Redact.event(redact, event)),
      log: (stream, text) => connected.log(stream, redact(text)),
      redact,
    };

    // On an agent; the controller reads its own jobs' units itself (Jobs `follow`).
    const unit = remote === null ? null : ownUnit();
    let samples: MemoryNeed.Samples | null = null;

    if (unit !== null)
      yield* Effect.sync(() => {
        samples = MemoryNeed.add(samples, MemoryNeed.reading(join("/sys/fs/cgroup", unit)));
      }).pipe(Effect.repeat(Schedule.spaced("1 second")), Effect.forkScoped);

    const result: JobResult = yield* (
      spec._tag === "Plan"
        ? withOwnNix(plan(spec))
        : spec._tag === "Generate"
          ? withOwnNix(generate(spec))
          : spec._tag === "Regenerate"
            ? withOwnNix(regenerate(spec))
            : spec._tag === "Apply"
              ? Deploy.apply(spec)
              : step(spec)
    ).pipe(
      Effect.provideService(Client.Job, job),
      Effect.catchCause((cause) =>
        Effect.succeed({ _tag: "Died", message: Cause.pretty(cause) } satisfies JobResult),
      ),
    );

    const need = memoryNeed(samples);

    if (need !== null && need.starved !== null)
      yield* job.log(
        "calder",
        `the job held ${gib(need.peak)} under a memory limit of ${gib(need.starved.limit)} and stalled on memory for ${Math.round(need.starved.stalled * 100)}% of its run, so its step counts as needing ${gib(need.bytes)}`,
      );

    yield* job.flush;
    const memoryPeakBytes = need?.bytes ?? null;
    yield* Client.reconnecting(
      job.client.finish({
        job: id,
        token,
        result: Redact.result(redact, result),
        ...(memoryPeakBytes === null ? {} : { memoryPeakBytes }),
      }),
    );
  }).pipe(Effect.scoped);
