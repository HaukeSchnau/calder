import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { existsSync, mkdtempSync, readdirSync, readlinkSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job as JobSpec, JobResult } from "#/Protocol.ts";
import { Job } from "#/worker/Client.ts";
import * as Steps from "#/worker/Steps.ts";
import { askedAttrs, reportTag } from "./expression.ts";

const attrs = Array.from({ length: 5 }, (_, i) => `checks.x86_64-linux.host-${i}`);
const drvOf = (attr: string) => `/nix/store/${"0".repeat(32)}-${attr.split(".").at(-1)}.drv`;
const id = "3fb1f0e4dd021a23";
const commandNotFound = 127;
const linuxPidMaxLimit = 2 ** 22;

const job = (dir: string) =>
  ({
    _tag: "Step",
    run: {
      id: "fleet-1",
      project: "fleet",
      trust: "pr",
      flake: `git+file://${dir}?rev=1`,
      mirror: dir,
      mirrors: {},
      system: "x86_64-linux",
    },
    step: "host-0",
  }) as unknown as Extract<JobSpec, { _tag: "Step" }>;

const what = {
  builds: attrs.map((attr) => ({ name: attr.split(".").at(-1)!, attr })),
  planned: [],
};

const rooted = (dir: string) =>
  existsSync(dir) ? readdirSync(dir).map((name) => readlinkSync(join(dir, name))) : [];

const nix = (roots: string, push: number, collected: ReadonlyArray<string> = []) => {
  const ran: Array<string> = [];
  const asked: Array<ReadonlyArray<string>> = [];
  const atPush: Array<ReadonlyArray<string>> = [];
  const gone = new Set(collected);
  const line = (text: string) => new TextEncoder().encode(`${text}\n`);

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      const argv = ChildProcess.isStandardCommand(command)
        ? [command.command, ...command.args]
        : [];

      ran.push(argv.slice(0, 2).join(" "));
      let stderr: Array<Uint8Array> = [];
      let stdout = "";
      let exit = argv[0] === "strace" ? commandNotFound : 0;

      if (argv[0] === "nix" && argv[1] === "eval") {
        const tag = reportTag(argv.at(-1)!);

        if (asked.length > 0) for (const attr of askedAttrs(argv.at(-1)!)) gone.delete(drvOf(attr));
        asked.push(askedAttrs(argv.at(-1)!));

        stderr = [
          line(`trace: calder-flake-${tag}`),
          ...askedAttrs(argv.at(-1)!).map((attr, i) =>
            line(
              `trace: calder-derivation-${tag} ${JSON.stringify([i, { drv: drvOf(attr), out: drvOf(attr).replace(/\.drv$/, ""), system: "x86_64-linux" }])}`,
            ),
          ),
        ];
      }

      const drvs = argv.filter((a) => a.endsWith(".drv"));

      if (argv.includes("build") && drvs.some((drv) => gone.has(drv))) exit = 1;
      else if (argv.includes("build")) {
        const link = argv[argv.indexOf("--out-link") + 1]!;

        drvs.forEach((drv, i) => symlinkSync(drv, i === 0 ? link : `${link}-${i}`));
      }

      if (argv.includes("--print-invalid")) stdout = drvs.filter((drv) => gone.has(drv)).join("\n");

      if (argv.includes("copy")) {
        atPush.push(rooted(roots));
        exit = push;
      }

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(linuxPidMaxLimit + ran.length),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exit)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(stdout)),
        stderr: Stream.fromIterable(stderr),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );

  return { ran, asked, atPush, spawner };
};

const self = (remote: Job["Service"]["remote"]) =>
  ({
    id,
    token: "token",
    remote,
    emit: () => Effect.void,
    log: () => Effect.void,
    redact: (t: string) => t,
  }) as unknown as Job["Service"];

describe("an agent's evaluation", () => {
  it.live(
    "roots every derivation it reports until its push to the controller's store has ended",
    () =>
      Effect.gen(function* () {
        const workspaces = mkdtempSync(join(tmpdir(), "calder-derivation-roots-"));
        const roots = join(workspaces, ".derivations", id);
        const { ran, atPush, spawner } = nix(roots, 0);
        const remote = { url: "http://controller", workspaces, store: "ssh-ng://controller" };

        const evaluate = Steps.evaluate(job(workspaces), what).pipe(
          Effect.provideService(Job, self(remote)),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        const first: JobResult = yield* evaluate;
        expect(first._tag).toBe("Evaluated");
        expect(ran.filter((c) => c === "nix eval")).toHaveLength(1);
        expect(atPush[0]?.toSorted()).toEqual(attrs.map(drvOf).toSorted());
        expect(existsSync(roots)).toBe(false);

        yield* evaluate;
        expect(ran.filter((c) => c === "nix eval")).toHaveLength(1);
        expect(atPush[1]?.toSorted()).toEqual(attrs.map(drvOf).toSorted());
        expect(existsSync(roots)).toBe(false);
      }),
  );

  it.live("drops the roots when the push fails for good", () =>
    Effect.gen(function* () {
      const workspaces = mkdtempSync(join(tmpdir(), "calder-derivation-roots-"));
      const roots = join(workspaces, ".derivations", id);
      const { atPush, spawner } = nix(roots, 1);
      const remote = { url: "http://controller", workspaces, store: "ssh-ng://controller" };

      const result: JobResult = yield* Steps.evaluate(job(workspaces), what).pipe(
        Effect.provideService(Job, self(remote)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

      expect(result._tag).toBe("Died");
      expect(atPush[0]?.toSorted()).toEqual(attrs.map(drvOf).toSorted());
      expect(existsSync(roots)).toBe(false);
    }),
  );

  it.live("evaluates again what a collection took before its root, and pushes it rooted", () =>
    Effect.gen(function* () {
      const workspaces = mkdtempSync(join(tmpdir(), "calder-derivation-roots-"));
      const roots = join(workspaces, ".derivations", id);
      const lost = attrs.slice(3);
      const { asked, atPush, spawner } = nix(roots, 0, lost.map(drvOf));
      const remote = { url: "http://controller", workspaces, store: "ssh-ng://controller" };

      const result: JobResult = yield* Steps.evaluate(job(workspaces), what).pipe(
        Effect.provideService(Job, self(remote)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

      expect(result._tag).toBe("Evaluated");
      expect(asked).toEqual([attrs, lost]);
      expect(atPush[0]?.toSorted()).toEqual(attrs.map(drvOf).toSorted());
      expect(existsSync(roots)).toBe(false);
    }),
  );
});
