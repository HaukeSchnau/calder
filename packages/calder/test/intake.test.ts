import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";
import { Closes } from "#/controller/Closes.ts";
import { Hosting, type PullHead, Pulls } from "#/controller/Forge.ts";
import * as Intake from "#/controller/Intake.ts";
import { Mirror } from "#/controller/Mirror.ts";
import { type Project, Projects } from "#/controller/Projects.ts";
import { Runs } from "#/controller/Workflow.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const project: Project = {
  name: "app",
  repo: "did:plc:app",
  defaultBranch: "main",
  targets: null,
  secrets: {},
};

const pull = (number: number, offered: boolean): PullHead => ({
  number,
  base: "main",
  head: "feature",
  sha: `sha-${number}`,
  fork: true,
  offered,
});

/** A forge with `open` pull requests, and the revisions Calder started a run of. */
const world = (open: ReadonlyArray<PullHead>) => {
  const started: Array<string> = [];

  const layer = Intake.layer.pipe(
    Layer.provide([
      Layer.succeed(Hosting)({
        nameNow: () => Effect.succeed(project.repo),
        head: () => Effect.succeed("main-sha"),
      } as unknown as Hosting["Service"]),
      Layer.succeed(Pulls)({ open: () => Effect.succeed(open) } as unknown as Pulls["Service"]),
      Layer.succeed(Projects)({} as unknown as Projects["Service"]),
      Layer.succeed(Mirror)({
        fetch: () => Effect.void,
        hasPipeline: () => Effect.succeed(true),
      } as unknown as Mirror["Service"]),
      Layer.succeed(Runs)({
        ensure: (input: { readonly sha: string }) =>
          Effect.sync(() => void started.push(input.sha)),
      } as unknown as Runs["Service"]),
      Layer.succeed(Closes)({ close: () => Effect.void, catchUp: () => Effect.void }),
    ]),
  );

  return { started, layer };
};

describe("a pull request its forge doesn't offer Calder", () => {
  it.effect("gets no run, neither when the forge tells of it nor from the catch-up", () => {
    const { started, layer } = world([pull(1, true), pull(2, false)]);

    return Effect.gen(function* () {
      const intake = yield* Intake.Intake;
      expect(yield* intake.tell(project, { _tag: "Proposed", pull: pull(3, true) })).toBe(true);
      expect(yield* intake.tell(project, { _tag: "Proposed", pull: pull(4, false) })).toBe(false);
      // The run of a fact starts in the background.
      yield* Effect.yieldNow.pipe(Effect.repeat({ until: () => started.length > 0 }));
      yield* intake.sweep(project);
      expect(started).toEqual(["sha-3", "main-sha", "sha-1"]);
    }).pipe(Effect.provide(layer));
  });
});
