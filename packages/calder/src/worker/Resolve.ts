import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { availableParallelism, homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Cmd, Event, Files, Flake, Calder, Step } from "@calder-ci/core";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { randomBytes } from "node:crypto";
import * as Evaluators from "#/Evaluators.ts";
import * as Exec from "#/Exec.ts";
import { sha256 } from "#/Keys.ts";
import { nixSettings } from "#/NixSettings.ts";
import { held, rootDerivations } from "#/Roots.ts";
import { malformed, only } from "#/StorePaths.ts";
import {
  appAttr,
  type Mismatch,
  type PlannedStep,
  type PlanSpec,
  type Records,
  type RunInfo,
} from "#/Protocol.ts";
import { Job } from "./Client.ts";
import * as Footprint from "./Footprint.ts";
import * as Heartbeat from "./Heartbeat.ts";
import * as Imports from "./Imports.ts";
import * as Policies from "./Policies.ts";
import * as Repo from "./Repo.ts";
import type { Repo as RepoAt } from "./Repo.ts";

/**
 * What every workspace package reads at the root: the files there except docs (manifests, lockfiles,
 * shared configs such as `tsconfig.base.json`) and the fleet's `.ci/` contract.
 */
const rootFiles = (repo: RepoAt) =>
  Effect.map(repo.files, (all) => [
    ...all.filter((f) => !f.includes("/") && !/\.mdx?$/i.test(f)),
    ".ci",
  ]);

interface Manifest {
  readonly dir: string;
  readonly name: string;
  readonly deps: ReadonlyArray<string>;
}

const workspaceGlobs = (repo: RepoAt) =>
  Effect.gen(function* () {
    const yaml = yield* repo.show("pnpm-workspace.yaml");

    if (yaml !== undefined) {
      const globs: Array<string> = [];
      let inPackages = false;

      for (const line of yaml.split("\n")) {
        if (/^packages:\s*$/.test(line)) inPackages = true;
        else if (inPackages && /^\s+-\s+/.test(line))
          globs.push(
            line
              .replace(/^\s+-\s+/, "")
              .replace(/^["']|["']$/g, "")
              .trim(),
          );
        else if (inPackages && /^\S/.test(line)) inPackages = false;
      }

      return globs;
    }

    const pkg = yield* repo.show("package.json");

    if (pkg === undefined) return [];

    const json = JSON.parse(pkg) as {
      workspaces?: ReadonlyArray<string> | { packages?: ReadonlyArray<string> };
    };

    const ws = json.workspaces;

    return Array.isArray(ws)
      ? ws
      : ((ws as { packages?: ReadonlyArray<string> } | undefined)?.packages ?? []);
  });

const manifests = (repo: RepoAt) =>
  Effect.gen(function* () {
    const globs = (yield* workspaceGlobs(repo)).filter((g) => !g.startsWith("!"));
    const files = yield* repo.files;
    const matchers = globs.map((g) => Files.globToRegExp(`${g.replace(/\/+$/, "")}/package.json`));

    const paths = files.filter(
      (f) => f.endsWith("package.json") && matchers.some((m) => m.test(f)),
    );

    const out: Array<Manifest> = [];

    for (const path of paths) {
      const text = yield* repo.show(path);

      if (text === undefined) continue;
      const json = JSON.parse(text) as Record<string, unknown>;

      const deps = [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies",
      ].flatMap((k) => Object.keys((json[k] ?? {}) as Record<string, string>));

      out.push({
        dir: path.slice(0, -"/package.json".length),
        name: String(json.name ?? path),
        deps,
      });
    }

    return out;
  });

const graphs = new WeakMap<RepoAt, Imports.Graph>();

/** One import graph per revision, however many tasks ask. */
const graphOf = (repo: RepoAt) =>
  Effect.suspend(() => {
    const known = graphs.get(repo);

    if (known !== undefined) return Effect.succeed(known);

    return manifests(repo).pipe(
      Effect.flatMap((ws) =>
        Imports.make(
          repo,
          ws.map((m) => m.dir),
        ),
      ),
      Effect.tap((graph) => Effect.sync(() => graphs.set(repo, graph))),
    );
  });

/** Concrete paths for a `Files` value at the revision. Directories stay directories. */
export const paths = (
  repo: RepoAt,
  files: Files.Files,
): Effect.Effect<ReadonlyArray<string>, Exec.ExecError, Exec.Spawner> =>
  Effect.gen(function* () {
    switch (files._tag) {
      case "All":
        return ["."];
      case "Of":
        return files.paths;
      case "Glob":
        return (yield* repo.files).filter(Files.matcher(files.patterns));
      case "Imports": {
        const graph = yield* graphOf(repo);

        return [...(yield* graph.closure(graph.match(files.patterns), files))].toSorted();
      }

      case "Union":
        return (yield* Effect.forEach(files.members, (m) => paths(repo, m))).flat();
      case "Optional":
        return yield* paths(repo, files.files);
      case "Workspace": {
        if (files.dirs.includes(".")) return ["."];
        const all = yield* manifests(repo);
        const byName = new Map(all.map((m) => [m.name, m]));
        const byDir = new Map(all.map((m) => [m.dir, m]));
        const seen = new Set<string>();

        const visit = (m: Manifest) => {
          if (seen.has(m.dir)) return;
          seen.add(m.dir);

          for (const dep of m.deps) {
            const target = byName.get(dep);

            if (target !== undefined) visit(target);
          }
        };

        for (const dir of files.dirs) {
          const m = byDir.get(dir);

          if (m !== undefined) visit(m);
          else seen.add(dir);
        }

        return [...(yield* rootFiles(repo)), ...[...seen].toSorted()];
      }
    }
  });

/** The paths and patterns of `files` that match nothing at the revision, except `optional` ones. */
const unmatched = (
  candidates: RepoAt["files"],
  files: Files.Files,
): Effect.Effect<ReadonlyArray<Files.Unmatched>, Exec.ExecError, Exec.Spawner> =>
  Effect.gen(function* () {
    switch (files._tag) {
      case "All":
      case "Optional":
        return [];
      case "Of":
      case "Workspace": {
        const all = yield* candidates;

        return (files._tag === "Of" ? files.paths : files.dirs)
          .filter(
            (path) => path !== "." && !all.some((f) => f === path || f.startsWith(`${path}/`)),
          )
          .map((pattern) => ({ pattern, negated: false }));
      }

      case "Glob":
      case "Imports":
        return Files.unmatched(files.patterns, yield* candidates);
      case "Union":
        return (yield* Effect.forEach(files.members, (m) => unmatched(candidates, m))).flat();
    }
  });

/**
 * Fails the plan when a path or pattern the project wrote matches no file: its key would never change.
 * Every task's and setup's files count, also those of steps this event doesn't run.
 */
export const checkFiles = (project: Calder.Project, repo: RepoAt) =>
  Effect.gen(function* () {
    const universe = yield* Calder.universe(project);

    const written = [
      ...(project.shared === undefined
        ? []
        : [["the project's shared files", project.shared] as const]),
      ...[...universe.values()].flatMap((step) => {
        const def = step.def;

        if (def._tag === "Setup") return [[`${step.name}'s inputs`, def.inputs] as const];

        if (def._tag !== "Task") return [];

        return [
          [`${step.name}'s inputs`, def.inputs] as const,
          ...(def.each === undefined ? [] : [[`${step.name}'s each`, def.each] as const]),
          ...(def.shards?.split === undefined
            ? []
            : [[`${step.name}'s shards.split`, def.shards.split] as const]),
        ];
      }),
    ];

    const found = (yield* Effect.forEach(written, ([where, files]) =>
      Effect.map(unmatched(repo.files, files), (patterns) =>
        patterns.map((u) => ({ ...u, where })),
      ),
    )).flat();

    const listed = (negated: boolean) =>
      found
        .filter((u) => u.negated === negated)
        .map((u) => `${JSON.stringify(u.pattern)} (${u.where})`);

    const [missing, removed] = [listed(false), listed(true)];

    if (found.length > 0) {
      const what = [
        ...(missing.length === 0 ? [] : [`No file matches ${missing.join(", ")}.`]),
        ...(removed.length === 0
          ? []
          : [
              `${removed.join(", ")} ${removed.length === 1 ? "matches" : "match"} only files the negations leave out.`,
            ]),
      ];

      return yield* Calder.PlanError.make({
        message: `${what.join(" ")} Fix the path or pattern, or wrap files that may be missing in Files.optional(...).`,
      });
    }
  });

/** The Linux systems whose agents take each other's portable tasks (Runs.ts `place`). */
const linuxSystems: ReadonlyArray<string> = ["aarch64-linux", "x86_64-linux"];

/**
 * Whether a task may run on an agent of another Linux system than the run's, in that system's dev shell: one
 * that offloads by default, not one that runs on agents only (`offload: "always"`), whose toolchain is its
 * agents' hosts', and makes or reaches nothing that depends on where it ran, so no outputs, artifacts, lease,
 * secrets or preview, and whose setup has no platform of its own. Its shells name an output of each system,
 * not one attribute (`Flake.attr`), and its command interpolates only tasks' and actions' values: a build's
 * or an output's store path holds binaries of the run's system.
 */
export const portable = (
  def: Extract<Step.Any["def"], { readonly _tag: "Task" }>,
  preview: boolean,
) =>
  def.shell !== undefined &&
  def.shell.output !== "attr" &&
  def.platform === undefined &&
  def.offload === undefined &&
  !preview &&
  Object.keys(def.outputs).length === 0 &&
  Object.keys(def.artifacts).length === 0 &&
  def.lease === undefined &&
  Step.taskSecrets(def).length === 0 &&
  Step.taskCommand(def).steps.every((s) => s.def._tag === "Task" || s.def._tag === "Action") &&
  (def.setup === undefined ||
    (def.setup.def._tag === "Setup" &&
      def.setup.def.platform === undefined &&
      def.setup.def.shell?.output !== "attr"));

/**
 * A key for every file of a task's `each`: the task's own key base (with its setup's key), the file,
 * everything it imports and its package's data files. `nix` marks a file that may call the host's Nix, itself
 * or through what it imports: which host runs it, the plan can't know (Runs.ts `eachTask`).
 */
const eachKeys = (repo: RepoAt, written: Files.Files, keyBase: string) =>
  Effect.gen(function* () {
    // `optional` only lets the patterns match nothing.
    const each = written._tag === "Optional" ? written.files : written;
    const graph = yield* graphOf(repo);

    const entries =
      each._tag === "Imports" || each._tag === "Glob"
        ? graph.match(each.patterns)
        : [...new Set(yield* paths(repo, each))].toSorted();

    const byEntry =
      each._tag === "Imports"
        ? yield* graph.closures(entries, each)
        : new Map(entries.map((e) => [e, [e]] as const));

    const closures = entries.map((entry) => byEntry.get(entry) ?? [entry]);
    const blobs = new Map((yield* repo.entries).map((e) => [e.path, e.oid]));
    const dirs = [...new Set(closures.flatMap((c) => c.filter((p) => !blobs.has(p))))];
    const trees = yield* repo.objectIds(dirs);
    const id = (path: string) => blobs.get(path) ?? trees.get(path) ?? null;
    const data = new Map<string, string>();

    const dataKey = (dir: string) => {
      let key = data.get(dir);

      if (key === undefined) {
        key = sha256(graph.data(dir).map((p) => [p, id(p)]));
        data.set(dir, key);
      }

      return key;
    };

    return entries.map((file, i) => ({
      file,
      key: sha256({
        keyBase,
        file,
        closure: [...closures[i]!].toSorted().map((p) => [p, id(p)]),
        data: dataKey(graph.packageOf(file)),
      }),
      always: graph.always(file),
      ...(closures[i]!.some(graph.nix) ? { nix: true } : {}),
    }));
  });

/** Files whose change means dependencies must be set up again. */
const dependencyFiles = [
  /(^|\/)package\.json$/,
  /(^|\/)(pnpm-lock\.yaml|pnpm-workspace\.yaml|bun\.lockb?|package-lock\.json|yarn\.lock|\.npmrc|\.?pnpmfile\.cjs)$/,
  /(^|\/)(composer\.json|composer\.lock|Cargo\.lock|uv\.lock|go\.sum|Gemfile\.lock|pyproject\.toml|requirements[^/]*\.txt)$/,
  /^patches\//,
  /^\.ci\//,
  /^flake\.lock$/,
];

export interface Derivation {
  readonly drv: string;
  readonly out: string;
  readonly system: string;
}

/**
 * How a flake reads a commit: `self.rev`, `self.shortRev`, `self.lastModified`, `self.lastModifiedDate`
 * and its day, the usual substring of it. `self.revCount` is a small number, found in any closure by
 * chance, so `fromEarlier` looks for its name in the flake's sources instead.
 */
export const marksOf = (revision: string, committed: number) => {
  const date = new Date(committed * 1000).toISOString().replace(/[-:T]/g, "").slice(0, 14);

  return [revision, revision.slice(0, 7), String(committed), date, date.slice(0, 8)];
};

/** The repository's cache file: the derivations of its last planned revision and the app its flake declares. */
interface Cached {
  readonly flake: string;
  readonly derivations: Record<string, Derivation | null>;
  /** `lib.project.project`, once a plan of this revision read it. */
  readonly app?: string | null;
}

/**
 * Whether any derivation in the closure of `drvs` mentions one of `marks`, so the flake read the commit
 * and another commit of the same tree evaluates to other derivations. A mark that turns up by chance,
 * or a closure that can't be read, only costs an evaluation.
 */
const readsCommit = (drvs: ReadonlyArray<string>, marks: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (drvs.length === 0) return false;

    // A path nix-store wasn't asked about can't be shown not to.
    if (only(drvs).length !== drvs.length) return true;

    const closure = (yield* Exec.run(["nix-store", "--query", "--requisites", ...only(drvs)]))
      .split("\n")
      .filter((p) => p.endsWith(".drv"));

    return yield* Effect.try(() =>
      closure.some((drv) => {
        const text = readFileSync(drv, "utf8");

        return marks.some((mark) => text.includes(mark));
      }),
    );
  }).pipe(Effect.orElseSucceed(() => true));

/**
 * The derivations an earlier commit with the same root tree evaluated to (`Earlier`, which the controller
 * hands a plan from runs this run may reuse), of those of `attrs` it evaluated, when they are still in the
 * store and don't mention that commit. A merge of a pull request that was up to date then evaluates only
 * what the pull request's rules didn't need, such as the dev shells of its deploys: t3code planned its
 * merges in two minutes, mostly evaluating.
 */
export const fromEarlier = (
  earlier: Earlier,
  attrs: ReadonlyArray<string>,
  revision: {
    /** When the earlier commit was committed, or None when that couldn't be read. */
    readonly committed: Option.Option<number>;
    /** The flake's Nix sources at this revision, by path. */
    readonly nix: ReadonlyMap<string, string>;
  },
  log: Log = () => Effect.void,
) =>
  Effect.gen(function* () {
    const covered = attrs.filter((attr) => attr in earlier.derivations);

    if (covered.length === 0 || Option.isNone(revision.committed)) return undefined;
    const counting = [...revision.nix].find(([, text]) => text.includes("revCount"));

    if (counting !== undefined) {
      yield* log(
        `${counting[0]} reads revCount, which differs for every commit, so the flake is evaluated again`,
      );

      return undefined;
    }

    const committed = revision.committed.value;

    const drvs = covered.flatMap((attr) =>
      earlier.derivations[attr] ? [earlier.derivations[attr].drv] : [],
    );

    if (only(drvs).length !== drvs.length) return undefined;

    if (
      drvs.length > 0 &&
      (yield* Exec.exec(["nix-store", "--check-validity", ...only(drvs)])).exitCode !== 0
    )
      return undefined;
    const short = earlier.revision.slice(0, 12);

    if (yield* readsCommit(drvs, marksOf(earlier.revision, committed))) {
      yield* log(
        `${short} has the same tree, but its derivations mention that commit, so the flake is evaluated again`,
      );

      return undefined;
    }

    const which =
      covered.length === attrs.length
        ? "them"
        : `${covered.length} of the ${attrs.length} attributes`;

    yield* log(
      `${short} has the same tree, and its derivations don't mention that commit, so this plan reuses ${which}`,
    );

    return new Map(covered.map((attr) => [attr, earlier.derivations[attr] ?? null]));
  });

/** What an earlier plan of the same tree evaluated, from a run this one may reuse. */
export interface Earlier {
  readonly revision: string;
  readonly derivations: Readonly<Record<string, Derivation | null>>;
  /** Absent when this run may not take it. */
  readonly app?: string | null | undefined;
}

/** What a plan evaluated: each attribute's derivation, null for one that throws, and Nix's reason for those that failed. */
export interface Evaluated {
  readonly derivations: ReadonlyMap<string, Derivation | null>;
  readonly errors: ReadonlyMap<string, string>;
  /** Attributes that outgrew the budget in an evaluator of their own, which their builds would swap as much for. */
  readonly tooLarge: ReadonlyMap<string, TooLarge>;
  /** The footprints its evaluators recorded, when it had a recorder. */
  readonly recorded?: Records;
  /** The most resident bytes one evaluator held, absent for cache hits. */
  readonly peak?: number;
}

/**
 * Evaluates the missing derivations in shards that share the job's memory budget (`evaluate`).
 *
 * A revision evaluates to the same derivations every time, and `--expr` bypasses Nix's eval cache:
 * a schedule that plans an unchanged head evaluated infra's hosts again each hour, 6.5 GB for four
 * minutes. `cacheDir` keeps one file per repository with the derivations of its last planned revision.
 * A plan of that revision whose attributes it holds, such as a schedule's subset of a push's, reuses
 * them while they are still in the store. Plans of one repository take turns: on srv-2 a push and a
 * schedule of the same head once evaluated infra side by side and swapped the host into a stall.
 */
export const derivations = (
  run: RunInfo,
  attrs: ReadonlyArray<string>,
  cacheDir: string | null = defaultCacheDir,
  log: Log = () => Effect.void,
  memory: Memory = jobMemory(),
  options: {
    /** Records footprints of what it evaluates. */
    readonly recorder?: Recorder | undefined;
    /** How often a running evaluator says what it does. */
    readonly heartbeat?: Heartbeat.Cadence;
  } = {},
) =>
  Effect.suspend(() => {
    // An attribute path outside the grammar (Flake.components) never reaches Nix: it evaluates to nothing.
    const refused = attrs.filter((attr) => Flake.components(attr) === null);
    const valid = attrs.filter((attr) => !refused.includes(attr));

    const of = (some: ReadonlyArray<string>) =>
      derivationsOf(run, some, cacheDir, log, memory, options);

    return Effect.map(
      of(valid).pipe(Effect.flatMap((result) => evaluatedAgain(result, of, log))),
      (result): Evaluated =>
        refused.length === 0
          ? result
          : {
              ...result,
              derivations: new Map([
                ...result.derivations,
                ...refused.map((attr) => [attr, null] as const),
              ]),
              errors: new Map([
                ...result.errors,
                ...refused.map(
                  (attr) => [attr, `${attr} is not an attribute path Calder evaluates`] as const,
                ),
              ]),
            },
    );
  });

/**
 * On an agent, evaluates once more the attributes whose derivation has no root, as a collection took it or
 * its root failed: `nix eval` can exit, and stop holding what it wrote, before the worker has rooted its last
 * reports. The retry may evaluate one to another derivation, so its footprints replace theirs. Fails when one
 * still has no root.
 */
const evaluatedAgain = (
  result: Evaluated,
  of: (attrs: ReadonlyArray<string>) => ReturnType<typeof derivationsOf>,
  log: Log,
) =>
  Effect.gen(function* () {
    const dir = yield* DerivationRoots;

    if (dir === null) return result;

    const unrooted = (evaluated: Evaluated) =>
      Effect.map(held(dir), (roots) =>
        [...evaluated.derivations].flatMap(([attr, d]) =>
          d !== null && !roots.has(d.drv) ? [attr] : [],
        ),
      );

    const lost = new Set(yield* unrooted(result));

    if (lost.size === 0) return result;
    yield* log(
      `the derivations of ${lost.size} attributes have no root, as a collection took them or their root failed, so they are evaluated again`,
    );
    const again = yield* of([...lost]);
    const peak = Math.max(result.peak ?? 0, again.peak ?? 0);

    const recorded = merge(
      result.recorded && {
        ...result.recorded,
        evaluations: result.recorded.evaluations.filter((e) => !lost.has(e.attr)),
      },
      again.recorded && {
        footprints: again.recorded.footprints.map((f) => ({ ...f, id: `again-${f.id}` })),
        evaluations: again.recorded.evaluations.map((e) => ({
          ...e,
          footprint: `again-${e.footprint}`,
        })),
      },
    );

    const merged: Evaluated = {
      derivations: new Map([
        ...[...result.derivations].filter(([attr]) => !lost.has(attr)),
        ...again.derivations,
      ]),
      errors: new Map([...result.errors, ...again.errors]),
      tooLarge: new Map([...result.tooLarge, ...again.tooLarge]),
      ...(recorded === undefined ? {} : { recorded }),
      ...(peak === 0 ? {} : { peak }),
    };

    const still = yield* unrooted(merged);

    if (still.length > 0) return yield* Unrooted.make({ attrs: still });

    return merged;
  });

/** Attributes whose derivations have no root even after they were evaluated again (`evaluatedAgain`). */
class Unrooted extends Schema.TaggedError<Unrooted>("calder/Unrooted")("Unrooted", {
  attrs: Schema.Array(Schema.String),
}) {
  override get message() {
    const more = this.attrs.length > 10 ? ` and ${this.attrs.length - 10} more` : "";

    return (
      `The derivations of ${this.attrs.slice(0, 10).join(", ")}${more} have no root even after they were evaluated ` +
      "again, so a collection could take them before the push, and nothing is pushed. The log says why each root failed."
    );
  }
}

const derivationsOf = (
  run: RunInfo,
  attrs: ReadonlyArray<string>,
  cacheDir: string | null,
  log: Log,
  memory: Memory,
  options: Parameters<typeof derivations>[5] & object,
) =>
  attrs.length === 0
    ? Effect.succeed<Evaluated>({ derivations: new Map(), errors: new Map(), tooLarge: new Map() })
    : cached(run, cacheDir, (entry) =>
        Effect.gen(function* () {
          const known = entry?.derivations ?? {};

          // What the cache holds and the store still has; entries cached before derivations carried their
          // system don't count. Only the rest is evaluated, so an attribute that keeps failing costs its own
          // evaluation, not every attribute's.
          const cachedHere = attrs.filter(
            (attr) => attr in known && (known[attr] === null || known[attr]?.system !== undefined),
          );

          const drvs = cachedHere.flatMap((attr) => (known[attr] ? [known[attr].drv] : []));

          // A check that fails, such as on the daemon's error, leaves them all unknown: they are evaluated.
          const invalid =
            drvs.length === 0
              ? new Set<string>()
              : yield* Exec.exec([
                  "nix-store",
                  "--check-validity",
                  "--print-invalid",
                  ...only(drvs),
                ]).pipe(
                  Effect.map((checked) =>
                    checked.exitCode === 0
                      ? new Set([
                          ...drvs.filter((d) => only([d]).length === 0),
                          ...checked.stdout.split("\n").filter(Boolean),
                        ])
                      : new Set(drvs),
                  ),
                );

          const hits = new Map(
            cachedHere
              .filter((attr) => !known[attr] || !invalid.has(known[attr].drv))
              .map((attr) => [attr, known[attr] ?? null]),
          );

          const holding = yield* kept(
            [...hits.values()].flatMap((d) => (d === null ? [] : [d.drv])),
            log,
          );

          const reported = yield* Reported;

          for (const [attr, d] of hits)
            if (d !== null && holding.has(d.drv)) yield* reported(attr, d);
          const missing = attrs.filter((attr) => !hits.has(attr));

          if (missing.length === 0)
            return {
              result: { derivations: hits, errors: new Map(), tooLarge: new Map() } as Evaluated,
              entry: {},
            };

          const evaluated = yield* evaluate(
            run.flake,
            missing,
            memory,
            log,
            options.heartbeat ?? Heartbeat.cadence,
            options.recorder,
          );

          const result: Evaluated = {
            derivations: new Map([...hits, ...evaluated.derivations]),
            errors: evaluated.errors,
            tooLarge: evaluated.tooLarge,
            ...(evaluated.recorded === undefined ? {} : { recorded: evaluated.recorded }),
            // An evaluator whose memory nothing measured held none that counts.
            ...(evaluated.peak === undefined || evaluated.peak === 0
              ? {}
              : { peak: evaluated.peak }),
          };

          return {
            result,
            entry: { derivations: { ...known, ...Object.fromEntries(evaluated.derivations) } },
          };
        }),
      );

/** Where the plan says what it reused or evaluated: the plan job's log. */
type Log = (text: string) => Effect.Effect<void>;

/** The app the flake's `lib.project` declares, or null; cached like the derivations. */
export const appOf = (
  run: RunInfo,
  cacheDir: string | null = defaultCacheDir,
  recorder?: Recorder,
) =>
  cached(run, cacheDir, (entry) =>
    Effect.gen(function* () {
      if (entry?.app !== undefined)
        return { result: { app: entry.app, recorded: undefined }, entry: {} };

      if (recorder === undefined) {
        const app = yield* Exec.run([
          "nix",
          "eval",
          "--raw",
          `${run.flake}#lib.project.project`,
        ]).pipe(
          Effect.map((name) => name.trim() || null),
          Effect.orElseSucceed(() => null),
        );

        return { result: { app, recorded: undefined }, entry: { app } };
      }

      const scratch = mkdtempSync(join(tmpdir(), "calder-footprint-"));
      // Recorded like an attribute, so a plan whose footprint of it holds needs no Nix for it either.
      const expr = `let p = (builtins.getFlake ${nixString(recorder.url)}).lib.project.project or null; in if builtins.isString p then p else null`;

      const out = yield* Exec.exec(
        [...straced(join(scratch, "trace")), "nix", "eval", "--json", "--expr", expr],
        {
          env: { ...process.env, ...cacheAt(join(scratch, "cache")) },
        },
      ).pipe(Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "", stderr: "" })));

      const trace = yield* Effect.sync(() => {
        try {
          return Footprint.parseTrace(
            readFileSync(join(scratch, "trace"), "utf8"),
            recorder.source,
            recorder.nonce,
          );
        } catch {
          return undefined;
        } finally {
          rmSync(scratch, { recursive: true, force: true });
        }
      });

      const app = out.exitCode === 0 ? (JSON.parse(out.stdout) as string | null) || null : null;

      const pass =
        out.exitCode === 0 && trace !== undefined
          ? Footprint.footprints({ ...trace, marks: [trace.touches.length] }, recorder.at)
          : undefined;

      const count = pass?.counts[0];

      const kept =
        pass === undefined || count === undefined || count === null
          ? []
          : yield* vetted(recorder, [
              {
                attr: appAttr,
                index: 0,
                count,
                entries: pass.entries,
                derivation: null,
                outside: trace!.outside.map(([p]) => p),
              },
            ]);

      const recorded: Records | undefined =
        pass === undefined || count === undefined || count === null || kept.length === 0
          ? undefined
          : {
              footprints: [{ id: "app", revision: recorder.revision, entries: pass.entries }],
              evaluations: [
                {
                  attr: appAttr,
                  footprint: "app",
                  count,
                  digest: Footprint.digest(recorder.at, pass.entries, count, recorder.context),
                  derivation: null,
                  app,
                },
              ],
            };

      return { result: { app, recorded }, entry: { app } };
    }),
  );

const defaultCacheDir = join(homedir(), ".cache", "calder");

/**
 * Gives the job's process, and so every Nix command of it, Nix's caches, configuration (nix.conf, the flake
 * registry), data (the flake settings someone trusted) and state in a fresh directory, removed when the scope
 * closes, and git commands no global git configuration (Nix's libgit2 may still read the home's
 * ~/.gitconfig, which can't change the objects it reads). A plan's or build evaluation's job runs Nix in a pull request's
 * pool's home, which every same-repo pull request's job may write to: a nix.conf left there could change
 * what the flake evaluates to, and a fetcher cache entry could map a revision another push will have to a
 * source put in the store, which the plan then evaluates as that revision's (`recorder`). A trusted run may
 * take what such a plan evaluated. Nix 2.34 reads NIX_USER_CONF_FILES before the config homes, and each
 * NIX_*_HOME before its XDG_*_HOME.
 */
export const ownNix = Effect.acquireRelease(
  Effect.sync(() => {
    const dir = mkdtempSync(join(tmpdir(), "calder-nix-"));

    const env: Record<string, string> = {
      NIX_USER_CONF_FILES: join(dir, "nix.conf"),
      GIT_CONFIG_GLOBAL: "/dev/null",
    };

    for (const kind of ["cache", "config", "data", "state"]) {
      env[`XDG_${kind.toUpperCase()}_HOME`] = join(dir, kind);
      env[`NIX_${kind.toUpperCase()}_HOME`] = join(dir, kind, "nix");
    }

    const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
    Object.assign(process.env, env);

    return { dir, before };
  }),
  ({ before, dir }) =>
    Effect.sync(() => {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }

      rmSync(dir, { recursive: true, force: true });
    }),
);

/** `effect` with its own Nix (`ownNix`). */
export const withOwnNix = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.scoped(Effect.andThen(ownNix, effect));

// Nix 2.34 reads NIX_CACHE_HOME before XDG_CACHE_HOME.
const cacheAt = (dir: string) => ({ NIX_CACHE_HOME: dir, XDG_CACHE_HOME: dir });

// Nix 2.34 stores downloaded trees alongside the fetcher database.
const downloads = new Set([
  "fetcher-cache-v4.sqlite",
  "fetcher-cache-v4.sqlite-wal",
  "fetcher-cache-v4.sqlite-shm",
  "fetcher-cache-v4.sqlite-journal",
  "tarball-cache-v2",
]);

/**
 * Keep remote downloads between evaluators. A cached `sourcePathToHash` lets Nix copy a local
 * directory without reading its files again, leaving them out of the next attribute's footprint.
 * Discard unknown caches so a new Nix can at worst cost another download.
 */
export const remoteOnly = (dir: string) => {
  const file = join(dir, "fetcher-cache-v4.sqlite");

  if (!existsSync(file)) return rmSync(dir, { recursive: true, force: true });

  try {
    for (const name of readdirSync(dir))
      if (!downloads.has(name)) rmSync(join(dir, name), { recursive: true, force: true });

    const db = new DatabaseSync(file);

    try {
      db.exec(`delete from Cache where (
        (domain in ('file', 'tarball') and
          (json_extract(key, '$.url') like 'http://%' or json_extract(key, '$.url') like 'https://%'))
        or domain in ('gitRevToTreeHash', 'gitRevToLastModified', 'treeHashToNarHash')) is not true`);
    } finally {
      db.close();
    }
  } catch {
    rmSync(dir, { recursive: true, force: true });
  }
};

/**
 * The cache of a local worker's evaluations, or null for none: a pull request's pool's home is one every
 * same-repo pull request's ci.ts may write to, so a cached derivation could be one forged for a revision
 * its author knew would come, which this plan would report as its own and a merge then take.
 */
export const localCache = (trust: RunInfo["trust"]) => (trust === "pr" ? null : defaultCacheDir);

/** Hands `use` what the repository's cache file holds for this revision, under the repository's lock, and writes back what it adds. */
const cached = <A, E, R>(
  run: RunInfo,
  cacheDir: string | null,
  use: (
    entry: Cached | undefined,
  ) => Effect.Effect<{ readonly result: A; readonly entry: Partial<Cached> }, E, R>,
) =>
  Effect.gen(function* () {
    if (cacheDir === null || !/[?&]rev=/.test(run.flake)) return (yield* use(undefined)).result;
    mkdirSync(cacheDir, { recursive: true });

    const file = join(
      cacheDir,
      `derivations-${sha256(run.flake.replace(/[?&]rev=[^&]*/, ""))}.json`,
    );

    // By revision: a second job of the revision waits and takes the first one's derivations, and one of
    // another revision, such as a push's plan beside an older run's evaluation, mostly doesn't wait for
    // minutes. Lock files stay, so revisions share 256 of them.
    return yield* Effect.scoped(
      Effect.gen(function* () {
        yield* lock(`${file}.${sha256(run.flake).slice(0, 2)}.lock`);

        const stored = existsSync(file)
          ? (JSON.parse(readFileSync(file, "utf8")) as Cached)
          : undefined;

        const entry = stored?.flake === run.flake ? stored : undefined;
        const { result, entry: added } = yield* use(entry);

        if (Object.keys(added).length > 0) {
          const next: Cached = { ...(entry ?? { derivations: {} }), ...added, flake: run.flake };
          // Not the process id, which jobs of other revisions writing the same file share.
          const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
          writeFileSync(tmp, JSON.stringify(next));
          renameSync(tmp, file);
        }

        return result;
      }),
    );
  });

/** How much memory an evaluator may hold, and how to read what one holds. */
export interface Memory {
  /** Bytes, or null when nothing limits the job. */
  readonly budget: number | null;
  /** The anonymous resident memory of a process, in bytes. */
  readonly resident: (pid: number) => number;
  /**
   * What an evaluator may hold given what else runs in the job's slice: 80% of the slice's limit less
   * what its other units use. Null where the slice has no limit.
   */
  readonly room?: () => number | null;
  /** How often a running evaluator is checked against the budget. */
  readonly every: Duration.Input;
}

/**
 * 80% of what the job's cgroup lets it use before systemd throttles it, less what this worker holds: the
 * smallest `memory.high`, else `memory.max`, of the cgroup and its ancestors. In a pull request's job
 * (MemoryHigh 3.5G) that is about 2.6 GiB. A unit without memory limits names its own (`named`,
 * worker-sandbox.nix), so its evaluator still goes on in a new one before it grows past it; an evaluation
 * on an agent uses what it was given there instead (StepJob `evaluate.memory`).
 */
export const jobMemory = (
  root = "/sys/fs/cgroup",
  self = "/proc/self/cgroup",
  named = process.env["CALDER_JOB_MEMORY"],
): Memory => {
  const read = (file: string) => {
    try {
      return Number(readFileSync(file, "utf8").trim());
    } catch {
      return Number.NaN;
    }
  };

  // "max" reads as NaN.
  const limitOf = (dir: string) =>
    Math.min(
      ...[read(join(dir, "memory.high")), read(join(dir, "memory.max"))].filter(Number.isFinite),
    );

  let limit = Number.POSITIVE_INFINITY;
  let unit: string | undefined;

  try {
    const path = /^0::(\/.*)$/m.exec(readFileSync(self, "utf8"))?.[1];

    for (
      let dir = join(root, path ?? "");
      path !== undefined && dir.startsWith(root);
      dir = dirname(dir)
    ) {
      limit = Math.min(limit, limitOf(dir));

      if (dir === root) break;
    }

    if (path !== undefined && path !== "/") unit = join(root, path);
  } catch {
    // Not cgroup v2: nothing limits the job.
  }

  const own = Number(named);

  if (named !== undefined && Number.isFinite(own) && own > 0) limit = Math.min(limit, own);

  // The slice the job's unit runs in, which other jobs share.
  const slice = unit === undefined ? undefined : dirname(unit);

  return {
    budget: Number.isFinite(limit) ? Math.floor((limit - process.memoryUsage().rss) * 0.8) : null,
    ...(slice === undefined || slice === root
      ? {}
      : {
          room: () => {
            const sliceLimit = limitOf(slice);

            if (!Number.isFinite(sliceLimit)) return null;

            // The other units' own charges: the slice's total also holds what finished jobs left behind,
            // such as kernel slab, and this job's worker and page cache, which its own budget covers.
            try {
              const others = readdirSync(slice, { withFileTypes: true })
                .filter((entry) => entry.isDirectory() && join(slice, entry.name) !== unit)
                .reduce(
                  (sum, entry) => sum + (read(join(slice, entry.name, "memory.current")) || 0),
                  0,
                );

              return Math.floor((sliceLimit - others) * 0.8);
            } catch {
              return null;
            }
          },
        }),
    // Anonymous memory only: what the evaluator allocated, not the files it has mapped.
    // The process and its children: under the recorder, nix runs below strace.
    resident: (pid) => {
      const tree = (id: number): ReadonlyArray<number> => {
        try {
          const children = readFileSync(`/proc/${id}/task/${id}/children`, "utf8")
            .trim()
            .split(/\s+/)
            .filter(Boolean);

          return [id, ...children.flatMap((child) => tree(Number(child)))];
        } catch {
          return [id];
        }
      };

      return tree(pid).reduce((sum, id) => {
        try {
          const kb = /^RssAnon:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${id}/status`, "utf8"))?.[1];

          return sum + (kb === undefined ? 0 : Number(kb) * 1024);
        } catch {
          return sum;
        }
      }, 0);
    },
    every: "1 second",
  };
};

const gib = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GiB`;

/** Stops an evaluator that holds more than the budget. */
class Stopped extends Schema.TaggedError<Stopped>("calder/Stopped")("Stopped", {}) {}

/** Where an evaluator's heartbeat goes, how often, and where its attributes stand in the whole evaluation. */
interface Beat {
  readonly log: Log;
  readonly cadence: Heartbeat.Cadence;
  /** How many attributes evaluators before this one got, and how many the evaluation has. */
  readonly before: number;
  readonly total: number;
}

const ansi = /\x1b\[[0-9;]*m/g;

// Nix's result type for an activity's progress (src/libutil/logging.hh), with done and expected first.
const resProgress = 105;

/**
 * What Nix's fetches of the flake and its inputs get in their environment beside the worker's: on an
 * agent, the git configuration that fetches forge inputs from the controller with the job's
 * token (Client `evaluationEnv`). Only those Nix commands see the token.
 */
export const FetchEnv = Context.Reference<Record<string, string>>("calder/worker/FetchEnv", {
  defaultValue: () => ({}),
});

export const DerivationRoots = Context.Reference<string | null>("calder/worker/DerivationRoots", {
  defaultValue: () => null,
});

/**
 * Hears an attribute's derivation as the evaluation gets it, once this host holds a root of it (`kept`):
 * from the cache, from each evaluator's report, and from an evaluation again of one whose root failed.
 * An attribute it doesn't hear of still ends up in the result.
 */
export const Reported = Context.Reference<
  (attr: string, derivation: Derivation) => Effect.Effect<void>
>("calder/worker/Reported", { defaultValue: () => () => Effect.void });

const keep = (drvs: ReadonlyArray<string>, log: Log) =>
  Effect.gen(function* () {
    const dir = yield* DerivationRoots;

    if (dir === null) return;

    yield* rootDerivations(dir, drvs, { substitute: false }).pipe(
      Effect.catch((e) =>
        log(`could not keep derivations from the garbage collector: ${e.message}`),
      ),
    );
  });

/** Roots `drvs` (`keep`) and returns those this host holds a root of now: all of them where nothing roots. */
const kept = (drvs: ReadonlyArray<string>, log: Log) =>
  Effect.gen(function* () {
    yield* keep(drvs, log);
    const dir = yield* DerivationRoots;

    return dir === null
      ? new Set(drvs)
      : yield* held(dir).pipe(Effect.orElseSucceed(() => new Set<string>()));
  });

/** `text` as a Nix string literal: JSON's quoting leaves `${` to Nix's interpolation. */
export const nixString = (text: string) =>
  `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$\{/g, "\\${")}"`;

/**
 * One `nix eval` that evaluates `attrs` in order and reports each derivation on stderr as it gets it, so
 * what it got counts even when it stops before the end. `error` is Nix's when it failed on the attribute
 * after those it got. Reports out of order, or missing although Nix succeeded, mean the expression no longer works with
 * this Nix: that fails like a flake that doesn't load, so nothing is cached.
 *
 * Nix logs as JSON, which carries its activities, such as a copy to the store, whatever the verbosity:
 * the heartbeat says which one it is in. Its messages go on as the lines they print as.
 */
const evaluator = (
  flake: string,
  attrs: ReadonlyArray<string>,
  memory: Memory,
  beat: Beat,
  recorder?: Recorder & { readonly scratch: string },
) =>
  Effect.gen(function* () {
    const unexpected = (what: string) =>
      Exec.CommandFailed.make({
        command: `nix eval of ${flake}`,
        exitCode: 0,
        stderr: `nix eval gave ${what}`,
      });

    // The attribute paths go to Nix as data, a JSON string it parses and walks, never as code: a
    // pipeline's names must not be able to report a derivation for another attribute.
    // Only lines with this evaluator's tag report: the flake's own code can't know it, so can't forge one.
    const tag = randomBytes(8).toString("hex");

    const paths = yield* Effect.forEach(attrs, (attr) => {
      const parts = Flake.components(attr);

      return parts === null
        ? Effect.die(new Error(`${attr} is not an attribute path Calder evaluates`))
        : Effect.succeed(parts);
    });

    // Under the recorder, a lookup of a marker that doesn't exist follows each attribute, after its value.
    const mark =
      recorder === undefined
        ? ""
        : `builtins.seq (builtins.pathExists "\${f.outPath}/.calder-derivation-${recorder.nonce}-\${toString i}")`;

    const expr = `let f = builtins.getFlake ${nixString(recorder?.url ?? flake)};
      paths = builtins.fromJSON ${nixString(JSON.stringify(paths))};
      at = path: builtins.foldl' (x: name: builtins.getAttr name x) f path;
      one = x: let t = builtins.tryEval (builtins.seq x.drvPath x); in
        if t.success then { drv = t.value.drvPath; out = t.value.outPath; system = t.value.system; } else null;
      report = i: x: let v = builtins.toJSON [i (one x)]; in builtins.seq v (${mark} (builtins.trace "calder-derivation-${tag} \${v}" null));
      in builtins.seq (builtins.seq f (builtins.trace "calder-flake-${tag}" null))
        (builtins.foldl' (_: x: x) null (builtins.genList (i: report i (at (builtins.elemAt paths i))) ${paths.length}))`;

    const traceFile = recorder === undefined ? undefined : join(recorder.scratch, "trace");
    const nix = ["nix", "eval", "--json", "--log-format", "internal-json", "--expr", expr];
    const argv = traceFile === undefined ? nix : [...straced(traceFile), ...nix];
    const fetching = yield* FetchEnv;

    // The worker's environment, which strace needs to find nix, and only then what fetching adds.
    const env = {
      env: {
        ...process.env,
        ...fetching,
        ...(recorder === undefined ? {} : cacheAt(join(recorder.scratch, "cache"))),
      },
    };

    const got: Array<Derivation | null> = [];
    /** Attributes whose report wasn't a derivation's paths, by index, with why. */
    const refused = new Map<number, string>();
    const stderr: Array<string> = [];
    let loaded = false;
    let pid = 0;
    let peak = 0;

    const resident = () => {
      const now = memory.resident(pid);
      peak = Math.max(peak, now);

      return now;
    };

    // Over the job's budget; or, once it got an attribute, over what the slice has room for. A new
    // evaluator always gets its first attribute within the budget, so the slice only costs evaluators,
    // and an attribute is too large only for the job (`TooLarge`), never for a busy slice.
    let forRoom = false;

    const full = () => {
      const now = resident();

      if (memory.budget !== null && now > memory.budget) return true;
      const room = got.length === 0 ? null : (memory.room?.() ?? null);
      forRoom = room !== null && now > room;

      return forRoom;
    };

    const started = Date.now();

    /** Nix's activities that haven't ended, oldest first. */
    const activities = new Map<
      number,
      { text: string; started: number; done?: number; expected?: number }
    >();

    let said: { readonly text: string; readonly at: number } | undefined;

    const text = (stream: "stdout" | "stderr", line: string) =>
      Effect.gen(function* () {
        const report = new RegExp(`^trace: calder-(flake|derivation)-${tag}(?: (.*))?$`).exec(line);

        if (report === null) {
          if (stream === "stderr") stderr.push(line);

          if (stderr.length > 200) stderr.shift();

          if (stream === "stderr" && line.trim() !== "")
            said = { text: line.trim(), at: Date.now() };

          return;
        }

        if (report[1] === "flake") {
          loaded = true;

          return;
        }

        const [index, derivation] = yield* Effect.try({
          try: () => JSON.parse(report[2]!) as [number, Derivation | null],
          catch: () => unexpected(`a report it can't read: ${line}`),
        });

        if (index !== got.length)
          return yield* unexpected(`attribute ${index} reported where ${got.length} belonged`);
        const bad = derivation === null ? null : malformed(derivation);

        if (bad !== null) refused.set(index, bad);
        // Before it counts, while this `nix eval` still holds it.
        else if (
          derivation !== null &&
          (yield* kept([derivation.drv], beat.log)).has(derivation.drv)
        )
          yield* (yield* Reported)(attrs[index]!, derivation);
        got.push(bad === null ? derivation : null);

        if (got.length === attrs.length) resident();
        else if (full()) return yield* Stopped.make();
      });

    const logged = (line: string) => {
      let entry: {
        readonly action?: string;
        readonly id?: number;
        readonly msg?: unknown;
        readonly text?: unknown;
        readonly type?: number;
        readonly fields?: ReadonlyArray<unknown>;
      };

      try {
        entry = JSON.parse(line.slice("@nix ".length));
      } catch {
        return text("stderr", line);
      }

      const id = entry.id ?? 0;

      switch (entry.action) {
        case "msg":
          return Effect.forEach(
            String(entry.msg ?? "")
              .replace(ansi, "")
              .split("\n"),
            (l) => text("stderr", l),
            { discard: true },
          );
        case "start":
          if (typeof entry.text === "string" && entry.text !== "")
            activities.set(id, { text: entry.text.replace(ansi, ""), started: Date.now() });

          return Effect.void;
        case "stop":
          activities.delete(id);

          return Effect.void;
        case "result": {
          const activity = activities.get(id);
          const [done, expected] = entry.fields ?? [];

          if (
            activity !== undefined &&
            entry.type === resProgress &&
            typeof done === "number" &&
            typeof expected === "number"
          ) {
            Object.assign(activity, { done, expected });
          }

          return Effect.void;
        }

        case undefined:
        default:
          return Effect.void;
      }
    };

    const progress = (): Heartbeat.Progress => {
      const activity = [...activities.values()].at(-1);
      const name = attrs[got.length];

      return {
        started,
        loaded,
        budget: memory.budget,
        ...(name === undefined
          ? {}
          : { attr: { index: beat.before + got.length + 1, total: beat.total, name } }),
        ...(activity === undefined ? {} : { activity }),
        ...(said === undefined ? {} : { said }),
      };
    };

    const heartbeat = (id: number) =>
      Effect.gen(function* () {
        const look = (daemon: string | null) =>
          Heartbeat.sample(id, { resident: memory.resident, trace: traceFile, daemon });

        // Nix's CPU time counts from its start, before which only strace may run.
        let before: Heartbeat.Sample = { ...look(null), cpu: 0 };
        yield* Effect.sleep(beat.cadence.first);
        const daemon = yield* Heartbeat.daemonCgroup;

        while (true) {
          const now = look(daemon);
          yield* beat.log(Heartbeat.describe(progress(), before, now));
          before = now;
          yield* Effect.sleep(beat.cadence.every);
        }
      });

    const exit = yield* Exec.stream(
      argv,
      env,
      (stream, line) =>
        stream === "stderr" && line.startsWith("@nix ") ? logged(line) : text(stream, line),
      (id) => {
        pid = id;

        const budget = Effect.gen(function* () {
          while (memory.budget !== null) {
            yield* Effect.sleep(memory.every);

            if (full()) return yield* Stopped.make();
          }
        });

        return Effect.all([budget, heartbeat(id)], { concurrency: "unbounded", discard: true });
      },
    ).pipe(
      Effect.catchTags({
        Stopped: () => Effect.succeed("over" as const),
        // A signal, such as the kernel's OOM killer's SIGKILL, fails the exit code rather than giving one.
        PlatformError: (e) =>
          /receipt of signal/.test(String(e.cause ?? e.message))
            ? Effect.succeed("killed" as const)
            : Effect.fail(e),
      }),
    );

    const trace = yield* Effect.sync(() => {
      if (recorder === undefined || traceFile === undefined) return undefined;

      try {
        return Footprint.parseTrace(
          readFileSync(traceFile, "utf8"),
          recorder.source,
          recorder.nonce,
        );
      } catch {
        return undefined;
      } finally {
        rmSync(traceFile, { force: true });
      }
    });

    // Killed before the flake loaded under the recorder, such as strace by a signal: the recording failed,
    // and the plan evaluates without it. Without the recorder, loading the flake outgrew the memory.
    if (exit !== 0 && exit !== "over" && !loaded && (exit !== "killed" || recorder !== undefined)) {
      return yield* Exec.CommandFailed.make({
        command: `nix eval of ${flake}`,
        exitCode: exit === "killed" ? -1 : exit,
        stderr: stderr.join("\n"),
      });
    }

    if (exit === 0 && got.length < attrs.length)
      return yield* unexpected(`${attrs.length - got.length} attributes went unreported`);

    // Killed by a signal, such as the kernel's OOM killer (which takes the whole job instead unless its
    // unit sets OOMPolicy=continue): the attribute in flight counts as outgrowing the budget.
    const stop =
      exit === "over"
        ? exit
        : exit === "killed" && got.length < attrs.length
          ? ("over" as const)
          : got.length === attrs.length
            ? ("done" as const)
            : ("failed" as const);

    // Nix's innermost error comes last.
    const error =
      stderr
        .map((line) => line.trim())
        .findLast((line) => line.startsWith("error:"))
        ?.replace(/^error:\s*/, "") ?? "";

    return { got, refused, stop, error, peak, loaded, trace, forRoom: stop === "over" && forRoom };
  });

/** Runs a command under strace, writing the source accesses Footprint.parseTrace reads to `file`. */
const straced = (file: string) => [
  "strace",
  "-f",
  "-qq",
  // Each descriptor's path, which a call relative to it needs (Footprint.parseTrace).
  "-y",
  "--seccomp-bpf",
  "-s",
  "4096",
  "-e",
  "signal=none",
  "-o",
  file,
  "-e",
  "trace=?open,openat,?openat2,?stat,?lstat,?newfstatat,?statx,?access,?faccessat,?faccessat2,?readlinkat,?readlink",
];

/** An attribute needs more memory to evaluate than its job may use, even in an evaluator of its own. */
export class TooLarge extends Schema.TaggedError<TooLarge>("calder/TooLarge")("TooLarge", {
  attr: Schema.String,
  budget: Schema.Number,
}) {
  override get message() {
    const what =
      this.attr === loadingTheFlake ? "Loading the flake" : `Evaluating ${this.attr} alone`;

    return (
      `${what} took more than ${gib(this.budget)}, 80% of what its job may use, ` +
      "so Calder stopped it instead of swapping. Make the attribute cheaper to evaluate or give the pool's jobs more memory."
    );
  }
}

/** What outgrew the budget when the evaluator hadn't loaded the flake yet. */
const loadingTheFlake = "loading the flake";

/** Shards the evaluation gets memory for, each with an evaluator's whole budget, even when the jobs slice is busy. */
export const shardPlan = (size: number, memory: Memory, cpus: number) => {
  const room = memory.room?.() ?? Infinity;
  const fits = Math.floor(Math.min(memory.budget ?? Infinity, room) / Evaluators.budget);
  const count = Math.max(1, Math.min(Evaluators.most(size), cpus, fits));

  if (count === 1) return { count, memory };

  return {
    count,
    memory: {
      ...memory,
      budget: memory.budget === null ? null : Math.floor(memory.budget / count),
      room: () => {
        const now = memory.room?.() ?? null;

        return now === null ? null : Math.floor(now / count);
      },
    },
  };
};

/**
 * Assign exact base-attribute pairs (such as `.driver` and its VM test) to the same shard, then
 * populate each shard in the original attribute order so earlier dependencies stay ahead of later
 * ones. Prefer a finer prefix family's shard while it stays near the lightest shard so one large
 * family (like `kit-*`) cannot fill a shard before later hosts and VM tests arrive.
 */
export const shardAttrs = (
  attrs: ReadonlyArray<string>,
  count: number,
): ReadonlyArray<ReadonlyArray<string>> => {
  if (attrs.length === 0) return [];

  if (count <= 1) return [attrs];
  const size = Math.min(attrs.length, count);
  const units = new Array<{ readonly key: string; readonly family: string; count: number }>();

  const byBase = new Map<
    string,
    { readonly key: string; readonly family: string; count: number }
  >();

  const attrBases = new Array<string>();

  for (const attr of attrs) {
    const parts = Flake.components(attr) ?? [attr];
    const depth = ["checks", "packages", "devShells"].includes(parts[0]!) ? 3 : 2;
    const baseParts = parts.slice(0, depth);
    const baseKey = JSON.stringify(baseParts);
    attrBases.push(baseKey);
    let unit = byBase.get(baseKey);

    if (unit === undefined) {
      const name = baseParts[baseParts.length - 1]!;
      const segs = name.split("-");

      const prefix =
        segs.length >= 3 && /^[a-zA-Z]/.test(segs[1]!)
          ? `${segs[0]}-${segs[1]}`
          : name.replace(/-[a-zA-Z].*$/, "");

      const family = JSON.stringify([...baseParts.slice(0, -1), prefix]);
      unit = { key: baseKey, family, count: 0 };
      byBase.set(baseKey, unit);
      units.push(unit);
    }

    unit.count++;
  }

  const counts = Array.from({ length: size }, () => 0);
  const shardOf = new Map<string, number>();
  const preferred = new Map<string, number>();
  const maxLead = Math.max(2, Math.floor(attrs.length / (size * 4)));
  const softCap = Math.ceil(attrs.length / size);

  for (const unit of units) {
    let min = 0;

    for (let i = 1; i < size; i++) if (counts[i]! < counts[min]!) min = i;
    const pref = preferred.get(unit.family);

    const index =
      pref !== undefined && counts[pref]! < softCap && counts[pref]! - counts[min]! < maxLead
        ? pref
        : min;

    preferred.set(unit.family, index);
    shardOf.set(unit.key, index);
    counts[index] = counts[index]! + unit.count;
  }

  const shards = Array.from({ length: size }, () => new Array<string>());

  for (const [i, attr] of attrs.entries()) shards[shardOf.get(attrBases[i]!)!]!.push(attr);

  return shards.filter((shard) => shard.length > 0);
};

const retryAfter = "2 seconds";

/**
 * One sequential chain of evaluators. A fresh pass gives the interrupted attribute the whole shard.
 * If even that fails, let it use the whole job once the other shards finish.
 */
const evaluateShard = (
  flake: string,
  attrs: ReadonlyArray<string>,
  memory: Memory,
  log: Log,
  cadence: Heartbeat.Cadence,
  recorder: Recorder | undefined,
  shared: boolean,
) =>
  Effect.gen(function* () {
    let recording =
      recorder === undefined
        ? undefined
        : {
            ...recorder,
            scratch: yield* Effect.acquireRelease(
              Effect.sync(() => mkdtempSync(join(tmpdir(), "calder-footprint-"))),
              (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
            ),
          };

    const retry: Array<string> = [];

    const passes: Array<{
      readonly attrs: ReadonlyArray<string>;
      readonly trace: Footprint.Trace | undefined;
    }> = [];

    const derivations = new Map<string, Derivation | null>();
    const errors = new Map<string, string>();
    const tooLarge = new Map<string, TooLarge>();
    const retried = new Set<string>();
    /** How many attributes failed for good with each error: one many share, such as an unreachable input, isn't retried. */
    const failedWith = new Map<string, number>();
    let done = 0;
    let evaluators = 0;
    let forRoom = 0;
    let peak = 0;

    while (done < attrs.length) {
      const rest = attrs.slice(done);

      if (recording !== undefined && evaluators > 0) remoteOnly(join(recording.scratch, "cache"));

      const beat = { log, cadence, before: done, total: attrs.length };

      const pass = yield* evaluator(flake, rest, memory, beat, recording).pipe(
        Effect.catchTags({
          CommandFailed: (e) => {
            if (recording === undefined) return Effect.fail(e);

            // Don't replay other shards' reports if strace fails on this pass.
            recording = undefined;

            return log(
              `recording what Nix read failed, so evaluation continues without recording: ${e.stderr.trim().split("\n").slice(-3).join(" ")}`,
            ).pipe(Effect.andThen(evaluator(flake, rest, memory, beat)));
          },
        }),
      );

      if (recording !== undefined)
        passes.push({ attrs: rest.slice(0, pass.got.length), trace: pass.trace });
      evaluators++;

      if (pass.forRoom) forRoom++;
      peak = Math.max(peak, pass.peak);
      pass.got.forEach((derivation, i) => derivations.set(rest[i]!, derivation));

      for (const [i, why] of pass.refused) {
        errors.set(rest[i]!, why);
        yield* log(`${rest[i]} did not evaluate: ${why}`);
      }

      done += pass.got.length;
      const next = rest[pass.got.length];

      if (next === undefined || (pass.stop === "over" && pass.got.length > 0)) continue;

      if (pass.stop === "over" && shared) {
        if (!pass.loaded) {
          retry.push(...rest);
          break;
        }

        retry.push(next);
        done++;
        continue;
      }

      if (pass.stop === "over" && !pass.loaded)
        return yield* TooLarge.make({ attr: loadingTheFlake, budget: memory.budget ?? 0 });

      if (pass.stop === "over") {
        tooLarge.set(next, TooLarge.make({ attr: next, budget: memory.budget ?? 0 }));
        done++;
        yield* log(tooLarge.get(next)!.message);
        continue;
      }

      if (!retried.has(next) && (failedWith.get(pass.error) ?? 0) < 2) {
        retried.add(next);
        // A fetch or the daemon may fail for a moment.
        yield* Effect.sleep(retryAfter);
        continue;
      }

      errors.set(next, pass.error);
      failedWith.set(pass.error, (failedWith.get(pass.error) ?? 0) + 1);
      done++;
      yield* log(`${next} did not evaluate: ${pass.error}`);
    }

    return { derivations, errors, tooLarge, passes, peak, evaluators, forRoom, retry };
  }).pipe(Effect.scoped);

const evaluate = (
  flake: string,
  attrs: ReadonlyArray<string>,
  memory: Memory,
  log: Log,
  cadence: Heartbeat.Cadence,
  recorder?: Recorder,
) =>
  Effect.gen(function* () {
    const started = Date.now();
    const plan = shardPlan(attrs.length, memory, availableParallelism());

    const shards = yield* Effect.forEach(
      shardAttrs(attrs, plan.count),
      (some, i) =>
        evaluateShard(
          flake,
          some,
          plan.memory,
          plan.count === 1 ? log : (text) => log(`shard ${i + 1}/${plan.count}: ${text}`),
          cadence,
          recorder,
          plan.count > 1,
        ),
      { concurrency: plan.count },
    );

    let together = shards.reduce((sum, shard) => sum + shard.peak, 0);
    const retry = shards.flatMap((s) => s.retry);

    if (retry.length > 0) {
      yield* log(`retrying ${retry.length} attributes with the full job budget`);
      const last = yield* evaluateShard(flake, retry, memory, log, cadence, recorder, false);
      together = Math.max(together, last.peak);
      shards.push(last);
    }

    const peak = Math.max(...shards.map((s) => s.peak));

    const derivations = new Map(shards.flatMap((s) => [...s.derivations]));
    const errors = new Map(shards.flatMap((s) => [...s.errors]));
    const tooLarge = new Map(shards.flatMap((s) => [...s.tooLarge]));
    const evaluators = shards.reduce((sum, shard) => sum + shard.evaluators, 0);
    const forRoom = shards.reduce((sum, shard) => sum + shard.forRoom, 0);
    const parallel = plan.count === 1 ? "" : ` across ${plan.count} shards`;
    const budget = memory.budget === null ? "" : ` of ${gib(memory.budget)}`;
    const slice = forRoom === 0 ? "" : `, ${forRoom} of them for want of room in the jobs slice`;
    yield* log(
      `evaluated ${derivations.size} attributes of the flake in ${Date.now() - started} ms with ${evaluators} evaluators${parallel}${slice}, holding at most ${gib(together)}${budget}`,
    );

    const passes = shards.flatMap((s) => s.passes);

    if (recorder === undefined || passes.length === 0)
      return { derivations, errors, tooLarge, peak } as Evaluated;
    const recorded = yield* records(recorder, passes, derivations);
    yield* log(
      `recorded footprints of ${recorded.evaluations.length} of ${attrs.length} attributes`,
    );

    return { derivations, errors, tooLarge, recorded, peak } as Evaluated;
  });

/** What a plan records footprints with: the source in the store, the `path:` URL that reads it there, and its git tree. */
export interface Recorder {
  readonly source: string;
  readonly url: string;
  readonly revision: string;
  readonly at: Footprint.Tree;
  /** What a derivation that depends on this commit or on the whole source contains (see `marksOf`). */
  readonly marks: ReadonlyArray<string>;
  /** The source's NAR hash: a store path with it is the source under another name. */
  readonly narHash: string;
  /** Store paths a read of which `flake.lock` pins or that are Nix's own: the inputs and Nix's closure. */
  readonly pinned: ReadonlySet<string>;
  /** What else decides an evaluation's result (`evaluationContext`), which every digest covers. */
  readonly context: string;
  /** In each marker's name, so flake code can't forge one. */
  readonly nonce: string;
  readonly read: (
    paths: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, string>, Error>;
}

/**
 * What besides the files it read decides an evaluation's result: Nix's version, the system it evaluates
 * for, and the settings that change what evaluates (import from derivation, and whatever `NIX_CONFIG`
 * sets). A record made under another counts nowhere.
 */
export const evaluationContext = (system: string) =>
  Effect.map(nixSettings, (settings) => contextOf(settings, system)).pipe(
    Effect.orElseSucceed(() => undefined),
  );

/** `evaluationContext` under settings already read. */
const contextOf = (settings: { readonly nix: string; readonly ifd: string }, system: string) =>
  sha256({
    version: settings.nix,
    system,
    ifd: settings.ifd,
    config: process.env.NIX_CONFIG ?? "",
  });

/**
 * `flake` by a path at which Nix reads a bare repository in place, and what the command that reads it there
 * needs in its environment. Nix clones a bare repository it is given by its own path, with its whole history:
 * t3code's cost a plan 200 to 280 s of CPU and 2 GB of memory, and a promotion on a loaded host 13 minutes.
 * Nix takes a directory with a `.git` for a repository that isn't bare.
 */
export const inPlace = (flake: string) =>
  Effect.gen(function* () {
    const mirror = /^git\+file:\/\/([^?]+)/.exec(flake)?.[1];

    if (mirror === undefined || !existsSync(join(mirror, "HEAD"))) return { flake, env: {} };

    const dir = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "calder-mirror-"))),
      (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
    );

    symlinkSync(mirror, join(dir, ".git"));
    const inside = flake.replace(mirror, dir);

    // Its user's own Git configuration then holds, such as a development controller's.
    if (statSync(mirror).uid === process.getuid?.()) return { flake: inside, env: {} };

    // Nix's libgit2 opens a repository of another user, as the controller's mirrors are, only with this. It
    // reads no GIT_CONFIG_* variables.
    const config = join(dir, "config");
    mkdirSync(join(config, "git"), { recursive: true });
    writeFileSync(join(config, "git", "config"), "[safe]\n\tdirectory = *\n");

    return {
      flake: inside,
      env: {
        XDG_CONFIG_HOME: config,
        // Nix's own configuration stays where it was.
        NIX_CONFIG_HOME:
          process.env.NIX_CONFIG_HOME ??
          join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "nix"),
      },
    };
  });

/**
 * A recorder for the run's revision, or none where Calder can't record: not Linux, no strace, or a flake
 * Nix won't describe. Without one, a plan evaluates as before and records nothing. `path:<source>` with the
 * commit's `rev`, `revCount`, `lastModified` and `narHash` evaluates to the same derivations as the mirror's
 * `git+file:` URL, but Nix reads its files from the store, where strace sees them. Since Nix 2.35
 * `nix flake metadata` only hashes the source and names a store path that may not exist, so the recorder
 * prefetches it, which puts it in the store.
 */
export const recorder = (run: RunInfo, repo: RepoAt) =>
  Effect.gen(function* () {
    if (process.platform !== "linux" || !/[?&]rev=/.test(run.flake)) return undefined;

    if ((yield* Exec.exec(["strace", "-V"])).exitCode !== 0) return undefined;
    const { flake, env } = yield* inPlace(run.flake);
    const fetching = { env: { ...process.env, ...(yield* FetchEnv), ...env } };

    const {
      storePath: path,
      hash: narHash,
      locked,
    } = JSON.parse(yield* Exec.run(["nix", "flake", "prefetch", "--json", flake], fetching)) as {
      readonly storePath?: string;
      readonly hash?: string;
      readonly locked?: {
        readonly rev?: string;
        readonly revCount?: number;
        readonly lastModified?: number;
      };
    };

    if (
      path === undefined ||
      narHash === undefined ||
      locked?.rev === undefined ||
      locked.lastModified === undefined
    )
      return undefined;
    const context = yield* evaluationContext(run.system);

    if (context === undefined) return undefined;

    // The inputs flake.lock pins, and Nix's own closure (its libraries and data).
    const archive = JSON.parse(
      yield* Exec.run(["nix", "flake", "archive", "--json", "--dry-run", flake], fetching),
    ) as unknown;

    const inputs = (node: unknown): ReadonlyArray<string> => {
      const n = node as {
        readonly path?: string;
        readonly inputs?: Record<string, unknown>;
      } | null;

      return n === null || typeof n !== "object"
        ? []
        : [
            ...(n.path === undefined ? [] : [n.path]),
            ...Object.values(n.inputs ?? {}).flatMap(inputs),
          ];
    };

    const own = (yield* Exec.run([
      "sh",
      "-c",
      'nix-store --query --requisites "$(readlink -f "$(command -v nix)")"',
    ]))
      .split("\n")
      .filter(Boolean);

    const query = [
      `rev=${locked.rev}`,
      ...(locked.revCount === undefined ? [] : [`revCount=${locked.revCount}`]),
      `lastModified=${locked.lastModified}`,
      `narHash=${encodeURIComponent(narHash)}`,
    ].join("&");

    return {
      source: path,
      url: `path:${path}?${query}`,
      revision: locked.rev,
      at: Footprint.tree(yield* repo.entries),
      marks: [...marksOf(locked.rev, locked.lastModified), narHash, path],
      narHash,
      pinned: new Set([...inputs(archive).filter((p) => p !== path), ...own]),
      context,
      nonce: randomBytes(8).toString("hex"),
      read: repo.read,
    } satisfies Recorder;
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => undefined),
  );

/** A footprint that might become a record: an attribute of an evaluator, with what it read of the store. */
export interface Candidate {
  readonly attr: string;
  readonly index: number;
  readonly count: number;
  readonly entries: ReadonlyArray<readonly [string, Footprint.Access]>;
  readonly outside: ReadonlyArray<string>;
  readonly derivation: Derivation | null;
}

/**
 * The candidates one may trust. Not one whose derivation's closure mentions the commit or the whole
 * source (`self.rev`, `src = self`), nor one that read a store path whose deriver does (import from a
 * derivation built from `self`), nor one that read a store path whose deriver Nix doesn't know, nor one
 * whose footprint read a file mentioning `revCount`: another commit with the same footprint evaluates to
 * something else then.
 */
export const vetted = (recorder: Recorder, candidates: ReadonlyArray<Candidate>) =>
  Effect.gen(function* () {
    const nix = [
      ...new Set(
        candidates.flatMap((c) =>
          c.entries
            .slice(0, c.count)
            .filter(([p, a]) => a === "read" && p.endsWith(".nix"))
            .map(([p]) => p),
        ),
      ),
    ];

    const sources = yield* recorder.read(nix).pipe(Effect.orElseSucceed(() => undefined));

    const counting =
      sources === undefined
        ? new Set(nix)
        : new Set([...sources].filter(([, text]) => text.includes("revCount")).map(([p]) => p));

    const foreign = [...new Set(candidates.flatMap((c) => c.outside))].filter(
      (p) => !recorder.pinned.has(p),
    );

    const derivers = yield* derivers_(foreign);
    // Without a deriver, a path the evaluation itself wrote by content (`builtins.toFile`, a fixed-output
    // fetch) is a function of what it read, unless it refers to the source or mentions the commit.
    const unknown = foreign.filter((p) => derivers.get(p) === null);
    const byContent = yield* contentAddressed(unknown, recorder);

    const roots = (c: Candidate) => [
      ...(c.derivation === null ? [] : [c.derivation.drv]),
      ...c.outside
        .filter((p) => !recorder.pinned.has(p) && !byContent.has(p))
        .map((p) => derivers.get(p) ?? null),
    ];

    const all = [...new Set(candidates.flatMap(roots).filter((d): d is string => d !== null))];
    const marked = yield* commitBound(all, recorder);

    return candidates.filter(
      (c) =>
        roots(c).every((root) => root !== null && !marked.has(root)) &&
        !c.entries.slice(0, c.count).some(([p, a]) => a === "read" && counting.has(p)),
    );
  });

/**
 * Of `paths`, those that are content-addressed (`ca` text or fixed), aren't a copy of the source (its NAR
 * hash), refer to nothing but other store paths than the source, and whose text doesn't mention the commit.
 */
const contentAddressed = (paths: ReadonlyArray<string>, recorder: Recorder) =>
  Effect.gen(function* () {
    const infos = yield* pathInfo(paths);

    return new Set(
      [...infos]
        .filter(([path, info]) => {
          if (!info.ca?.startsWith("text:") && !info.ca?.startsWith("fixed:")) return false;

          // A copy of the whole source under another name is the source.
          if (
            info.narHash === recorder.narHash ||
            (info.references ?? []).includes(recorder.source)
          )
            return false;

          if (!info.ca.startsWith("text:")) return true;

          try {
            const text = readFileSync(path, "utf8");

            return !recorder.marks.some((mark) => text.includes(mark));
          } catch {
            return false;
          }
        })
        .map(([path]) => path),
    );
  });

/** The derivation each store path came from: itself for a derivation, null where Nix doesn't know one. */
const derivers_ = (paths: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const out = new Map<string, string | null>(
      paths.filter((p) => p.endsWith(".drv")).map((p) => [p, p]),
    );

    // Nix answers a line per path it is asked about, so a path it isn't asked about can't shift the others.
    for (const p of paths) if (!out.has(p) && only([p]).length === 0) out.set(p, null);
    const rest = paths.filter((p) => !out.has(p));

    if (rest.length === 0) return out;

    const lines = (yield* Exec.run(["nix-store", "--query", "--deriver", ...rest]).pipe(
      Effect.orElseSucceed(() => ""),
    )).split("\n");

    rest.forEach((p, i) => out.set(p, lines[i]?.endsWith(".drv") ? lines[i]! : null));

    return out;
  });

/**
 * The records an evaluation leaves: a footprint per evaluator, and for each attribute it got that one
 * may trust (`vetted`), how much of it is the attribute's and its identities' digest.
 */
const records = (
  recorder: Recorder,
  passes: ReadonlyArray<{
    readonly attrs: ReadonlyArray<string>;
    readonly trace: Footprint.Trace | undefined;
  }>,
  derivations: ReadonlyMap<string, Derivation | null>,
) =>
  Effect.gen(function* () {
    const candidates = passes.flatMap((pass, index): ReadonlyArray<Candidate> => {
      if (pass.trace === undefined) return [];
      const trace = pass.trace;
      const { entries, counts } = Footprint.footprints(trace, recorder.at);

      return pass.attrs.flatMap((attr, i) => {
        const count = counts[i];
        const derivation = derivations.get(attr);

        if (count === undefined || count === null || derivation === undefined) return [];

        return [
          {
            attr,
            index,
            count,
            entries,
            derivation,
            outside: trace.outside.filter(([, before]) => before <= i).map(([p]) => p),
          },
        ];
      });
    });

    const kept = yield* vetted(recorder, candidates);
    const used = [...new Set(kept.map((c) => c.index))];

    return {
      footprints: used.map((index) => ({
        id: String(index),
        revision: recorder.revision,
        entries: kept.find((c) => c.index === index)!.entries,
      })),
      evaluations: kept.map((c) => ({
        attr: c.attr,
        footprint: String(c.index),
        count: c.count,
        digest: Footprint.digest(recorder.at, c.entries, c.count, recorder.context),
        derivation: c.derivation,
      })),
    } satisfies Records;
  });

/**
 * Of `drvs`, those whose closure depends on the commit or the whole source: a derivation in it mentions one
 * of `recorder.marks`, a text file in it does (`builtins.toFile "rev" self.rev`), or a source in it is a copy
 * of the whole source under another name (`builtins.path { path = self; name = "src"; }`, whose NAR hash is
 * the source's). A closure that can't be read counts as bound, which only costs an evaluation later.
 */
const commitBound = (drvs: ReadonlyArray<string>, recorder: Pick<Recorder, "marks" | "narHash">) =>
  Effect.gen(function* () {
    const closures = yield* Effect.forEach(
      drvs,
      (drv) =>
        only([drv]).length === 0
          ? Effect.succeed([drv, null] as const)
          : Exec.run(["nix-store", "--query", "--requisites", ...only([drv])]).pipe(
              Effect.map((out) => [drv, out.split("\n").filter(Boolean)] as const),
              Effect.orElseSucceed(() => [drv, null] as const),
            ),
      { concurrency: 4 },
    );

    const mentions = (path: string) => {
      try {
        const text = readFileSync(path, "utf8");

        return recorder.marks.some((mark) => text.includes(mark));
      } catch {
        return true;
      }
    };

    const sources = [
      ...new Set(
        closures.flatMap(([, closure]) => (closure ?? []).filter((p) => !p.endsWith(".drv"))),
      ),
    ];

    const infos = yield* pathInfo(sources);
    const bound = new Map<string, boolean>();

    const check = (path: string) => {
      let known = bound.get(path);

      if (known === undefined) {
        if (path.endsWith(".drv")) known = mentions(path);
        else {
          const info = infos.get(path);
          known =
            info === undefined ||
            info.narHash === recorder.narHash ||
            (info.ca?.startsWith("text:") === true && mentions(path));
        }

        bound.set(path, known);
      }

      return known;
    };

    return new Set(
      closures.filter(([, closure]) => closure === null || closure.some(check)).map(([drv]) => drv),
    );
  });

/** `nix path-info` of store paths: how each is addressed, its NAR hash and references. */
const pathInfo = (paths: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const infos = new Map<
      string,
      {
        readonly ca?: string | null;
        readonly narHash?: string;
        readonly references?: ReadonlyArray<string>;
      }
    >();

    for (let i = 0; i < paths.length; i += 500) {
      // Format 1 is keyed by full store path. `--json-format` needs Nix 2.33; 2.34 warns that `--json` without it will fail.
      const out = yield* Exec.run([
        "nix",
        "path-info",
        "--json",
        "--json-format",
        "1",
        "--",
        ...only(paths.slice(i, i + 500)),
      ]).pipe(Effect.orElseSucceed(() => "{}"));

      const parsed = JSON.parse(out) as Record<
        string,
        {
          readonly ca?: string | null;
          readonly narHash?: string;
          readonly references?: ReadonlyArray<string>;
        } | null
      >;

      for (const [path, info] of Object.entries(parsed)) {
        if (info !== null) infos.set(path, info);
      }
    }

    return infos;
  });

/**
 * Attributes whose recorded footprint holds at the revision `at` describes, under the evaluation context
 * `context`, with the derivation they evaluated to and the record's id. Records come newest first; the
 * first that holds counts.
 */
export const fromRecords = (
  records: Records,
  attrs: ReadonlyArray<string>,
  at: Footprint.Tree,
  context: string,
) => {
  const footprints = new Map(records.footprints.map((f) => [f.id, f]));

  const held = new Map<
    string,
    { readonly derivation: Derivation | null; readonly id: number | undefined }
  >();

  for (const evaluation of records.evaluations) {
    const footprint = footprints.get(evaluation.footprint);

    if (held.has(evaluation.attr) || !attrs.includes(evaluation.attr) || footprint === undefined)
      continue;

    if (Footprint.digest(at, footprint.entries, evaluation.count, context) === evaluation.digest) {
      held.set(evaluation.attr, { derivation: evaluation.derivation, id: evaluation.id });
    }
  }

  return held;
};

/**
 * Orders attributes so that each comes after those its last derivation depends on (`closures`, by
 * attribute): an attribute's footprint is a prefix of its evaluator's, so a lockfile's dependencies
 * evaluated after the app build that uses them would carry all the app's files, although they read only
 * the lockfile. Dependencies first, each footprint holds what it adds. Ties keep their order, dev shells
 * first; attributes without a last derivation go last.
 */
export const byDependencies = (
  attrs: ReadonlyArray<string>,
  closures: ReadonlyMap<string, { readonly drv: string; readonly closure: ReadonlySet<string> }>,
  own: ReadonlyMap<string, number> = new Map(),
) => {
  const placed: Array<string> = [];
  const remaining = attrs.filter((attr) => closures.has(attr));

  while (remaining.length > 0) {
    // Of those whose closure contains no other remaining attribute's derivation, the one that read least itself.
    const ready = remaining.filter(
      (attr) =>
        !remaining.some(
          (other) => other !== attr && closures.get(attr)!.closure.has(closures.get(other)!.drv),
        ),
    );

    const next = (ready.length > 0 ? ready : remaining).reduce((a, b) =>
      (own.get(b) ?? 0) < (own.get(a) ?? 0) ? b : a,
    );

    placed.push(...remaining.splice(remaining.indexOf(next), 1));
  }

  return [...placed, ...attrs.filter((attr) => !closures.has(attr))];
};

/**
 * How much each attribute's last evaluation read beyond the attributes before it in its evaluator: its own
 * part of the footprint.
 */
export const ownReads = (records: Records | undefined) => {
  const own = new Map<string, number>();
  const byFootprint = new Map<string, Array<Records["evaluations"][number]>>();

  for (const e of records?.evaluations ?? [])
    byFootprint.set(e.footprint, [...(byFootprint.get(e.footprint) ?? []), e]);

  for (const evaluations of byFootprint.values()) {
    let before = 0;

    for (const e of [...evaluations].toSorted((a, b) => a.count - b.count)) {
      own.set(e.attr, e.count - before);
      before = e.count;
    }
  }

  return own;
};

/** The closures of the derivations `records` say `attrs` evaluated to last, for `byDependencies`. */
const lastClosures = (attrs: ReadonlyArray<string>, records: Records | undefined) =>
  Effect.gen(function* () {
    const last = new Map<string, string>();

    for (const e of records?.evaluations ?? []) {
      if (e.derivation !== null && attrs.includes(e.attr) && !last.has(e.attr))
        last.set(e.attr, e.derivation.drv);
    }

    const closures = yield* Effect.forEach(
      [...last],
      ([attr, drv]) =>
        Exec.run(["nix-store", "--query", "--requisites", ...only([drv])]).pipe(
          Effect.map((out) => [
            [attr, { drv, closure: new Set(out.split("\n").filter(Boolean)) }] as const,
          ]),
          Effect.orElseSucceed(() => []),
        ),
      { concurrency: 4 },
    );

    return new Map(closures.flat());
  });

/** The app's name from a record whose footprint holds, if one does. */
const appFromRecords = (records: Records, at: Footprint.Tree, context: string) => {
  const footprints = new Map(records.footprints.map((f) => [f.id, f]));

  const evaluation = records.evaluations.find((e) => {
    const footprint = footprints.get(e.footprint);

    return (
      e.attr === appAttr &&
      e.app !== undefined &&
      footprint !== undefined &&
      Footprint.digest(at, footprint.entries, e.count, context) === e.digest
    );
  });

  return evaluation === undefined ? undefined : { app: evaluation.app ?? null, id: evaluation.id };
};

/** Of the held derivations, those still in the store: a collected one has to be instantiated again. */
const inStore = <A extends { readonly derivation: Derivation | null }>(
  held: ReadonlyMap<string, A>,
) =>
  Effect.gen(function* () {
    const drvs = [...held.values()].flatMap((h) =>
      h.derivation === null ? [] : [h.derivation.drv],
    );

    if (drvs.length === 0) return held;

    const out = yield* Exec.exec([
      "nix-store",
      "--check-validity",
      "--print-invalid",
      ...only(drvs),
    ]);

    if (out.exitCode !== 0) return new Map<string, A>();
    const invalid = new Set(out.stdout.split("\n").filter(Boolean));

    // A record whose paths aren't a derivation's never counts.
    return new Map(
      [...held].filter(
        ([, h]) =>
          h.derivation === null ||
          (malformed(h.derivation) === null && !invalid.has(h.derivation.drv)),
      ),
    );
  });

const sameDerivation = (a: Derivation | null, b: Derivation | null) =>
  a?.drv === b?.drv && a?.out === b?.out;

/** Two sets of records as one, with footprint ids kept apart. */
const merge = (a: Records | undefined, b: Records | undefined): Records | undefined =>
  a === undefined
    ? b
    : b === undefined
      ? a
      : {
          footprints: [...a.footprints, ...b.footprints],
          evaluations: [...a.evaluations, ...b.evaluations],
        };

/** What the fresh evaluation of `attr` read that its record's footprint didn't, for the audit's log. */
const missedBy = (records: Records, fresh: Records | undefined, attr: string) => {
  const entries = (set: Records | undefined) => {
    const evaluation = set?.evaluations.find((e) => e.attr === attr);
    const footprint = set?.footprints.find((f) => f.id === evaluation?.footprint);

    return evaluation === undefined || footprint === undefined
      ? []
      : footprint.entries.slice(0, evaluation.count);
  };

  return fresh === undefined
    ? ["(the fresh evaluation recorded no footprint)"]
    : Footprint.missed(entries(records), entries(fresh)).slice(0, 50);
};

/**
 * Holds an exclusive lock on `path` for the scope, waiting while another process holds it. A `flock`
 * child holds it until its stdin closes, so the kernel lets go when this process ends however it ends,
 * killed too: each job runs in its own PID namespace, where a process id it recorded means nothing to
 * the next. The file stays, as a waiter may have it open already.
 */
export const lock = (path: string) =>
  Effect.gen(function* () {
    const { held } = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const holder = spawn("flock", [path, "cat"], { stdio: ["pipe", "pipe", "inherit"] });
        const held = Deferred.makeUnsafe<void>();
        // `cat` starts once the lock is held, and echoes the line written to it.
        holder.stdout.once("data", () => Deferred.doneUnsafe(held, Effect.void));
        holder.once("error", (error) => Deferred.doneUnsafe(held, Effect.die(error)));

        holder.once("exit", (code) =>
          Deferred.doneUnsafe(held, Effect.die(new Error(`flock exited with ${code}`))),
        );

        // A flock that failed at once closed its end, and its exit already ends the wait.
        holder.stdin.on("error", () => undefined);
        holder.stdin.write("\n");

        return { holder, held };
      }),
      ({ holder }) =>
        Effect.callback<void>((resume) => {
          if (holder.pid === undefined || holder.exitCode !== null || holder.signalCode !== null)
            return resume(Effect.void);
          holder.once("exit", () => resume(Effect.void));
          holder.stdin.end();
          // When it still waits; once it holds the lock, `cat` ends with its stdin.
          holder.kill();
        }),
    );

    yield* Deferred.await(held);
  });

const describeCmd = (
  run: Cmd.Cmd<unknown> | ((shard: Step.Shard) => Cmd.Cmd<unknown>),
  count: number,
) => Cmd.show(typeof run === "function" ? run({ index: 1, count, files: ["<files>"] }) : run);

/**
 * Which planned builds each build uses: a build needs another when the other's derivation is in its
 * closure, keeping only direct links (`deps → release → gate`, not also `deps → gate`). Two steps of
 * the same derivation are one build to Nix and get no link.
 */
export const directUses = (
  builds: ReadonlyArray<{ readonly name: string; readonly drv: string }>,
  closures: ReadonlyMap<string, ReadonlySet<string>>,
) => {
  const uses = (a: (typeof builds)[number], b: (typeof builds)[number]) =>
    a.drv !== b.drv && (closures.get(b.name)?.has(a.drv) ?? false);

  const edges = new Map<string, Array<string>>();

  for (const b of builds) {
    const direct = builds.filter(
      (a) => uses(a, b) && !builds.some((c) => c !== a && uses(a, c) && uses(c, b)),
    );

    if (direct.length > 0)
      edges.set(
        b.name,
        direct.map((a) => a.name),
      );
  }

  return edges;
};

/** The store paths each path in the closures of `drvs` refers to, or undefined where Nix lacks one of them. */
const references = (drvs: ReadonlyArray<string>) =>
  Exec.run(["nix", "path-info", "--json", "--json-format", "1", "--recursive", "--", ...drvs]).pipe(
    Effect.flatMap((out) =>
      Effect.try(
        () =>
          JSON.parse(out) as Record<string, { readonly references: ReadonlyArray<string> } | null>,
      ),
    ),
    Effect.map((infos) =>
      Object.values(infos).includes(null)
        ? undefined
        : Object.entries(infos).map(([path, info]) => [path, info!.references] as const),
    ),
    Effect.orElseSucceed(() => undefined),
  );

/** Which of `drvs` are in the closure of each of them, itself included, by the references in `graph`. */
export const amongClosures = (
  drvs: ReadonlyArray<string>,
  graph: ReadonlyMap<string, ReadonlyArray<string>>,
) => {
  const bits = new Map(drvs.map((drv, i) => [drv, 1n << BigInt(i)]));
  /** Per path, the bits of the `drvs` in its closure: closures share most paths, so each is walked once. */
  const held = new Map<string, bigint>();
  const entered = new Set<string>();
  const stack = [...drvs];

  while (stack.length > 0) {
    const path = stack.at(-1)!;
    const next = graph.get(path) ?? [];

    if (!held.has(path) && !entered.has(path)) {
      entered.add(path);
      stack.push(...next.filter((p) => !entered.has(p)));
      continue;
    }

    stack.pop();

    if (!held.has(path))
      held.set(
        path,
        next.reduce((all, p) => all | (held.get(p) ?? 0n), bits.get(path) ?? 0n),
      );
  }

  return new Map(
    drvs.map((drv) => [
      drv,
      new Set(drvs.filter((other) => (held.get(drv)! & bits.get(other)!) !== 0n)),
    ]),
  );
};

/**
 * `directUses` of `builds`, with the references their closures hold kept in `graph` for the next call. One
 * query for all closures, which mostly overlap: one per build walked fleet's 90 closures of up to 25,000
 * paths each, and was two thirds of its plans' CPU. Where Nix lacks one derivation, each is asked for alone,
 * so only that one loses its edges.
 */
export const buildEdges = (
  builds: ReadonlyArray<{ readonly name: string; readonly drv: string }>,
  graph: Map<string, ReadonlyArray<string>> = new Map(),
) =>
  Effect.gen(function* () {
    if (builds.length < 2) return new Map<string, Array<string>>();
    const drvs = [...new Set(builds.map((b) => b.drv))];
    const missing = only(drvs).filter((drv) => !graph.has(drv));

    if (missing.length > 0) {
      const found =
        (yield* references(missing)) ??
        (yield* Effect.forEach(missing, (drv) => references([drv]), { concurrency: 4 })).flatMap(
          (some) => some ?? [],
        );

      for (const [path, refs] of found) graph.set(path, refs);

      // What Nix lacks isn't asked for again: it would make every later call ask for each derivation alone.
      for (const drv of missing) if (!graph.has(drv)) graph.set(drv, []);
    }

    const among = amongClosures(drvs, graph);

    return directUses(builds, new Map(builds.map((b) => [b.name, among.get(b.drv)!])));
  });

/** The other Linux systems a portable task's dev shells evaluate for beside the run's own. */
const othersOf = (system: string) =>
  linuxSystems.includes(system) ? linuxSystems.filter((s) => s !== system) : [];

/** The dev shells a portable task and its setup would enter on agents of the other Linux systems. */
const portableShells = (p: Calder.Plan["steps"][number]) => {
  const def = p.step.def;

  if (def._tag !== "Task" || !portable(def, p.preview)) return [];

  const setupShell =
    def.setup === undefined || def.setup.def._tag !== "Setup" ? undefined : def.setup.def.shell;

  return [def.shell!, ...(setupShell === undefined ? [] : [setupShell])];
};

/**
 * The dev shell a task or setup enters, whose derivation its key names: its platform's, or the run's system's
 * for one without a platform, also where that may run on another Linux system (`portable`).
 */
const shellAttr = (
  def: Extract<Step.Any["def"], { readonly _tag: "Task" | "Setup" }>,
  system: string,
) => (def.shell === undefined ? null : Flake.attrPath(def.shell, def.platform ?? system));

/**
 * The attributes a plan evaluates or leaves to its builds: the dev shells its tasks and setups enter
 * (`shells`), those its portable tasks would enter on agents of the other Linux systems (`spares`), and its
 * builds. `attrs` has them all, dev shells first: an evaluator's later attributes' footprints include what
 * earlier ones read, and a shell, which reads little more than the flake's Nix files, then keeps its record
 * when sources change.
 */
const planAttrs = (plan: Calder.Plan, system: string) => {
  const builds = plan.steps.flatMap((p) =>
    p.step.def._tag === "Build" ? [Flake.attrPath(p.step.def.ref, system)] : [],
  );

  const shells = [
    ...new Set(
      plan.steps.flatMap((p) => {
        const def = p.step.def;
        const attr = def._tag === "Task" || def._tag === "Setup" ? shellAttr(def, system) : null;

        return attr === null ? [] : [attr];
      }),
    ),
  ];

  // They evaluate with the plan's, and one that doesn't keeps the task off that system instead of failing the plan.
  const spares = [
    ...new Set(
      plan.steps.flatMap((p) =>
        portableShells(p).flatMap((shell) => othersOf(system).map((s) => Flake.attrPath(shell, s))),
      ),
    ),
  ].filter((attr) => !shells.includes(attr));

  return { builds, shells, spares, attrs: [...new Set([...shells, ...spares, ...builds])] };
};

/**
 * The dev shells a push to the base of a pull request or check would enter, with the base. A task key includes
 * its shell, so one that doesn't evaluate would stop that push's run at its plan, after the merge.
 */
const pushShells = (project: Calder.Project, { event, system }: RunInfo) =>
  Effect.gen(function* () {
    if (event._tag !== "PullRequest" && event._tag !== "Check") return { base: "", shells: [] };
    const plan = yield* Calder.plan(project, Event.push(event.base));

    return { base: event.base, shells: planAttrs(plan, system).shells };
  });

/** Why a dev shell threw, in Nix's words: an evaluation of many attributes only sees that it did. */
const whyThrew = (run: RunInfo, shell: string) =>
  Effect.gen(function* () {
    const { flake, env } = yield* inPlace(run.flake);

    const { stderr } = yield* Exec.exec(["nix", "eval", "--raw", `${flake}#${shell}.drvPath`], {
      env: { ...process.env, ...(yield* FetchEnv), ...env },
    });

    const lines = stderr.trim().split("\n");
    const last = lines.findLastIndex((line) => line.trimStart().startsWith("error:"));

    return last < 0
      ? "it threw"
      : lines
          .slice(last, last + 5)
          .map((line) => line.trim())
          .join("\n");
  }).pipe(
    Effect.scoped,
    Effect.timeout("2 minutes"),
    Effect.orElseSucceed(() => "it threw"),
  );

/**
 * Nix's words for a download that failed, such as one that only a push's job may make, or for a derivation it
 * had to build to go on evaluating, which may be a download.
 */
const fetchFailed =
  /unable to download|cannot build|(failed|failure) to fetch|(couldn't|could not) (connect|resolve)|HTTP error|timed out|connection (refused|reset)/i;

/** Turns a plan into the wire format, resolving tree ids, dev shells and task keys at the revision. */
export const resolve = (
  plan: Calder.Plan,
  project: Calder.Project,
  run: RunInfo,
  repo: RepoAt,
  earlier?: Earlier,
  options: {
    /** Footprint records this run may trust. */
    readonly records?: Records | undefined;
  } = {},
) =>
  Effect.gen(function* () {
    yield* checkFiles(project, repo);
    const shared = project.shared === undefined ? [] : yield* paths(repo, project.shared);
    const own = planAttrs(plan, run.system);
    const { shells, spares } = own;
    const onPush = yield* pushShells(project, run);
    const pushOnly = onPush.shells.filter((shell) => !shells.includes(shell));
    const attrs = [...new Set([...shells, ...spares, ...pushOnly, ...own.attrs])];
    const others = othersOf(run.system);
    const job = Option.getOrUndefined(yield* Effect.serviceOption(Job));
    const log: Log = (text) => (job === undefined ? Effect.void : job.log("calder", text));
    const refused = attrs.filter((attr) => Flake.components(attr) === null);

    if (refused.length > 0) {
      return yield* Calder.PlanError.make({
        message: `${refused.join(", ")}: not an attribute path Calder evaluates (letters, digits and _'+- per name, or those and . in double quotes)`,
      });
    }

    const reused =
      earlier === undefined
        ? undefined
        : yield* fromEarlier(
            earlier,
            attrs,
            {
              committed: yield* Repo.make(run.mirror, earlier.revision).pipe(
                Effect.flatMap((at) => at.committed),
                Effect.option,
              ),
              nix: yield* Effect.flatMap(repo.files, (files) =>
                repo.read(files.filter((f) => f.endsWith(".nix"))),
              ),
            },
            log,
          );

    // Attributes whose recorded footprint holds here need no evaluation, nor does the app's name.
    const at = Footprint.tree(yield* repo.entries);

    const context =
      options.records === undefined ? undefined : yield* evaluationContext(run.system);

    const records = context === undefined ? undefined : options.records;
    const unreused = attrs.filter((attr) => reused?.has(attr) !== true);

    const taken =
      records === undefined || unreused.length === 0
        ? new Map<
            string,
            { readonly derivation: Derivation | null; readonly id: number | undefined }
          >()
        : yield* inStore(fromRecords(records, unreused, at, context!));

    const held = new Map([...taken].map(([attr, h]) => [attr, h.derivation]));
    const heldApp = records === undefined ? undefined : appFromRecords(records, at, context!);

    const known = new Map([...(reused ?? []), ...held]);

    // Builds whose footprints changed are evaluated together once the run's first of them runs, which
    // records their footprints (see Runs.ts `evaluation`). The plan evaluates only dev shells, which task
    // keys need now.
    const unknown = attrs.filter(
      (attr) => !known.has(attr) && [shells, spares, pushOnly].some((some) => some.includes(attr)),
    );

    const deferred = attrs.filter((attr) => !known.has(attr) && !unknown.includes(attr));

    if (deferred.length > 0)
      yield* log(`left ${deferred.length} builds to evaluate when the first of them runs`);

    // Until then, a deferred build waits for a build slot of the system its last record built for.
    const lastSystem = new Map(
      (records?.evaluations ?? [])
        .toReversed()
        .flatMap((e) => (e.derivation === null ? [] : [[e.attr, e.derivation.system] as const])),
    );

    const ordered = (some: ReadonlyArray<string>) =>
      Effect.map(lastClosures(some, records), (closures) =>
        byDependencies(some, closures, ownReads(records)),
      );

    const rest = yield* ordered(unknown);
    const appEarlier = reused !== undefined && earlier?.app !== undefined;
    const needsApp = !appEarlier && heldApp === undefined;
    const recording = rest.length > 0 || needsApp ? yield* recorder(run, repo) : undefined;

    if (held.size > 0)
      yield* log(
        `took ${held.size} of ${attrs.length} attributes from footprints that hold at this commit`,
      );

    // When the flake fails to load, builds evaluate on their own when they run, but keys need the dev
    // shells now. An attribute too large to evaluate would swap as much in its build.
    const nothing = {
      derivations: new Map<string, Derivation | null>(),
      errors: new Map<string, string>(),
      tooLarge: new Map<string, TooLarge>(),
      recorded: undefined,
    };

    const result =
      reused !== undefined && rest.length === 0
        ? nothing
        : yield* derivations(run, rest, localCache(run.trust), log, undefined, {
            recorder: recording,
          }).pipe(
            Effect.catchIf(
              (e) => e._tag !== "TooLarge",
              (e) =>
                log(
                  `the flake did not load, so only the dev shells are evaluated: ${
                    e._tag === "CommandFailed"
                      ? e.stderr.trim().split("\n").slice(-3).join(" ")
                      : e.message
                  }`,
                ).pipe(
                  Effect.andThen(
                    derivations(
                      run,
                      shells.filter((shell) => rest.includes(shell)),
                      localCache(run.trust),
                      log,
                    ),
                  ),
                  Effect.retry({
                    times: 2,
                    schedule: Schedule.exponential("2 seconds"),
                    while: (e) => e._tag !== "TooLarge",
                  }),
                ),
            ),
            // None of its own tasks waits for these: a push's shells are `unsure` then.
            Effect.catchIf(
              () => !rest.some((attr) => shells.includes(attr)),
              (e) => Effect.as(log(e.message), nothing),
            ),
            Effect.mapError((e) =>
              Calder.PlanError.make({
                message:
                  e._tag === "TooLarge"
                    ? e.message
                    : `Nix could not evaluate the dev shells ${shells.join(", ")}, which task keys include: ${
                        e._tag === "CommandFailed"
                          ? e.stderr.trim().split("\n").slice(-10).join("\n")
                          : e.message
                      }`,
              }),
            ),
          );

    // A spare shell too large to evaluate only keeps its tasks off that system, and a push's job may hold more.
    const large = [...result.tooLarge].find(([attr]) => shells.includes(attr));

    if (large !== undefined) return yield* Calder.PlanError.make({ message: large[1].message });
    const evaluated = new Map([...known, ...result.derivations]);
    // Evaluated in the order a plan evaluates, so their footprints keep as much as the plan's would.
    const left = deferred.filter((attr) => !evaluated.has(attr));
    const order = left.length === 0 ? [] : yield* ordered(left);

    /** Why the shells didn't evaluate, each. */
    const reasons = (some: ReadonlyArray<string>) =>
      Effect.map(
        Effect.forEach(some, (shell) => {
          const said = result.errors.get(shell);

          return Effect.map(
            said ? Effect.succeed(said) : whyThrew(run, shell),
            (why) => `${shell}: ${why}`,
          );
        }),
        (all) => all.join("; "),
      );

    const broken = shells.filter((shell) => !evaluated.get(shell));

    if (broken.length > 0)
      return yield* Calder.PlanError.make({
        message: `A dev shell did not evaluate, and task keys include it. ${yield* reasons(broken)}`,
      });

    // Of a push's shells only a fault of their own fails the pull request: the push's job may reach hosts and
    // hold memory that this one can't.
    const unsure = pushOnly.filter(
      (shell) =>
        !evaluated.has(shell) &&
        (!result.errors.has(shell) || fetchFailed.test(result.errors.get(shell)!)),
    );

    const brokenOnPush = pushOnly.filter(
      (shell) => !evaluated.get(shell) && !unsure.includes(shell),
    );

    for (const shell of unsure)
      yield* log(
        `couldn't tell whether ${shell} evaluates, which a push to ${onPush.base} needs: ${
          result.tooLarge.get(shell)?.message ??
          result.errors.get(shell) ??
          "the flake did not load"
        }`,
      );

    if (brokenOnPush.length > 0)
      return yield* Calder.PlanError.make({
        message: `A dev shell did not evaluate, and a push to ${onPush.base} needs it: its run would stop at its plan, and does already if ${onPush.base} has the same fault. ${yield* reasons(brokenOnPush)}`,
      });

    const toolchainOf = (shell: string | null) =>
      shell === null ? null : evaluated.get(shell)!.drv;

    const dependencies = (yield* repo.entries).filter((e) =>
      dependencyFiles.some((re) => re.test(e.path)),
    );

    const uses = yield* buildEdges(
      plan.steps.flatMap((p) => {
        const def = p.step.def;

        const derivation =
          def._tag === "Build" ? evaluated.get(Flake.attrPath(def.ref, run.system)) : undefined;

        return derivation ? [{ name: p.name, drv: derivation.drv }] : [];
      }),
    );

    // A setup's key covers what its prepared workspace depends on; its tasks start from it.
    const setupKeys = new Map(
      yield* Effect.forEach(
        plan.steps.filter((p) => p.step.def._tag === "Setup"),
        (p) =>
          Effect.gen(function* () {
            const def = p.step.def;

            if (def._tag !== "Setup") return [p.name, ""] as const;
            const inputs = (yield* paths(repo, def.inputs)).slice().toSorted();
            const ids = yield* repo.objectIds(inputs);
            const shell = shellAttr(def, run.system);

            return [
              p.name,
              sha256({
                kind: "setup",
                inputs: inputs.map((path) => [path, ids.get(path) ?? null]),
                toolchain: toolchainOf(shell),
                command: Cmd.show(def.run),
                keep: def.keep,
                path: def.path,
                env: Object.entries(def.env).toSorted(),
                platform: def.platform ?? null,
              }),
            ] as const;
          }),
      ),
    );

    /**
     * The other systems whose agents may run a portable task. A shell of another system's attribute may
     * still build for the run's, which that system can't enter.
     */
    const systemsOf = (p: (typeof plan.steps)[number]) =>
      others.length === 0 || portableShells(p).length === 0
        ? undefined
        : others.filter((s) =>
            portableShells(p).every(
              (shell) => evaluated.get(Flake.attrPath(shell, s))?.system === s,
            ),
          );

    const steps = yield* Effect.forEach(
      plan.steps,
      (p) =>
        Effect.gen(function* () {
          const def = p.step.def;

          // The worker applies a step's policies to builds, tasks and actions only.
          const timeout =
            def._tag === "Build" || def._tag === "Task" || def._tag === "Action"
              ? Policies.limit(p.step.policies)
              : null;

          const base = {
            name: p.name,
            kind: p.kind,
            needs: [...p.needs, ...(uses.get(p.name) ?? []).filter((n) => !p.needs.includes(n))],
            exits: p.exits,
            after: p.after,
            ...(p.gates.length === 0 ? {} : { gates: p.gates }),
            target: p.target,
            neverReuse: p.neverReuse || (def._tag === "Task" && def.reuse === "never"),
            ...(timeout === null ? {} : { timeout }),
            build: null,
            setup: null,
            task: null,
            action: null,
            output: null,
          } satisfies Partial<PlannedStep>;

          switch (def._tag) {
            case "Build": {
              const attr = Flake.attrPath(def.ref, run.system);
              const derivation = evaluated.get(attr) ?? null;
              const system = derivation?.system ?? lastSystem.get(attr) ?? null;

              return {
                ...base,
                detail: attr,
                build: {
                  attr,
                  drv: derivation?.drv ?? null,
                  out: derivation?.out ?? null,
                  system,
                  ...(def.reserve === undefined ? {} : { reserve: def.reserve }),
                  ...(def.prefer === undefined ? {} : { prefer: def.prefer }),
                },
              };
            }

            case "Setup": {
              // Where its tasks may go, it may go too: it prepares the workspace there.
              const systems = [
                ...new Set(
                  plan.steps.flatMap((t) =>
                    t.step.def._tag === "Task" && t.step.def.setup?.name === p.name
                      ? (systemsOf(t) ?? [])
                      : [],
                  ),
                ),
              ];

              return {
                ...base,
                detail: Cmd.show(def.run),
                setup: {
                  deps: setupKeys.get(p.name)!,
                  platform: def.platform ?? null,
                  ...(systems.length === 0 ? {} : { systems }),
                },
              };
            }

            case "Output":
              return {
                ...base,
                detail: `${def.task.name}.outputs.${def.output}`,
                output: { task: def.task.name, output: def.output },
              };
            case "Deploy":
              return {
                ...base,
                neverReuse: true,
                detail: `${def.host} from ${def.system.name}`,
                deploy: {
                  host: def.host,
                  system: def.system.name,
                  probes: {
                    units: [...def.probes.units],
                    urls: [...def.probes.urls],
                    withinMs: Duration.toMillis(def.probes.within),
                  },
                  ...(def.trial === true ? { trial: true } : {}),
                  ...(def.promote === true ? { promote: true } : {}),
                },
              };
            case "Action":
              return {
                ...base,
                detail: p.name,
                action: {
                  deploy: def.grants.deploy === true,
                  secrets: [...(def.grants.secrets ?? [])],
                  preview: p.preview,
                },
              };
            case "Task": {
              const inputs = [
                ...new Set([...(yield* paths(repo, def.inputs)), ...shared]),
              ].toSorted();

              const ids = yield* repo.objectIds(inputs);

              const split =
                def.shards?.split === undefined ? [] : yield* paths(repo, def.shards.split);

              const splitIds =
                split.length === 0 ? new Map<string, string>() : yield* repo.objectIds(split);

              const shell = shellAttr(def, run.system);
              const toolchain = toolchainOf(shell);
              const count = def.shards?.count ?? 1;

              const command =
                typeof def.run === "function" ? def.run({ index: 1, count, files: [] }) : def.run;

              const setup = def.setup === undefined ? null : setupKeys.get(def.setup.name)!;

              const keyBase = sha256({
                kind: "task",
                inputs: inputs.map((path) => [path, ids.get(path) ?? null]),
                split: split.map((path) => [path, splitIds.get(path) ?? null]),
                toolchain,
                setup,
                command: describeCmd(def.run, count),
                env: Object.entries(def.env).toSorted(),
                secrets: Object.entries(def.secrets)
                  .map(([env, ref]) => [env, ref.name])
                  .toSorted(),
                // Two pull requests with the same trees must not share a preview's result. Absent otherwise,
                // so the keys of tasks that don't read it stay what they were.
                ...(command.pullRequest
                  ? { pullRequest: Event.pullRequestNumber(run.event) ?? null }
                  : {}),
                // Absent without artifacts, so the keys of tasks without them stay what they were.
                ...(Object.keys(def.artifacts).length === 0
                  ? {}
                  : {
                      artifacts: Object.entries(def.artifacts)
                        .map(([env, s]) => [env, s.name])
                        .toSorted(),
                    }),
                report: def.report ?? null,
                outputs: Object.entries(def.outputs).toSorted(),
                shards: def.shards?.count ?? null,
                platform: def.platform ?? null,
                // What it reaches decides what it checks. Absent without, so other tasks' keys stay.
                ...((def.reach?.length ?? 0) === 0 ? {} : { reach: [...def.reach!].toSorted() }),
              });

              return {
                ...base,
                detail: describeCmd(def.run, count),
                task: {
                  shell,
                  keyBase,
                  inputs,
                  interpolates: [
                    ...new Set(
                      [...command.steps, ...Object.values(def.artifacts)].map((s) => s.name),
                    ),
                  ],
                  shards: def.shards?.count ?? null,
                  each: def.each === undefined ? null : yield* eachKeys(repo, def.each, keyBase),
                  deps:
                    setup ??
                    sha256({ dependencies: dependencies.map((e) => [e.path, e.oid]), toolchain }),
                  outputs: Object.keys(def.outputs),
                  secrets: [...Step.taskSecrets(def)],
                  platform: def.platform ?? null,
                  offload: def.offload !== false,
                  ...(def.offload === "always" ? { agentsOnly: true } : {}),
                  ...(systemsOf(p) === undefined ? {} : { systems: systemsOf(p)! }),
                  preview: p.preview,
                  lease: def.lease ?? false,
                  ...((def.reach?.length ?? 0) === 0 ? {} : { reach: def.reach! }),
                  ...(def.noRetryCode === undefined ? {} : { noRetryCode: def.noRetryCode }),
                  ...(def.keepOutputs === undefined ? {} : { keepOutputs: def.keepOutputs }),
                },
              };
            }
          }
        }),
      { concurrency: 4 },
    );

    const appTaken = !appEarlier && heldApp !== undefined;

    const named = appEarlier
      ? { app: earlier!.app!, recorded: undefined }
      : appTaken
        ? { app: heldApp.app, recorded: undefined }
        : yield* appOf(run, localCache(run.trust), recording);

    const recorded = merge(result.recorded, named.recorded);

    const fromRecordIds = [
      ...[...taken].flatMap(([attr, h]) => (h.id === undefined ? [] : [[attr, h.id] as const])),
      ...(appTaken && heldApp.id !== undefined ? [[appAttr, heldApp.id] as const] : []),
    ];

    const spec: PlanSpec = {
      version: 1,
      app: named.app,
      trust: plan.trust,
      reuse: plan.reuse,
      schedules: plan.schedules,
      pushes: plan.pushes,
      closes: plan.closes,
      steps,
      derivations: Object.fromEntries(evaluated),
      ...(recorded === undefined ? {} : { recorded }),
      ...(order.length === 0 ? {} : { deferred: order }),
      ...(reused === undefined
        ? {}
        : {
            reused: {
              revision: earlier!.revision,
              attrs: [...reused.keys(), ...(appEarlier ? [appAttr] : [])],
            },
          }),
      // Which record gave each attribute this plan took, the app's name included, so a wrong record's
      // deploys can be listed and the controller knows whose records the plan trusted.
      ...(fromRecordIds.length === 0 ? {} : { fromRecords: Object.fromEntries(fromRecordIds) }),
    };

    return spec;
  });

/**
 * The records a plan of `run`'s revision would take (`fromRecords`, `appFromRecords`), one per attribute and
 * the app's name's last, for the audit to check (`audit`), in the order a plan evaluates their attributes,
 * so its evaluators share what they have in common; with the Nix settings they were picked under, which
 * an agent's must match. Evaluates nothing.
 */
export const heldRecords = (plan: Calder.Plan, run: RunInfo, repo: RepoAt, records: Records) =>
  Effect.gen(function* () {
    // Read once: the settings it reports are the ones it picked under.
    const settings = yield* nixSettings.pipe(Effect.option);

    if (Option.isNone(settings)) return undefined;
    const context = contextOf(settings.value, run.system);
    const at = Footprint.tree(yield* repo.entries);
    const attrs = planAttrs(plan, run.system).attrs;
    const taken = yield* inStore(fromRecords(records, attrs, at, context));

    const app = appFromRecords(records, at, context);

    const ids = new Set(
      [...[...taken.values()].map((t) => t.id), app?.id].filter((id) => id !== undefined),
    );

    const held = attrs.filter((attr) => taken.has(attr));
    const order = byDependencies(held, yield* lastClosures(held, records), ownReads(records));

    const evaluations = records.evaluations
      .filter((e) => e.id !== undefined && ids.has(e.id))
      .toSorted(
        (a, b) =>
          (a.attr === appAttr ? order.length : order.indexOf(a.attr)) -
          (b.attr === appAttr ? order.length : order.indexOf(b.attr)),
      );

    return {
      records: {
        footprints: records.footprints.filter((f) => evaluations.some((e) => e.footprint === f.id)),
        evaluations,
      } satisfies Records,
      settings: settings.value,
    };
  });

/**
 * The app's name as a fresh evaluation of `run`'s flake gives it, through the mirror and without the
 * recorder; undefined where Nix fails, such as for an input it couldn't fetch.
 */
const appName = (run: RunInfo) =>
  Effect.gen(function* () {
    const expr = `let p = (builtins.getFlake ${nixString(run.flake)}).lib.project.project or null; in if builtins.isString p then p else null`;

    const out = yield* Exec.run(["nix", "eval", "--json", "--expr", expr], {
      env: { ...process.env, ...(yield* FetchEnv) },
    });

    return (JSON.parse(out) as string | null) || null;
  }).pipe(Effect.option, Effect.map(Option.getOrUndefined));

/**
 * Checks footprint records (`held`) against a fresh evaluation of their attributes at `run`'s revision, in
 * their order, through the mirror and without the recorder, as plans evaluated before footprints, so a
 * record and its check never share a way of evaluating. Nothing it evaluates is cached or recorded.
 * Returns the records the evaluation contradicts, each with what a recorded evaluation of its attribute
 * read that the record didn't, and the attributes Nix gave no answer for, whose records it didn't check.
 */
export const audit = (run: RunInfo, repo: RepoAt, held: Records, log: Log, memory?: Memory) =>
  Effect.gen(function* () {
    const records = new Map(
      held.evaluations.filter((e) => e.attr !== appAttr).map((e) => [e.attr, e] as const),
    );

    const app = held.evaluations.find((e) => e.attr === appAttr);

    const fresh =
      records.size === 0
        ? new Map<string, Derivation | null>()
        : (yield* derivations(run, [...records.keys()], null, log, memory)).derivations;

    const wrong = [...records].flatMap(([attr, record]) => {
      const evaluated = fresh.get(attr);

      return evaluated === undefined || sameDerivation(evaluated, record.derivation)
        ? []
        : [{ attr, record, evaluated }];
    });

    const named = app === undefined ? undefined : yield* appName(run);
    const appWrong = app !== undefined && named !== undefined && named !== (app.app ?? null);

    // What the wrong records' attributes read, recorded again for the log only.
    const again =
      wrong.length === 0
        ? undefined
        : yield* Effect.gen(function* () {
            const r = yield* recorder(run, repo);

            if (r === undefined) return undefined;

            const out = yield* derivations(
              run,
              wrong.map((w) => w.attr),
              null,
              log,
              memory,
              { recorder: r },
            );

            return out.recorded;
          }).pipe(Effect.option, Effect.map(Option.getOrUndefined));

    const mismatches = [
      ...wrong.map((w): Mismatch => ({
        attr: w.attr,
        recorded: w.record.derivation,
        evaluated: w.evaluated,
        missed: missedBy(held, again, w.attr),
        ...(w.record.id === undefined ? {} : { record: w.record.id }),
      })),
      ...(appWrong
        ? [
            {
              attr: appAttr,
              recorded: null,
              evaluated: null,
              missed: [],
              ...(app.id === undefined ? {} : { record: app.id }),
            } satisfies Mismatch,
          ]
        : []),
    ];

    const unchecked = [
      ...[...records.keys()].filter((attr) => !fresh.has(attr)),
      ...(app !== undefined && named === undefined ? [appAttr] : []),
    ];

    return { mismatches, unchecked };
  });
