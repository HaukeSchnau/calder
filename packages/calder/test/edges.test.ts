import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { amongClosures, buildEdges, directUses } from "#/worker/Resolve.ts";

interface Build {
  readonly name: string;
  readonly drv: string;
}

/** A store that holds `references`, whose Nix fails a query of any path it lacks, and the paths it was asked for. */
const store = (references: Record<string, ReadonlyArray<string>>) => {
  const asked: Array<ReadonlyArray<string>> = [];

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      const argv = ChildProcess.isStandardCommand(command) ? command.args : [];
      const paths = argv.slice(argv.indexOf("--") + 1);
      asked.push(paths);
      const known = paths.every((path) => path in references);
      const reached = new Set(paths);

      for (const path of reached) for (const next of references[path] ?? []) reached.add(next);
      const infos = [...reached].map((path) => [path, { references: references[path] }]);

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(asked.length),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(known ? 0 : 1)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.make(
          new TextEncoder().encode(known ? JSON.stringify(Object.fromEntries(infos)) : ""),
        ),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );

  return { asked, spawner };
};

describe("build edges", () => {
  it("links each build to the planned builds it uses directly", () => {
    const builds = [
      { name: "deps", drv: "/nix/store/d.drv" },
      { name: "release", drv: "/nix/store/r.drv" },
      { name: "gate", drv: "/nix/store/g.drv" },
      { name: "projectRelease", drv: "/nix/store/r.drv" },
    ];

    const closures = new Map([
      ["deps", new Set(["/nix/store/d.drv"])],
      ["release", new Set(["/nix/store/r.drv", "/nix/store/d.drv"])],
      ["projectRelease", new Set(["/nix/store/r.drv", "/nix/store/d.drv"])],
      ["gate", new Set(["/nix/store/g.drv", "/nix/store/r.drv", "/nix/store/d.drv"])],
    ]);

    expect(Object.fromEntries(directUses(builds, closures))).toEqual({
      release: ["deps"],
      projectRelease: ["deps"],
      gate: ["release", "projectRelease"],
    });
  });

  it("finds which derivations a closure holds through paths nobody asked about", () => {
    const graph = new Map([
      ["gate", ["shared", "release"]],
      ["release", ["script", "gate-source"]],
      ["script", ["deps"]],
      ["shared", ["deps", "script"]],
      ["deps", ["source"]],
      // An output may refer to itself.
      ["source", ["source"]],
    ]);

    expect(amongClosures(["gate", "deps", "release", "unknown"], graph)).toEqual(
      new Map([
        ["gate", new Set(["gate", "deps", "release"])],
        ["deps", new Set(["deps"])],
        ["release", new Set(["deps", "release"])],
        ["unknown", new Set(["unknown"])],
      ]),
    );
  });

  it.effect("come from one query, and a derivation the store lacks loses only its own", () =>
    Effect.gen(function* () {
      const [deps, release, gate, lost] = ["deps", "release", "gate", "lost"].map((name) => ({
        name,
        drv: `/nix/store/${name}.drv`,
      })) as [Build, Build, Build, Build];

      const { asked, spawner } = store({
        [deps.drv]: [],
        [release.drv]: [deps.drv],
        [gate.drv]: [release.drv],
      });

      const edges = (builds: ReadonlyArray<Build>, graph?: Map<string, ReadonlyArray<string>>) =>
        Effect.map(
          buildEdges(builds, graph).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          ),
          (uses) => Object.fromEntries(uses),
        );

      const all = { release: ["deps"], gate: ["release"] };
      expect(yield* edges([deps, release, gate])).toEqual(all);
      expect(asked).toEqual([[deps.drv, release.drv, gate.drv]]);
      expect(yield* edges([deps, lost, release, gate])).toEqual(all);

      // The next call with the same graph asks only for what is new.
      const graph = new Map<string, ReadonlyArray<string>>();
      yield* edges([deps, lost, release], graph);
      asked.length = 0;
      expect(yield* edges([deps, lost, release, gate], graph)).toEqual(all);
      expect(asked).toEqual([[gate.drv]]);
    }),
  );
});
