import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { cmd, Event, Task } from "@calder-ci/core";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Job as JobSpec, Unauthorized } from "#/Protocol.ts";
import { Job } from "#/worker/Client.ts";
import * as Pass from "#/worker/Pass.ts";
import * as Steps from "#/worker/Steps.ts";

/** A worker whose controller answers `stoppable` and `pass` as given. */
const worker = (answers: {
  readonly stoppable?: Effect.Effect<void, unknown>;
  readonly pass?: Effect.Effect<boolean, unknown>;
  /** What logging does, such as wait for the controller, as a full buffer's flush does while it is away. */
  readonly log?: Effect.Effect<void>;
}) => {
  const logs: Array<string> = [];

  let announced = 0;

  const self = {
    id: "testflight@1",
    token: "t",
    remote: null,
    client: {
      stoppable: () => Effect.suspend(() => ((announced += 1), answers.stoppable ?? Effect.void)),
      pass: () => answers.pass ?? Effect.succeed(true),
    },
    emit: () => Effect.void,
    log: (_stream: string, text: string) =>
      Effect.sync(() => void logs.push(text)).pipe(Effect.andThen(answers.log ?? Effect.void)),
    redact: (text: string) => text,
  } as unknown as Job["Service"];

  return { self, logs, announced: () => announced };
};

/** Runs `calder-pass` as a step's command does, and returns its exit code. */
const ask = (env: Record<string, string>) =>
  Effect.callback<number | null>((resume) => {
    const child = spawn("bash", [join(Pass.bin, "calder-pass")], {
      env: { PATH: process.env.PATH ?? "", ...env },
      stdio: "ignore",
    });

    child.on("exit", (code) => resume(Effect.succeed(code)));

    return Effect.sync(() => void child.kill());
  });

const processes = BunChildProcessSpawner.layer.pipe(
  Layer.provide([BunFileSystem.layer, BunPath.layer]),
);

/** A bare mirror with one commit, which a task's job checks out. */
const repository = () => {
  const work = mkdtempSync(join(tmpdir(), "calder-pass-work-"));

  const git = (...args: string[]) =>
    execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      encoding: "utf8",
    }).trim();

  git("init", "-q");
  writeFileSync(join(work, "tracked"), "");
  git("add", ".");
  git("commit", "-q", "-m", "x");
  execFileSync("git", ["clone", "-q", "--bare", work, `${work}.git`]);

  return { path: `${work}.git`, revision: git("rev-parse", "HEAD") };
};

describe("a task's point of no return, on its worker", () => {
  it.live("lets the command pass once the controller says yes, and stops it on a no", () =>
    Effect.gen(function* () {
      const yes = worker({ pass: Effect.succeed(true) });
      expect(yield* ask(yield* Pass.serve(yes.self))).toBe(0);
      expect(yes.logs).toEqual(["passing the point of no return"]);

      const no = worker({ pass: Effect.succeed(false) });
      expect(yield* ask(yield* Pass.serve(no.self))).toBe(1);

      // Once the controller said yes, the upload starts whatever its log line waits for.
      const stuck = worker({ pass: Effect.succeed(true), log: Effect.never });
      expect(yield* ask(yield* Pass.serve(stuck.self))).toBe(0);

      // Another process of the host doesn't have the port's token.
      const { CALDER_PASS } = yield* Pass.serve(yes.self);
      expect(yield* ask({ CALDER_PASS: `${CALDER_PASS.split(" ")[0]} guessed` })).toBe(1);
    }).pipe(Effect.scoped),
  );

  // Such as a worker whose agent was away while a supersede withdrew its job, which the controller forgot.
  it.live("waits while the controller is away, and stops once it no longer knows the job", () =>
    Effect.gen(function* () {
      const back = yield* Deferred.make<void>();
      let tries = 0;

      const away = worker({
        pass: Effect.suspend(() => {
          tries += 1;

          return tries === 1
            ? Effect.fail({ _tag: "RpcClientError" })
            : Deferred.await(back).pipe(
                Effect.andThen(Effect.fail(Unauthorized.make({ reason: "unknown job" }))),
              );
        }),
      });

      const asked = yield* Effect.forkChild(ask(yield* Pass.serve(away.self)));
      yield* Effect.sleep("1 second");
      expect(tries).toBe(2);
      expect(asked.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(back, undefined);
      expect(yield* Fiber.join(asked)).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.live("lets the command pass without asking when the controller is older than the call", () =>
    Effect.gen(function* () {
      const older = worker({ stoppable: Effect.die("Unknown request tag: stoppable") });
      expect(yield* Pass.announce(older.self)).toBe(false);
      expect(yield* ask({})).toBe(0);

      // A job the controller doesn't know goes no further.
      const unknown = worker({ stoppable: Effect.fail(Unauthorized.make({ reason: "unknown" })) });
      expect(Exit.isFailure(yield* Effect.exit(Pass.announce(unknown.self)))).toBe(true);
      expect(yield* Pass.announce(worker({}).self)).toBe(true);
    }),
  );

  // As Expo's store builds do: the upload runs only once calder-pass lets it.
  it.live(
    "announces a task with a point of no return and puts calder-pass on its command's PATH",
    () =>
      Effect.gen(function* () {
        const mirror = repository();

        const upload = (answer: boolean) =>
          Effect.gen(function* () {
            const at = worker({ pass: Effect.succeed(answer) });
            const slot = join(mkdtempSync(join(tmpdir(), "calder-pass-slot-")), "slot-0");
            // Outside the slot, whose untracked files go after the job.
            const uploaded = join(mkdtempSync(join(tmpdir(), "calder-pass-store-")), "uploaded");

            const spec = {
              run: {
                id: "app-1",
                project: "app",
                revision: mirror.revision,
                mirror: mirror.path,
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

            const store = Task.make("testflight", {
              run: cmd`bash -c ${`calder-pass && touch ${uploaded}`}`,
              pointOfNoReturn: true,
            });

            const result = yield* Steps.task(spec, store, {}).pipe(
              Effect.provideService(Job, at.self),
              Effect.provide(processes),
            );

            return { result, at, uploaded: existsSync(uploaded) };
          });

        const yes = yield* upload(true);
        expect(yes.result._tag).toBe("Passed");
        expect(yes.uploaded).toBe(true);
        expect(yes.at.announced()).toBe(1);

        const no = yield* upload(false);
        expect(no.result._tag).toBe("Failed");
        expect(no.uploaded).toBe(false);
      }),
    30_000,
  );
});
