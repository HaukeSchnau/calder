import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as HttpRouter from "effect/http/HttpRouter";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { basename, join } from "node:path";
import type { Domain } from "@calder-ci/api";
import * as Exec from "#/Exec.ts";
import type { Pool } from "#/Protocol.ts";
import { only } from "#/StorePaths.ts";
import { hashOf } from "./Cache.ts";
import { Projects } from "./Projects.ts";
import * as Rows from "./Rows.ts";

const roots = (stateDir: string) => join(stateDir, "gcroots");

const rootingPermits = 1_000;

/**
 * A settle holds a permit while it roots outputs and writes the rows that name them, and so do a rerun while it
 * reopens its run and the retention prune while it drops one. The output sweep holds every permit from its first look
 * at the rows until it removed the roots that nothing names.
 */
export const rooting = Semaphore.makeUnsafe(rootingPermits);

/**
 * Keeps an output from Nix's garbage collector with an indirect root: a link in Calder's state directory
 * that the daemon registers, which holds the path while the link exists. `sweep` removes it.
 */
export const root = (stateDir: string, path: string, options: ReadonlyArray<string> = []) =>
  Effect.suspend(() => {
    const link = join(roots(stateDir), basename(path));

    if (hashOf(path) === undefined || existsSync(link)) return Effect.void;
    mkdirSync(roots(stateDir), { recursive: true });

    return Exec.run([
      "nix-store",
      ...options,
      "--add-root",
      link,
      "--realise",
      ...only([path]),
    ]).pipe(Effect.asVoid);
  });

/** Where each run's derivations have their roots, one directory per run. */
export const derivationRoots = (stateDir: string) => join(stateDir, "derivations");

/**
 * Keeps a build's output in the store until the run ends, beside its derivation roots. Nothing else roots it,
 * and a release that waits for its promotion would otherwise be collected: srv-2's nightly collection deleted
 * t3code-801's release between its build and its promotion. Only a path this store holds is rooted; one only
 * in the binary cache stays there rather than being downloaded, also when the path left between the check and
 * the root, since a rerun roots under a lock that Delivery's round waits for. Returns whether the path is
 * rooted for the run, which it isn't when this store no longer holds it.
 */
export const rootBuilt = (stateDir: string, runId: string, path: string) =>
  Effect.suspend(() => {
    const link = join(derivationRoots(stateDir), runId, basename(path));

    if (hashOf(path) === undefined || !existsSync(path)) return Effect.succeed(false);

    if (existsSync(link)) return Effect.succeed(true);

    return addRoot(stateDir, runId, path, ["--option", "substitute", "false"]).pipe(
      Effect.as(true),
    );
  });

/**
 * Makes a build's output valid in this store, substituting it from the binary cache if this store lost it,
 * and roots it like `rootBuilt`. Fails when the cache can't be asked or has it no more, and then only building
 * it again may bring it back.
 */
export const realiseBuilt = (stateDir: string, runId: string, path: string) =>
  addRoot(stateDir, runId, path, []);

const addRoot = (stateDir: string, runId: string, path: string, options: ReadonlyArray<string>) =>
  Effect.suspend(() => {
    mkdirSync(join(derivationRoots(stateDir), runId), { recursive: true });

    return Exec.run([
      "nix-store",
      ...options,
      "--add-root",
      join(derivationRoots(stateDir), runId, basename(path)),
      "--realise",
      ...only([path]),
    ]);
  }).pipe(Effect.asVoid);

/** Drops a run's derivation roots. */
export const unrootDerivations = (stateDir: string, runId: string) =>
  Effect.try(() =>
    rmSync(join(derivationRoots(stateDir), runId), { recursive: true, force: true }),
  );

/** Drops the derivation roots of every run but `active`, such as runs that ended while the controller was down. */
export const sweepDerivations = (stateDir: string, active: ReadonlySet<string>) =>
  Effect.try(() => {
    const dir = derivationRoots(stateDir);
    const runs = existsSync(dir) ? readdirSync(dir) : [];

    for (const run of runs)
      if (!active.has(run)) rmSync(join(dir, run), { recursive: true, force: true });
  });

/** Where deploys keep the builds they read for a later run (`holdDeploy`): a directory per project and step, in it one per run. */
export const deployRoots = (stateDir: string) => join(stateDir, "deploys");

const deploySlot = (stateDir: string, project: string, step: string) =>
  join(deployRoots(stateDir), encodeURIComponent(project), encodeURIComponent(step));

/** The runs, by number, whose builds a step keeps. */
const holding = (dir: string) =>
  (existsSync(dir) ? readdirSync(dir) : []).map(Number).filter(Number.isInteger);

/**
 * Keeps the builds a deploy read in the store after its run ends, until the same step of this run or a newer one
 * deploys (`releaseDeploy`). A run's own roots go when it ends, but what it built may deploy in a later run: a
 * promotion that failed runs again hours later. Without a root, srv-2's nightly collection deletes it in between,
 * and the later run fetches it from the binary cache, if that still has it, or builds it again. A step keeps one
 * run's builds, the newest's, since no later run deploys an older one's. Host deploys keep none: the binary cache
 * keeps their system as the host's pin. Paths this store doesn't hold are left out.
 */
export const holdDeploy = (
  stateDir: string,
  project: string,
  step: string,
  run: number,
  paths: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const dir = deploySlot(stateDir, project, step);
    const held = yield* Effect.try(() => holding(dir));

    if (held.some((r) => r > run)) return;
    const mine = join(dir, String(run));
    yield* Effect.try(() => mkdirSync(mine, { recursive: true }));

    for (const path of paths) {
      const link = join(mine, basename(path));

      if (hashOf(path) === undefined || !existsSync(path) || existsSync(link)) continue;
      yield* Exec.run([
        "nix-store",
        "--option",
        "substitute",
        "false",
        "--add-root",
        link,
        "--realise",
        ...only([path]),
      ]);
    }

    // The new roots hold before the older run's go. Touched, so `sweepDeploys` tells a step that still deploys.
    yield* Effect.try(() => {
      const now = new Date();
      utimesSync(mine, now, now);

      for (const r of held)
        if (r < run) rmSync(join(dir, String(r)), { recursive: true, force: true });
    });
  });

/** Drops what a step kept for a later run (`holdDeploy`) once the step of this run or a newer one deployed. */
export const releaseDeploy = (stateDir: string, project: string, step: string, run: number) =>
  Effect.try(() => {
    const dir = deploySlot(stateDir, project, step);

    for (const r of holding(dir))
      if (r <= run) rmSync(join(dir, String(r)), { recursive: true, force: true });
  });

/**
 * Drops what steps kept (`holdDeploy`) that no run reached for `days`, such as a project's that stopped deploying.
 * A step that still deploys keeps its builds afresh in every run that reaches it.
 */
export const sweepDeploys = (stateDir: string, days: number) =>
  Effect.try(() => {
    const cutoff = Date.now() - days * 86_400_000;

    const below = (dir: string) =>
      existsSync(dir) ? readdirSync(dir).map((name) => join(dir, name)) : [];

    for (const project of below(deployRoots(stateDir))) {
      for (const step of below(project)) {
        for (const run of below(step))
          if (statSync(run).mtimeMs < cutoff) rmSync(run, { recursive: true, force: true });
      }
    }
  });

/**
 * Notes with the row of a step that passed with `outputs` how long the store keeps them (Task `keepOutputs`), and that
 * they are its branch's newest. The default branch says how long for its project, a pull request only for its own
 * outputs, and another branch or a check not at all. What a newer run said stands, as when an older one runs again.
 */
export const kept = (
  run: Rows.RunRow,
  pool: Pool,
  step: string,
  outputs: Record<string, string>,
  keep: number | undefined,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    if (run.pr !== null || pool === "default-branch")
      yield* sql`insert into output_limits (project, step, pr, keep, run)
        values (${run.project}, ${step}, ${run.pr ?? 0}, ${keep ?? null}, ${run.number})
        on conflict do update set keep = excluded.keep, run = excluded.run where excluded.run >= run`;

    if (run.pr === null && (JSON.parse(run.event) as Domain.Event)._tag !== "Check")
      yield* sql`insert into newest_outputs (project, step, branch, outputs, run)
        values (${run.project}, ${step}, ${run.branch ?? ""}, ${JSON.stringify(outputs)}, ${run.number})
        on conflict do update set outputs = excluded.outputs, run = excluded.run where excluded.run >= run`;
  });

/** The branches each project had `at` some time, or null when nobody could say. */
export interface Branches {
  readonly at: number;
  readonly of: ReadonlyMap<string, ReadonlySet<string> | null>;
}

/**
 * Whether the branch of a run from `created_at` exists, or may. The newest outputs of one that doesn't are like any
 * others.
 */
const exists = (branches: Branches, project: string, branch: string, created_at: number) => {
  const known = branches.of.get(project);

  // One without any is a repository nobody pushed to yet.
  return !known?.size || known.has(branch) || created_at >= branches.at;
};

/** A step or a result that names outputs a limit counts for (`kept`), and its run. */
interface Limited {
  readonly source: "steps" | "results";
  readonly id: number;
  readonly project: string;
  readonly step: string;
  readonly pr: number;
  readonly keep: number | null;
  readonly run: string;
  /** The run's branch, or null for a pull request's or a check's, none of whose outputs is the newest of anything. */
  readonly branch: string | null;
  readonly passed: number;
  readonly runPassed: number;
  readonly created_at: number;
  readonly finished_at: number | null;
}

/**
 * The rows of `steps` and `results` whose outputs the store no longer keeps for them, by their limit (`kept`): those
 * of runs that ended longer ago. A living branch's newest that passed stay, and so do those of its newest passed run,
 * which `<project>-latest` stands for (`latestRun`).
 */
const expired = (now: number, branches: Branches) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const newestOf = yield* sql<{
      project: string;
      step: string;
      branch: string;
      created_at: number | null;
    }>`select project, step, branch, (select created_at from runs
        where project = newest_outputs.project and branch = newest_outputs.branch and number = newest_outputs.run) as created_at
      from newest_outputs`;

    for (const { project, step, branch, created_at } of newestOf)
      if (!exists(branches, project, branch, created_at ?? 0))
        yield* sql`delete from newest_outputs where project = ${project} and step = ${step} and branch = ${branch}`;

    const limits = yield* sql<{
      project: string;
      step: string;
      pr: number;
      keep: number | null;
    }>`select project, step, pr, keep from output_limits`;

    if (limits.every((l) => l.keep === null)) return [];
    const rows: Array<Limited> = [];

    // Ids from the indexes on outputs alone, then the rows in chunks: a cold read of them all took srv-2's disk four
    // seconds, which every other query would wait for. Every step that settles waits until the last (`sweep`).
    for (const { source, ids, step, passed } of [
      {
        source: "steps",
        ids: sql`select rowid as id from steps where outputs is not null and outputs != '{}'`,
        step: sql`named.name`,
        passed: sql`named.status in ('passed', 'reused')`,
      },
      {
        source: "results",
        ids: sql`select rowid as id from results where status = 'passed' and outputs != '{}'`,
        step: sql`named.step`,
        passed: sql`1`,
      },
    ])
      yield* Rows.inChunks(
        (yield* ids).map((r) => r["id"]),
        (chunk) =>
          sql<Limited>`select ${source} as source, named.rowid as id, limits.project, limits.step, limits.pr, limits.keep, runs.id as run,
              case when runs.pr is null and json_extract(runs.event, '$._tag') != 'Check' then coalesce(runs.branch, '') end as branch,
              ${passed} as passed, runs.status = 'passed' as runPassed, runs.created_at, runs.finished_at
            from ${sql(source)} as named join runs on runs.id = named.run_id join output_limits as limits
              on limits.project = runs.project and limits.step = ${step} and limits.pr = coalesce(runs.pr, 0)
            where ${sql.in("named.rowid", chunk)}`.pipe(
            Effect.tap((found) => Effect.sync(() => rows.push(...found))),
          ),
        1000,
      );

    /** Runs whose outputs stay, by project, step and branch: of the newest of `from`, on branches that exist. */
    const newest = (from: ReadonlyArray<Limited>) => {
      const found = new Map<string, Limited>();

      for (const r of from) {
        const of = JSON.stringify([r.project, r.step, r.branch]);

        if (r.branch !== null && r.passed === 1 && r.created_at > (found.get(of)?.created_at ?? 0))
          found.set(of, r);
      }

      return new Set(
        [...found.values()]
          .filter((r) => exists(branches, r.project, r.branch!, r.created_at))
          .map((r) => JSON.stringify([r.run, r.step])),
      );
    };

    const stays = newest(rows).union(newest(rows.filter((r) => r.runPassed === 1)));
    const used = new Set(rows.map((r) => JSON.stringify([r.project, r.step, r.pr])));

    // A pull request's, once its runs are pruned. The project's own holds until its default branch says otherwise.
    for (const l of limits)
      if (l.pr !== 0 && !used.has(JSON.stringify([l.project, l.step, l.pr])))
        yield* sql`delete from output_limits where project = ${l.project} and step = ${l.step} and pr = ${l.pr}`;

    // A step names what its shards took of an earlier run only once all of them ended.
    const taken = new Set(
      (yield* sql<{
        run: string;
      }>`select distinct shards.reused_from as run from runs join shards on shards.run_id = runs.id
        where runs.finished_at is null and shards.reused_from is not null`).map((r) => r.run),
    );

    return rows.filter(
      (r) =>
        r.finished_at !== null &&
        !taken.has(r.run) &&
        r.keep !== null &&
        r.finished_at + r.keep < now &&
        !stays.has(JSON.stringify([r.run, r.step])),
    );
  });

/**
 * The outputs that steps name, and passed results, which later runs may reuse, but for those past their limit
 * (`kept`), and each living branch's newest.
 */
const named = (branches: Branches, now = Date.now()) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const gone = yield* expired(now, branches);

    const ids = (source: Limited["source"]) =>
      JSON.stringify(gone.filter((r) => r.source === source).map((r) => r.id));

    const rows = yield* sql<{ path: string }>`select distinct each.value as path from (
        select outputs from steps where outputs is not null
          and rowid not in (select value from json_each(${ids("steps")}))
        union all select outputs from results where status = 'passed'
          and rowid not in (select value from json_each(${ids("results")}))
        union all select outputs from newest_outputs
      ) as named, json_each(named.outputs) as each`;

    return new Set(rows.map((r) => r.path));
  });

/**
 * Drops the roots of outputs nothing names any more, after the retention prune, or longer than their limit allows, and
 * roots the named ones still in the store that have none, such as outputs from before Calder kept roots.
 */
export const sweep = (
  stateDir: string,
  /** The branches a project has now, not at some earlier fetch, or null when nobody can say (Mirror `branches`). */
  branchesOf: (project: string) => Effect.Effect<ReadonlySet<string> | null>,
  now?: number,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const projects = yield* sql<{
      project: string;
    }>`select project from output_limits union select project from newest_outputs`;

    const at = Date.now();
    const of = new Map<string, ReadonlySet<string> | null>();

    // Before it takes the permits, which every step that settles would wait for as long as a forge takes to answer.
    for (const { project } of projects) of.set(project, yield* branchesOf(project));

    // A step roots its outputs before its rows name them, holding a permit of `rooting` until they commit
    // (Runs.ts `settle`): with all of them, no root comes between this look and the removal.
    const keep = yield* rooting.withPermits(rootingPermits)(
      Effect.gen(function* () {
        const rooted = existsSync(roots(stateDir)) ? readdirSync(roots(stateDir)) : [];
        const named_ = yield* named({ at, of }, now);

        const dropped = rooted.filter((name) => !named_.has(`/nix/store/${name}`));

        for (const name of dropped) rmSync(join(roots(stateDir), name), { force: true });

        if (dropped.length > 0)
          yield* Effect.logInfo(`let go of ${dropped.length} outputs: ${dropped.join(" ")}`);

        return named_;
      }),
    );

    yield* Effect.forEach(
      [...keep].filter((path) => existsSync(path)),
      (path) =>
        root(stateDir, path).pipe(
          Effect.catch((e) =>
            Effect.logWarning(`could not keep ${path} from the garbage collector`, e),
          ),
        ),
      { discard: true },
    );
  });

const escape = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * The file or directory a request names below an output, or null when there is none. Links count by
 * where they lead, which must be inside the output: a task could have written a link to the
 * controller's own files.
 */
export const below = (root: string, parts: ReadonlyArray<string>) => {
  const path = join(root, ...parts);

  if (!existsSync(path)) return null;
  const real = realpathSync(path);

  return real === root || real.startsWith(`${root}/`) ? real : null;
};

/**
 * The run `<project>-latest` stands for in an output's URL: the newest passed run of the project's default
 * branch whose `step` kept the output `name`.
 */
export const latestRun = (project: string, defaultBranch: string, step: string, name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* sql<{
      id: string;
    }>`select runs.id from runs join steps on steps.run_id = runs.id
      where runs.project = ${project} and runs.branch = ${defaultBranch} and runs.pr is null and runs.status = 'passed'
        and steps.name = ${step} and steps.status in ('passed', 'reused')
        and exists (select 1 from json_each(steps.outputs) where key = ${name})
      order by runs.created_at desc limit 1`;

    return rows[0]?.id;
  }).pipe(Effect.orDie);

/**
 * A step's output at `Domain.outputPath`: a file as it is, a directory as a list of links. The run
 * `<project>-latest` is `latestRun`'s, a link that shows what the default branch kept last, with
 * relative links inside the output resolving under it too.
 */
export const serve = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    const url = new URL(request.url, "http://calder");

    const [run = "", step = "", name = "", ...rest] = url.pathname
      .split("/")
      .slice(2)
      .map(decodeURIComponent);

    const latest = /^(.+)-latest$/.exec(run)?.[1];

    if (latest === undefined) return yield* serveOf(url, run, step, name, rest);

    // Store files are all from 1970, and from that Last-Modified browsers would keep them for years
    // without asking, while what this URL serves changes.
    return HttpServerResponse.setHeader(
      yield* serveLatest(url, latest, step, name, rest),
      "cache-control",
      "no-cache",
    );
  }).pipe(Effect.orDie);

/** Outputs on the private listener. The public one sends people there (Web.ts `outputs`). */
export const route = HttpRouter.add("GET", "/outputs/*", serve);

const serveLatest = (
  url: URL,
  name: string,
  step: string,
  output: string,
  rest: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const project = (yield* Projects).get(name);

    if (project === undefined)
      return HttpServerResponse.text(`there is no project ${name}`, { status: 404 });
    const runId = yield* latestRun(name, project.defaultBranch, step, output);

    if (runId === undefined)
      return HttpServerResponse.text(
        `no passed run of ${name}'s ${project.defaultBranch} kept ${step}'s output ${output}`,
        { status: 404 },
      );

    return yield* serveOf(url, runId, step, output, rest);
  });

const serveOf = (
  url: URL,
  runId: string,
  step: string,
  name: string,
  rest: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const row = yield* Rows.loadStep(runId, step);
    const root = (JSON.parse(row?.outputs ?? "{}") as Record<string, string>)[name];

    if (root === undefined)
      return HttpServerResponse.text(`${step} of ${runId} has no output ${name}`, { status: 404 });
    const real = below(root, rest);

    if (real === null)
      return HttpServerResponse.text(
        `${join(root, ...rest)} is not in the store, or not inside the output`,
        { status: 404 },
      );

    if (!statSync(real).isDirectory()) return yield* HttpServerResponse.file(real);

    // Relative, so the redirect keeps a prefix the UI is served under, such as /app.
    if (!url.pathname.endsWith("/"))
      return HttpServerResponse.redirect(`${url.pathname.split("/").pop()}/`);

    const links = readdirSync(real, { withFileTypes: true })
      .map((entry) => `${entry.name}${entry.isDirectory() ? "/" : ""}`)
      .toSorted()
      .map(
        (entry) =>
          `<li><a href="${encodeURIComponent(entry).replace(/%2F$/, "/")}">${escape(entry)}</a></li>`,
      );

    const title = escape([step, name, ...rest].filter((part) => part !== "").join(" / "));

    return HttpServerResponse.text(
      `<!doctype html><meta charset="utf-8"><title>${title}</title><h1>${title}</h1><ul>${links.join("")}</ul>`,
      {
        contentType: "text/html; charset=utf-8",
      },
    );
  });
