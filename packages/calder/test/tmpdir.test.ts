import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { freshTmp, shellRoots, tidy } from "#/worker/Steps.ts";

describe("freshTmp", () => {
  const root = mkdtempSync(join(tmpdir(), "calder-tmp-"));
  const slot = "/var/lib/calder/workspaces/trusted/a-project-with-a-long-name/slot-12";

  it("gives a slot a real directory at a short path, so sockets fit and paths resolve to themselves", () => {
    const tmp = freshTmp(slot, root);
    expect(tmp.length).toBeLessThan(realpathSync(root).length + 20);
    expect(lstatSync(tmp).isDirectory()).toBe(true);
    expect(realpathSync(tmp)).toBe(tmp);
    expect(lstatSync(tmp).mode & 0o777).toBe(0o700);
  });

  it("empties it for each task and keeps slots apart", () => {
    writeFileSync(join(freshTmp(slot, root), "left-over"), "");
    expect(readdirSync(freshTmp(slot, root))).toEqual([]);
    expect(freshTmp(`${slot}0`, root)).not.toBe(freshTmp(slot, root));
  });
});

describe("a job's shell roots", () => {
  it.effect(
    "are a directory of its own beside the slot, gone when the job ends, which also clears what a dead job of the slot left",
    () =>
      Effect.gen(function* () {
        const project = mkdtempSync(join(tmpdir(), "calder-shells-"));
        const shells = join(project, ".shells");
        mkdirSync(join(shells, "slot-1-dead"), { recursive: true });
        mkdirSync(join(shells, "slot-10-busy"), { recursive: true });

        const dir = yield* Effect.scoped(
          Effect.gen(function* () {
            const dir = yield* shellRoots(join(project, "slot-1"));
            expect(dirname(dir)).toBe(shells);
            expect(readdirSync(shells).toSorted()).toEqual([basename(dir), "slot-10-busy"]);

            return dir;
          }),
        );

        expect(existsSync(dir)).toBe(false);
        expect(readdirSync(shells)).toEqual(["slot-10-busy"]);
      }),
  );
});

describe("tidying a slot when its job ends", () => {
  it.effect(
    "removes what the next checkout would and the slot's TMPDIR, and keeps what the setup made",
    () =>
      Effect.gen(function* () {
        const src = mkdtempSync(join(tmpdir(), "calder-tidy-"));
        const git = (...args: string[]) => execFileSync("git", ["-C", src, ...args]);
        git("init", "-q");
        writeFileSync(join(src, ".gitignore"), "node_modules/\ndist/\n");
        writeFileSync(join(src, "tracked"), "");
        git("add", ".");
        git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x");

        for (const dir of ["node_modules", "dist"]) mkdirSync(join(src, dir));
        writeFileSync(join(src, "node_modules", "kept.js"), "");
        writeFileSync(join(src, "dist", "app.js"), "");
        writeFileSync(join(src, "untracked"), "");
        const tmp = mkdtempSync(join(tmpdir(), "calder-tidy-tmp-"));

        yield* tidy(src, ["node_modules"], tmp);

        expect(readdirSync(src).toSorted()).toEqual([
          ".git",
          ".gitignore",
          "node_modules",
          "tracked",
        ]);
        expect(existsSync(join(src, "node_modules", "kept.js"))).toBe(true);
        expect(existsSync(tmp)).toBe(false);
      }).pipe(
        Effect.provide(
          BunChildProcessSpawner.layer.pipe(Layer.provide([BunFileSystem.layer, BunPath.layer])),
        ),
      ),
  );
});
