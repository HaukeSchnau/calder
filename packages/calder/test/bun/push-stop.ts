// Run by push-stop.test.ts under Bun, whose sockets ControllerProxy serves with and vitest's Node lacks:
// pushes through a job's socket as its worker would (ControllerProxy `serve`, Agent `push`), with a stand-in
// `nix` whose copy of a `slow` derivation ignores SIGTERM, and prints what happened.
import { BunServices } from "@effect/platform-bun";
import * as Effect from "effect/Effect";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Agent from "#/Agent.ts";
import * as ControllerProxy from "#/ControllerProxy.ts";

const root = mkdtempSync(join(tmpdir(), "calder-push-stop-"));
const bin = join(root, "bin");
const copying = join(root, "copying");

mkdirSync(bin);

writeFileSync(
  join(bin, "nix"),
  `#!/bin/sh\necho $$ > ${copying}\ncase "$*" in *slow*) trap '' TERM; exec sleep 30;; esac\n`,
);

chmodSync(join(bin, "nix"), 0o755);

process.env.PATH = `${bin}:${process.env.PATH}`;

const push = (drvs: ReadonlyArray<string>, signal: AbortSignal) =>
  Effect.runPromise(
    Agent.push("ssh-ng://nix-ssh@controller", drvs).pipe(Effect.provide(BunServices.layer)),
    { signal },
  ).catch(() => ({ ok: false, message: "ended" }));

/** Serves a job's socket while `run` asks it, as the job's worker does. */
const job = <A>(
  name: string,
  run: (ask: (route: string, body: string) => Promise<string>) => Promise<A>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const socket = join(root, `${name}.sock`);
        yield* ControllerProxy.serve(socket, "http://127.0.0.1:1", { push });

        return yield* Effect.promise(() =>
          run((route, body) =>
            fetch(`http://localhost${route}`, {
              unix: socket,
              method: "POST",
              headers: { "content-type": "application/json" },
              body,
            }).then(async (answer) => `${answer.status} ${await answer.text()}`),
          ),
        );
      }),
    ),
  );

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

const drvs = (name: string) =>
  JSON.stringify({ drvs: [`/nix/store/00000000000000000000000000000000-${name}.drv`] });

// The worker stops while the agent copies.
const stopped = await job("stopped", async (ask) => {
  const pushed = ask("/push", drvs("slow"));

  while (!existsSync(copying)) await Bun.sleep(20);
  const started = Date.now();
  const answer = await ask("/push/stop", "{}");

  return {
    answer,
    seconds: (Date.now() - started) / 1000,
    alive: alive(Number(readFileSync(copying, "utf8"))),
    pushed: await pushed,
  };
});

rmSync(copying);

// The agent gets the worker's stop before the push the worker asked for first.
const late = await job("late", async (ask) => ({
  stop: await ask("/push/stop", "{}"),
  push: await ask("/push", drvs("app")),
  copied: existsSync(copying),
}));

rmSync(root, { recursive: true, force: true });

console.log(JSON.stringify({ stopped, late }));
