import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { cmd, Event, Task } from "@calder-ci/core";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job as JobSpec } from "#/Protocol.ts";
import { Job } from "#/worker/Client.ts";
import * as Steps from "#/worker/Steps.ts";

const processes = BunChildProcessSpawner.layer.pipe(
  Layer.provide([BunFileSystem.layer, BunPath.layer]),
);

/** A mirror with one commit of a repository whose `.ci/setup` installs `deps`, which `.ci/preserve` keeps. */
const repository = () => {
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
  writeFileSync(join(work, ".ci/preserve"), "deps\n");
  writeFileSync(join(work, "tracked"), "");
  git("add", ".");
  git("commit", "-q", "-m", "x");
  const mirror = `${work}.git`;
  execFileSync("git", ["clone", "-q", "--bare", work, mirror]);

  return { mirror, revision: git("rev-parse", "HEAD") };
};

/** Runs `script` as a task of a repository's job in `slot`, as the worker does, and returns its result and log. */
const job = (repo: { mirror: string; revision: string }, slot: string, script: string) =>
  Effect.gen(function* () {
    const logs: Array<string> = [];

    const self = {
      emit: () => Effect.void,
      log: (_stream: string, line: string) => Effect.sync(() => void logs.push(line)),
      redact: (text: string) => text,
      remote: null,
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
      },
      workspace: slot,
      deps: "key",
      secrets: {},
      files: null,
      shard: null,
    } as unknown as Extract<JobSpec, { _tag: "Step" }>;

    const result = yield* Steps.task(
      spec,
      Task.make("t", { run: cmd`bash -c ${script}` }),
      {},
    ).pipe(Effect.provideService(Job, self), Effect.provide(processes));

    return { result, logs };
  });

describe("a slot between jobs", () => {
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

        // The second finds the slot set up for its key, skips the setup, and still has what it installed.
        const second = yield* job(repo, slot, "test -f deps/installed");
        expect(second.result._tag).toBe("Passed");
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
