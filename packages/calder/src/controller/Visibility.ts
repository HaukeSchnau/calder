import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { Config } from "./Config.ts";
import { isTangled, type Repo } from "./Forge.ts";

/**
 * Which repositories on the knot anyone may see, and what of the others stays on this host. The journal and what
 * goes to the collector (Telemetry) are shipped to other hosts, so the lines and the telemetry that name a private
 * repository, its project or one of its runs go to files in the state directory instead, unless the configuration
 * lets them out (`telemetry.private`). A repository counts as private until the knot lists it as public.
 */
export class Visibility extends Context.Service<
  Visibility,
  {
    /** The knot listed the repository as public, which can't be undone. */
    readonly publish: (repo: string) => void;
    readonly isPublic: (repo: string) => boolean;
    /** Notes which repository a project has. */
    readonly name: (project: string, repo: Repo) => void;
    /** Whether what a project's runs log and measure stays on this host. */
    readonly keeps: (project: string) => boolean;
    /** Whether a line for the journal stays on this host. */
    readonly keepsLine: (line: string) => boolean;
    /** The file here that takes the place of the journal (`controller`) or of the collector for a run. */
    readonly write: (name: string, lines: ReadonlyArray<string>) => void;
    /** What `write` kept, null for a file that never was or is past retention. */
    readonly read: (name: string) => ReadonlyArray<string> | null;
  }
>()("calder/controller/Visibility") {}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const layer = Layer.effect(Visibility)(
  Effect.gen(function* () {
    const config = yield* Config;
    const dir = join(config.stateDir, "private");
    const open = new Set<string>();
    const repos = new Map<string, Repo>();
    const out = config.telemetry.private;

    const keeps = (project: string) => {
      const repo = repos.get(project);

      return !out && repo !== undefined && isTangled(repo) && !open.has(repo);
    };

    const file = (name: string) => join(dir, `${name}.log`);

    const sweep = Effect.sync(() => {
      if (!existsSync(dir)) return;
      const oldest = Date.now() - config.retention.days * 86_400_000;

      for (const name of readdirSync(dir))
        if (statSync(join(dir, name)).mtimeMs < oldest) rmSync(join(dir, name));
    });

    yield* sweep.pipe(Effect.andThen(Effect.sleep("1 day")), Effect.forever, Effect.forkScoped);

    return {
      publish: (repo) => void open.add(repo),
      isPublic: (repo) => open.has(repo),
      name: (project, repo) => void repos.set(project, repo),
      keeps,
      keepsLine: (line) =>
        !out &&
        ((line.match(/\bdid:[a-z]+:[\w.:%-]*\w/g) ?? []).some((did) => !open.has(did)) ||
          [...repos.keys()].some(
            (project) =>
              keeps(project) && new RegExp(`(?<!\\w)${escaped(project)}(?!\\w)`).test(line),
          )),
      write: (name, lines) => {
        try {
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          appendFileSync(file(name), lines.map((line) => `${line}\n`).join(""), { mode: 0o600 });
        } catch (e) {
          // Without the name of the file, which may be a run's.
          console.error("keeping a private log failed:", (e as NodeJS.ErrnoException).code);
        }
      },
      read: (name) => {
        try {
          return readFileSync(file(name), "utf8").split("\n").slice(0, -1);
        } catch {
          return null;
        }
      },
    };
  }),
);

/**
 * Whether what an effect logs goes to the journal whatever it says. Its author leaves out of it what stays on this
 * host, by `keepsLine` of each part.
 */
export const journaled = Context.Reference<boolean>("calder/controller/Visibility/journaled", {
  defaultValue: () => false,
});

/** The controller's log: the journal, except for the lines that stay on this host. */
export const logger = Logger.layer([
  Effect.map(Visibility, (visibility) =>
    Logger.make<unknown, void>((entry) => {
      const line = Logger.formatSimple.log(entry);

      if (!entry.fiber.getRef(journaled) && visibility.keepsLine(line))
        visibility.write(`controller-${entry.date.toISOString().slice(0, 10)}`, [line]);
      else Logger.defaultLogger.log(entry);
    }),
  ),
  Logger.tracerLogger,
]);
