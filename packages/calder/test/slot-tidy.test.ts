import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { cmd, Event, Flake, Task } from "@calder-ci/core";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, vi } from "vite-plus/test";
import type { Job as JobSpec, JobEvent } from "#/Protocol.ts";
import { Job } from "#/worker/Client.ts";
import * as Steps from "#/worker/Steps.ts";

const flake = Flake.make({ devShells: ["ci"] });

const processes = BunChildProcessSpawner.layer.pipe(
  Layer.provide([BunFileSystem.layer, BunPath.layer]),
);

/**
 * A mirror with one commit of a repository whose `.ci/setup` installs `deps`, which `.ci/preserve` keeps,
 * or, `unreadable`, where `.ci/preserve` is a directory, which its next commit, `repaired`, makes a file.
 */
const repository = (unreadable = false) => {
  const work = mkdtempSync(join(tmpdir(), "calder-tidy-work-"));

  const git = (...args: string[]) =>
    execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      encoding: "utf8",
    }).trim();

  git("init", "-q");
  mkdirSync(join(work, ".ci"));
  writeFileSync(
    join(work, ".ci/setup"),
    "#!/usr/bin/env bash\nmkdir -p deps && touch deps/installed\n",
    {
      mode: 0o755,
    },
  );

  if (unreadable) {
    mkdirSync(join(work, ".ci/preserve"));
    writeFileSync(join(work, ".ci/preserve/deps"), "");
  } else writeFileSync(join(work, ".ci/preserve"), "deps\n");
  writeFileSync(join(work, "tracked"), "");
  git("add", ".");
  git("commit", "-q", "-m", "x");
  const revision = git("rev-parse", "HEAD");

  if (unreadable) {
    git("rm", "-q", "-r", ".ci/preserve");
    writeFileSync(join(work, ".ci/preserve"), "deps\n");
    git("add", ".");
    git("commit", "-q", "-m", "repaired");
  }

  const mirror = `${work}.git`;
  execFileSync("git", ["clone", "-q", "--bare", work, mirror]);

  return { mirror, revision, repaired: git("rev-parse", "HEAD") };
};

/**
 * Runs `script` as a task of a repository's job in `slot`, as the worker does, and returns its result and
 * log. With `failingLog`, sending the tidy's log line fails, as when the controller's connection is gone.
 */
const job = (
  repo: { mirror: string; revision: string },
  slot: string,
  script: string,
  failingLog = false,
  remote = false,
  /** The derivation of the dev shell it enters, of the plan's. */
  shell?: string,
  /** What it interpolates, such as an earlier step's output. */
  values: Readonly<Record<string, unknown>> = {},
) =>
  Effect.gen(function* () {
    const logs: Array<string> = [];
    const events: Array<JobEvent> = [];

    const self = {
      emit: (event: JobEvent) => Effect.sync(() => void events.push(event)),
      log: (_stream: string, line: string) =>
        failingLog && line.startsWith("could not tidy")
          ? Effect.die(new Error("the log is gone"))
          : Effect.sync(() => void logs.push(line)),
      redact: (text: string) => text,
      remote: remote ? { url: "http://127.0.0.1:9", workspaces: tmpdir() } : null,
    } as unknown as Job["Service"];

    const spec = {
      run: {
        id: "app-1",
        project: "app",
        revision: repo.revision,
        mirror: repo.mirror,
        event: Event.push("main"),
        trust: "trusted",
        flake: "",
        system: "x86_64-linux",
      },
      ...(shell === undefined ? {} : { shells: { "devShells.x86_64-linux.ci": shell } }),
      workspace: slot,
      deps: "key",
      secrets: {},
      files: null,
      shard: null,
    } as unknown as Extract<JobSpec, { _tag: "Step" }>;

    const result = yield* Steps.task(
      spec,
      Task.make("t", {
        run: cmd`bash -c ${script}`,
        ...(shell === undefined ? {} : { shell: flake.devShells.ci }),
      }),
      values,
    ).pipe(Effect.provideService(Job, self), Effect.provide(processes));

    return { result, logs, events };
  });

// Git and the jobs' processes take seconds on a loaded runner.
describe("a slot between jobs", { timeout: 30_000 }, () => {
  it.live(
    "keeps the checkout and what the revision's .ci/preserve names, and loses outputs and TMPDIR",
    () =>
      Effect.gen(function* () {
        const repo = repository();
        const slot = join(mkdtempSync(join(tmpdir(), "calder-tidy-slot-")), "slot-0");
        const seen = join(mkdtempSync(join(tmpdir(), "calder-tidy-seen-")), "tmpdir");

        // The first job on a fresh slot runs the setup, and leaves an output and a file in its TMPDIR.
        const first = yield* job(
          repo,
          slot,
          `test -f deps/installed && mkdir dist && touch dist/app "$TMPDIR/scratch" && echo "$TMPDIR" > ${seen}`,
        );

        expect(first.result._tag).toBe("Passed");
        expect(existsSync(join(slot, "src/deps/installed"))).toBe(true);
        expect(existsSync(join(slot, "src/dist"))).toBe(false);
        expect(existsSync(readFileSync(seen, "utf8").trim())).toBe(false);

        // It said which Nix its command finds, which the keys of files that call Nix need (Runs.ts `nixVersions`).
        const nix = spawnSync("nix", ["--version"], { encoding: "utf8" });

        expect(first.events).toContainEqual({
          _tag: "Nix",
          version: nix.status === 0 ? nix.stdout.trim() : "none",
        });

        // The second finds the slot set up for its key, skips the setup, and still has what it installed.
        const second = yield* job(repo, slot, "test -f deps/installed");
        expect(second.result._tag).toBe("Passed");
      }),
  );

  it.live.each([
    ["had already", true],
    ["got from the controller", false],
  ] as const)(
    "on an agent keeps an input it %s from Nix's garbage collector until the job ends",
    ([, here]) =>
      Effect.gen(function* () {
        // The runtime of this test lives in the store, so this host has it already, as tower had the bundle that a
        // collection deleted on 26 Dec while a browser test served it.
        const input = realpathSync(process.execPath).split("/").slice(0, 4).join("/");
        const bin = mkdtempSync(join(tmpdir(), "calder-tidy-bin-"));
        const added = join(bin, "added");

        if (here) writeFileSync(added, "");

        const program = (name: string, script: string) =>
          writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${script}\n`, { mode: 0o755 });

        // Roots as Nix does, by a link from the root's place, once the store has the path.
        program(
          "nix-store",
          `[ "$1 $3" = "--add-root --realise" ] && [ -e ${added} ] && ln -s "$4" "$2"`,
        );
        // Adds what the controller sent, here an empty archive.
        program("nix", `[ "$1 $2" = "store add" ] && touch ${added} && echo ${input}`);
        const path = process.env.PATH;
        process.env.PATH = `${bin}:${path}`;
        vi.stubGlobal("fetch", () => Promise.resolve(new Response(new Uint8Array(10_240))));

        // Which writes what it fetched, and which Node lacks.
        if (!("Bun" in globalThis))
          vi.stubGlobal("Bun", {
            write: async (file: string, body: Response) =>
              writeFileSync(file, new Uint8Array(await body.arrayBuffer())),
          });
        onTestFinished(() => {
          process.env.PATH = path;
          vi.unstubAllGlobals();
        });

        const slots = mkdtempSync(join(tmpdir(), "calder-tidy-slot-"));
        const shells = join(slots, ".shells");
        // One left by a job of the slot that was killed goes as the next one starts.
        mkdirSync(join(shells, "slot-0-killed"), { recursive: true });

        const { result, logs } = yield* job(
          repository(),
          join(slots, "slot-0"),
          `[ $(find ${shells} -lname ${input} | wc -l) = 1 ] && ! [ -e ${shells}/slot-0-killed ]`,
          false,
          true,
          undefined,
          { "build.app": input, other: "text" },
        );

        expect(result._tag, logs.join("\n")).toBe("Passed");
        expect(readdirSync(shells)).toEqual([]);
      }),
  );

  it.live("on an agent runs with an input it has though Nix can't keep it, and says so", () =>
    Effect.gen(function* () {
      const input = realpathSync(process.execPath).split("/").slice(0, 4).join("/");
      const bin = mkdtempSync(join(tmpdir(), "calder-tidy-bin-"));
      writeFileSync(
        join(bin, "nix-store"),
        `#!/usr/bin/env bash\n[ "$1" = --check-validity ] || { echo "error: No space left on device" >&2; exit 1; }\n`,
        { mode: 0o755 },
      );
      const path = process.env.PATH;
      process.env.PATH = `${bin}:${path}`;
      onTestFinished(() => void (process.env.PATH = path));
      const slot = join(mkdtempSync(join(tmpdir(), "calder-tidy-slot-")), "slot-0");

      const { result, logs } = yield* job(repository(), slot, "true", false, true, undefined, {
        "build.app": input,
      });

      expect(result._tag).toBe("Passed");
      expect(logs).toContain(
        `could not keep ${input} from the garbage collector while the step runs: error: No space left on device`,
      );
    }),
  );

  it.live("on an agent is set up again once the dev shell the agent enters changed", () =>
    Effect.gen(function* () {
      // Enters no shell: runs what follows `--command`.
      const bin = mkdtempSync(join(tmpdir(), "calder-tidy-bin-"));
      const enter = `#!/usr/bin/env bash\n[ "$1" = develop ] || exit 1; while [ "$1" != --command ]; do shift; done; shift; exec "$@"\n`;
      writeFileSync(join(bin, "nix"), enter, { mode: 0o755 });
      const path = process.env.PATH;
      process.env.PATH = `${bin}:${path}`;
      onTestFinished(() => void (process.env.PATH = path));

      const repo = repository();
      const slot = join(mkdtempSync(join(tmpdir(), "calder-tidy-slot-")), "slot-0");

      // The job's key stays: it names the shell of the controller's system.
      const setUp = (shell: string) =>
        Effect.map(job(repo, slot, "test -f deps/installed", false, true, shell), (done) => {
          expect(done.result._tag).toBe("Passed");

          return done.logs.some((line) => line.startsWith("set up in"));
        });

      expect(yield* setUp("/nix/store/a-shell.drv")).toBe(true);
      expect(yield* setUp("/nix/store/a-shell.drv")).toBe(false);
      expect(yield* setUp("/nix/store/b-shell.drv")).toBe(true);
    }),
  );

  it.live("fetches the next job's revision in a slot where a killed git left its locks", () =>
    Effect.gen(function* () {
      const repo = repository(true);
      const slot = join(mkdtempSync(join(tmpdir(), "calder-tidy-slot-")), "slot-0");
      // An agent's worker, which fetches each revision shallowly into the slot.
      expect((yield* job(repo, slot, "true", false, true)).result._tag).toBe("Passed");

      // What a fetch and a checkout the OOM killer stopped leave behind.
      for (const lock of ["shallow.lock", "index.lock"])
        writeFileSync(join(slot, "src/.git", lock), "");
      const next = yield* job({ ...repo, revision: repo.repaired }, slot, "true", false, true);

      expect(next.result._tag).toBe("Passed");
      expect(next.logs.find((line) => line.startsWith("removed"))).toContain("shallow.lock");
    }),
  );

  it.live("cleans no repository a link the job left as its checkout points at", () =>
    Effect.gen(function* () {
      const repo = repository();
      const slot = join(mkdtempSync(join(tmpdir(), "calder-tidy-slot-")), "slot-0");
      // Another repository with what `git clean` would remove, such as another slot's outputs.
      const outside = mkdtempSync(join(tmpdir(), "calder-tidy-outside-"));
      execFileSync("git", ["init", "-q", outside]);
      writeFileSync(join(outside, "precious"), "");

      const left = yield* job(repo, slot, `cd .. && rm -rf src && ln -s ${outside} src`);
      expect(left.result._tag).toBe("Passed");
      expect(existsSync(join(outside, "precious"))).toBe(true);

      // The next job on the slot checks out into a directory of its own.
      expect((yield* job(repo, slot, "test -f deps/installed")).result._tag).toBe("Passed");
      expect(lstatSync(join(slot, "src")).isDirectory()).toBe(true);
      expect(readdirSync(outside).toSorted()).toEqual([".git", "precious"]);
    }),
  );

  it.live("still removes TMPDIR when git can't clean the checkout, and says so", () =>
    Effect.gen(function* () {
      const slot = join(mkdtempSync(join(tmpdir(), "calder-tidy-slot-")), "slot-0");
      const seen = join(mkdtempSync(join(tmpdir(), "calder-tidy-seen-")), "tmpdir");
      const ran = yield* job(repository(), slot, `rm -rf .git && echo "$TMPDIR" > ${seen}`);

      expect(ran.result._tag).toBe("Passed");
      expect(existsSync(readFileSync(seen, "utf8").trim())).toBe(false);
      expect(ran.logs.some((line) => line.startsWith("could not tidy the slot"))).toBe(true);
    }),
  );

  it.live("still removes TMPDIR and keeps the job's result when the log fails as well", () =>
    Effect.gen(function* () {
      const slot = join(mkdtempSync(join(tmpdir(), "calder-tidy-slot-")), "slot-0");
      const seen = join(mkdtempSync(join(tmpdir(), "calder-tidy-seen-")), "tmpdir");
      const script = `rm -rf .git && echo "$TMPDIR" > ${seen}`;
      const ran = yield* job(repository(), slot, script, true);

      expect(ran.result._tag).toBe("Passed");
      expect(existsSync(readFileSync(seen, "utf8").trim())).toBe(false);
    }),
  );

  it.live(
    "leaves the checkout as it is when .ci/preserve can't be read, and still removes TMPDIR",
    () =>
      Effect.gen(function* () {
        const slot = join(mkdtempSync(join(tmpdir(), "calder-tidy-slot-")), "slot-0");
        const seen = join(mkdtempSync(join(tmpdir(), "calder-tidy-seen-")), "tmpdir");
        const ran = yield* job(repository(true), slot, `mkdir dist && echo "$TMPDIR" > ${seen}`);

        expect(ran.result._tag).toBe("Passed");
        expect(existsSync(readFileSync(seen, "utf8").trim())).toBe(false);
        expect(existsSync(join(slot, "src/dist"))).toBe(true);
        expect(ran.logs.some((line) => line.startsWith("could not tidy the slot"))).toBe(true);
      }),
  );

  it.live(
    "checks out a revision that repairs .ci/preserve in a slot whose checkout has it unreadable",
    () =>
      Effect.gen(function* () {
        const repo = repository(true);
        const slot = join(mkdtempSync(join(tmpdir(), "calder-tidy-slot-")), "slot-0");

        expect((yield* job(repo, slot, "true")).result._tag).toBe("Passed");

        const repairing = yield* job(
          { ...repo, revision: repo.repaired },
          slot,
          "test -f .ci/preserve",
        );

        expect(repairing.result._tag).toBe("Passed");
        expect(repairing.logs.some((line) => line.startsWith("kept what earlier jobs left"))).toBe(
          true,
        );
      }),
  );

  it.live("keeps the job's result when its TMPDIR can't be removed, and says so", () =>
    Effect.gen(function* () {
      const slot = join(mkdtempSync(join(tmpdir(), "calder-tidy-slot-")), "slot-0");
      const seen = join(mkdtempSync(join(tmpdir(), "calder-tidy-seen-")), "tmpdir");

      const ran = yield* job(
        repository(),
        slot,
        `mkdir -p "$TMPDIR/locked/x" && chmod 500 "$TMPDIR/locked" && echo "$TMPDIR" > ${seen}`,
      );

      chmodSync(join(readFileSync(seen, "utf8").trim(), "locked"), 0o700);
      expect(ran.result._tag).toBe("Passed");
      expect(ran.logs.some((line) => line.startsWith("could not tidy the slot"))).toBe(true);
    }),
  );
});
