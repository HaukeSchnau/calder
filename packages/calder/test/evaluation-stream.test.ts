import { describe, expect, it } from "@effect/vitest";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EvaluatedBuilds, Job as JobSpec, JobResult } from "#/Protocol.ts";
import * as Roots from "#/Roots.ts";
import { Job } from "#/worker/Client.ts";
import * as Steps from "#/worker/Steps.ts";
import { askedAttrs, reportTag } from "./expression.ts";

const attrs = ["a", "b", "c"].map((name) => `checks.x86_64-linux.${name}`);
const drvOf = (attr: string) => `/nix/store/${"0".repeat(32)}-${attr.split(".").at(-1)}.drv`;
const commandNotFound = 127;

const what = {
  builds: attrs.map((attr) => ({ name: attr.split(".").at(-1)!, attr })),
  planned: [],
};

/**
 * An agent's Nix whose `nix eval` reports each attribute `apart` after the one before, noting in `seen`
 * when it reports each and when it ends, and each push with what it sent. `fails` pushes fail first.
 */
const nix = (
  apart: Duration.Input,
  fails = 0,
  closure: (drv: string) => ReadonlyArray<string> = (drv) => [drv],
) => {
  const seen: Array<string> = [];
  const copied: Array<ReadonlyArray<string>> = [];
  const registry = mkdtempSync(join(tmpdir(), "calder-evaluation-stream-registry-"));
  const line = (text: string) => new TextEncoder().encode(`${text}\n`);
  let pid = 1;

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      const argv = ChildProcess.isStandardCommand(command)
        ? [command.command, ...command.args]
        : [];

      const drvs = argv.filter((a) => a.endsWith(".drv"));
      let stderr: Stream.Stream<Uint8Array> = Stream.empty;
      // No strace: the evaluation records nothing.
      let exit = argv[0] === "strace" ? commandNotFound : 0;

      if (argv.includes("eval")) {
        const tag = reportTag(argv.at(-1)!);

        stderr = Stream.concat(
          Stream.make(line(`trace: calder-flake-${tag}`)),
          Stream.fromIterable(askedAttrs(argv.at(-1)!).entries()).pipe(
            Stream.mapEffect(([i, attr]) =>
              Effect.sleep(apart).pipe(
                Effect.andThen(Effect.sync(() => seen.push(`nix reported ${attr}`))),
                Effect.as(
                  line(
                    `trace: calder-derivation-${tag} ${JSON.stringify([i, { drv: drvOf(attr), out: drvOf(attr).replace(/\.drv$/, ""), system: "x86_64-linux" }])}`,
                  ),
                ),
              ),
            ),
          ),
        ).pipe(Stream.ensuring(Effect.sync(() => seen.push("nix eval ended"))));
      }

      // A root for each derivation, as `nix build --out-link` of a bare derivation makes and registers.
      if (argv.includes("build")) {
        const link = argv[argv.indexOf("--out-link") + 1]!;

        drvs.forEach((drv, i) => {
          const final = i === 0 ? link : `${link}-${i}`;
          symlinkSync(drv, final);
          symlinkSync(final, join(registry, Roots.registration(final)));
        });
      }

      const requisites = argv.includes("--requisites") ? closure(drvs[0]!).join("\n") : "";

      if (argv.includes("copy")) {
        copied.push(drvs);
        seen.push(`pushed ${drvs.join(" ")}`);

        if (fails > 0) {
          fails--;
          exit = 1;
        }
      }

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(++pid),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exit)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(requisites)),
        stderr,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );

  return { seen, copied, spawner, registry };
};

/** An agent's evaluation of `what`, whose controller answers `evaluated` with `answer`. */
const onAgent = (
  fake: ReturnType<typeof nix>,
  answer: (builds: EvaluatedBuilds) => Effect.Effect<void>,
) => {
  const workspaces = mkdtempSync(join(tmpdir(), "calder-evaluation-stream-"));
  const logged: Array<string> = [];

  const job = {
    _tag: "Step",
    run: {
      id: "fleet-1",
      project: "fleet",
      trust: "pr",
      flake: `git+file://${workspaces}?rev=1`,
      mirror: workspaces,
      mirrors: {},
      system: "x86_64-linux",
    },
    step: "a",
  } as unknown as Extract<JobSpec, { _tag: "Step" }>;

  const self = {
    id: "job-1",
    token: "token",
    remote: { url: "http://controller", workspaces, store: "ssh-ng://controller" },
    client: {
      evaluated: ({ derivations, uses }: EvaluatedBuilds) => answer({ derivations, uses }),
    },
    emit: () => Effect.void,
    log: (_stream: string, text: string) => Effect.sync(() => void logged.push(text)),
    redact: (t: string) => t,
  } as unknown as Job["Service"];

  const evaluate = Steps.evaluate(job, what).pipe(
    Effect.provideService(Job, self),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner),
    Effect.provideService(Roots.Registered, fake.registry),
  );

  return { evaluate, logged };
};

/** Every derivation the pushes sent, as often as they sent it. */
const sent = (copied: ReadonlyArray<ReadonlyArray<string>>) => copied.flat().toSorted();

describe("an agent's evaluation of a run's builds", () => {
  it.live(
    "reports each build's derivation as Nix gets it, pushed first, and pushes none twice",
    () =>
      Effect.gen(function* () {
        const fake = nix("1 second");
        const reported: Array<EvaluatedBuilds> = [];

        const { evaluate } = onAgent(fake, (builds) =>
          Effect.sync(() => {
            reported.push(builds);
            fake.seen.push(`reported ${Object.keys(builds.derivations).join(" ")}`);
          }),
        );

        const result: JobResult = yield* evaluate;

        expect(result._tag).toBe("Evaluated");
        const at = (text: string) => fake.seen.indexOf(text);
        // a goes to the controller before Nix got c.
        expect(at("reported a")).toBeGreaterThan(-1);
        expect(at("reported a")).toBeLessThan(at(`nix reported ${attrs[2]}`));
        expect(at(`pushed ${drvOf(attrs[0]!)}`)).toBeLessThan(at("reported a"));
        expect(reported.flatMap((r) => Object.keys(r.derivations)).toSorted()).toEqual([
          "a",
          "b",
          "c",
        ]);
        expect(sent(fake.copied)).toEqual(attrs.map(drvOf).toSorted());
      }),
    15_000,
  );

  it.live(
    "pushes the rest at the end for a controller older than the call, and its result names every build",
    () =>
      Effect.gen(function* () {
        const fake = nix("100 millis");

        const { evaluate, logged } = onAgent(fake, () =>
          Effect.die("Unknown request tag: evaluated"),
        );

        const result: JobResult = yield* evaluate;

        expect(result).toMatchObject({
          _tag: "Evaluated",
          derivations: Object.fromEntries(what.builds.map((b) => [b.name, { drv: drvOf(b.attr) }])),
        });
        expect(logged.some((l) => l.includes("Unknown request tag: evaluated"))).toBe(true);
        // What it pushed before the controller refused the report goes again, so the controller roots it.
        expect(fake.copied.at(-1)?.toSorted()).toEqual(attrs.map(drvOf).toSorted());
      }),
  );

  it.live("pushes again at the end what a failed push as it went didn't get there", () =>
    Effect.gen(function* () {
      const fake = nix("100 millis", 1);
      const reported: Array<string> = [];

      const { evaluate } = onAgent(fake, (builds) =>
        Effect.sync(() => void reported.push(...Object.keys(builds.derivations))),
      );

      const result: JobResult = yield* evaluate;

      expect(result._tag).toBe("Evaluated");
      // Nothing it couldn't push reached the controller, and the end pushed all of it.
      expect(reported).toEqual([]);
      expect(fake.copied.at(-1)?.toSorted()).toEqual(attrs.map(drvOf).toSorted());
    }),
  );

  it.live("names the derivation of each build a reported build uses, as it knows it", () =>
    Effect.gen(function* () {
      // c's closure holds a's derivation: c uses a.
      const fake = nix("100 millis", 0, (drv) =>
        drv === drvOf(attrs[2]!) ? [drv, drvOf(attrs[0]!)] : [drv],
      );

      const reported: Array<EvaluatedBuilds> = [];
      const { evaluate } = onAgent(fake, (builds) => Effect.sync(() => void reported.push(builds)));

      yield* evaluate;

      const withC = reported.find((r) => "c" in r.derivations)!;
      expect(withC.uses).toEqual({ c: ["a"] });
      // So the controller can tell whether the a it keeps is the one c uses.
      expect(withC.derivations.a?.drv).toBe(drvOf(attrs[0]!));
    }),
  );
});
