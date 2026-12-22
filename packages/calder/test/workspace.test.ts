import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Workspace from "#/worker/Workspace.ts";

// A plain directory as the slot and no snapshots: nothing here runs btrfs.
const noProcesses = ChildProcessSpawner.make(() =>
  Effect.die(new Error("no processes in this test")),
);

const open = (root: string, deps: string | null) =>
  Workspace.open(root, deps).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noProcesses),
  );

describe("Workspace", () => {
  it.effect(
    "takes the key off a slot that is set up for another, so a setup that stops halfway leaves it unused",
    () =>
      Effect.gen(function* () {
        const root = join(mkdtempSync(join(tmpdir(), "calder-slot-")), "slot-0");
        mkdirSync(root);
        writeFileSync(join(root, "deps"), "a\n");
        expect((yield* open(root, "a")).fresh).toBe(false);

        expect((yield* open(root, "b")).fresh).toBe(true);
        expect(existsSync(join(root, "deps"))).toBe(false);
        expect((yield* open(root, "a")).fresh).toBe(true);
      }),
  );

  it.effect("marks the slot used by its modification time, which the host's retention reads", () =>
    Effect.gen(function* () {
      const root = join(mkdtempSync(join(tmpdir(), "calder-slot-")), "slot-0");
      mkdirSync(join(root, "src"), { recursive: true });
      mkdirSync(join(root, "cache"));
      const weekAgo = new Date(Date.now() - 8 * 86_400_000);
      utimesSync(root, weekAgo, weekAgo);
      yield* open(root, "a");
      expect(Date.now() - statSync(root).mtimeMs).toBeLessThan(60_000);
    }),
  );
  it.effect(
    "replaces a link a job left as the slot, its checkout or its cache, and leaves what it points at alone",
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "calder-slot-"));
        const outside = join(dir, "outside");
        mkdirSync(outside);
        writeFileSync(join(outside, "keep"), "");
        const root = join(dir, "slot-0");
        mkdirSync(root);
        symlinkSync(outside, join(root, "src"));
        symlinkSync(outside, join(root, "cache"));

        const slot = yield* open(root, "a");
        expect(lstatSync(slot.src).isDirectory()).toBe(true);
        expect(lstatSync(slot.cache).isDirectory()).toBe(true);

        rmSync(root, { recursive: true });
        symlinkSync(outside, root);
        yield* open(root, null);
        expect(lstatSync(root).isDirectory()).toBe(true);
        expect(readdirSync(outside)).toEqual(["keep"]);
      }),
  );
});
