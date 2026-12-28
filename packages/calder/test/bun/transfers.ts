// Run by transfers.test.ts under Bun, whose server and fetch the controller and its workers use and vitest's
// Node lacks: an agent's worker fetches a revision, downloads an input and uploads an output through the
// controller's own routes (controller/Remote.ts) while the controller is away for 16 s, as across a restart,
// downloads an input the controller's store no longer has, and uploads one it refuses. Prints how each
// transfer went.
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "#/controller/Config.ts";
import { type ActiveJob, Jobs } from "#/controller/Jobs.ts";
import { Mirror } from "#/controller/Mirror.ts";
import * as Remote from "#/controller/Remote.ts";
import * as Exec from "#/Exec.ts";
import { fetching, gitEnv, type Job } from "#/worker/Client.ts";
import { download, upload } from "#/worker/Steps.ts";

const root = mkdtempSync(join(tmpdir(), "calder-transfers-"));
const away = 16_000;
const store = join(root, "store");

const git = (...args: ReadonlyArray<string>) =>
  execFileSync("git", args, { encoding: "utf8", env: { ...process.env, HOME: root } }).trim();

/** The controller's `nix store add` of an upload, which keeps a copy and prints a store path for it. */
const fakeNix = () => {
  mkdirSync(join(root, "bin"));
  mkdirSync(store);

  writeFileSync(
    join(root, "bin", "nix"),
    `#!/usr/bin/env bash\ncp -r "$5" "${store}/$4" && echo "/nix/store/00000000000000000000000000000000-$4"\n`,
    { mode: 0o755 },
  );

  process.env.PATH = `${join(root, "bin")}:${process.env.PATH}`;
};

/** The project's mirror, with one commit, and that commit. */
const mirror = () => {
  const work = join(root, "work");
  git("init", "-q", work);
  git(
    "-C",
    work,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "-qm",
    "x",
    "--allow-empty",
  );
  git("clone", "-q", "--bare", work, join(root, "app.git"));

  return git("-C", work, "rev-parse", "HEAD");
};

// An input the controller's store has, the store path of the tar it runs, and one it no longer has.
const kept = /^\/nix\/store\/[a-z0-9]{32}-[^/]+/.exec(realpathSync(Bun.which("tar")!))![0];
const gone = "/nix/store/00000000000000000000000000000000-gone";

const active = {
  id: "0a1b",
  remote: true,
  spec: {
    _tag: "Step",
    run: { project: "app" },
    inputs: { kept: { _tag: "Passed", value: kept }, gone: { _tag: "Passed", value: gone } },
  },
} as unknown as ActiveJob;

const routes = Layer.mergeAll(
  HttpRouter.add("GET", "/health", HttpServerResponse.text("ok")),
  HttpRouter.add("GET", "/git/*", Remote.git),
  HttpRouter.add("POST", "/git/*", Remote.git),
  HttpRouter.add("PUT", "/outputs", Remote.output),
  HttpRouter.add("GET", "/store", Remote.store),
);

const controller = (port: number) =>
  HttpRouter.serve(routes, { disableLogger: true }).pipe(
    Layer.provide(BunHttpServer.layer({ port, hostname: "127.0.0.1", idleTimeout: 0 })),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Jobs)({
          authorize: (id: string, token: string) =>
            id === active.id && token === "5ec2e7"
              ? Effect.succeed(active)
              : Effect.die("unauthorized"),
        } as unknown as Jobs["Service"]),
        Layer.succeed(Mirror)({
          inputs: () => Effect.succeed({}),
          path: () => join(root, "app.git"),
        } as unknown as Mirror["Service"]),
        Layer.succeed(Config)({ stateDir: root } as unknown as Config["Service"]),
        BunServices.layer,
      ),
    ),
  );

const freePort = () => {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = probe.port!;
  void probe.stop(true);

  return port;
};

const worker = (port: number) =>
  ({
    id: active.id,
    token: "5ec2e7",
    remote: { url: `http://127.0.0.1:${port}`, workspaces: root },
  }) as unknown as Job["Service"];

/** How long `effect` took in ms, and its value or why it failed. */
const timed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const since = Date.now();
    const exit = yield* Effect.exit(effect);
    const ms = Date.now() - since;

    return exit._tag === "Success"
      ? { ms, value: exit.value as unknown }
      : { ms, error: String(exit.cause) };
  });

const transfers = Effect.gen(function* () {
  fakeNix();
  const revision = mirror();
  const client = join(root, "client.git");
  git("init", "-q", "--bare", client);
  writeFileSync(join(root, "out"), "an output");
  const [up, restarting] = [freePort(), freePort()];
  const self = worker(restarting);
  yield* Layer.build(controller(up));

  // Back after `away`, as a restarted controller is.
  yield* Effect.forkScoped(
    Effect.sleep(away).pipe(
      Effect.andThen(Layer.build(controller(restarting))),
      Effect.andThen(Effect.never),
    ),
  );

  const fetch = Exec.run(
    [
      "git",
      "--git-dir",
      client,
      "fetch",
      "-q",
      "--no-tags",
      "--depth=1",
      `${self.remote!.url}/git/app.git`,
      revision,
    ],
    { env: gitEnv(self) },
  );

  return yield* Effect.all(
    {
      fetched: timed(
        fetching(self.remote, fetch).pipe(
          Effect.andThen(Exec.run(["git", "--git-dir", client, "cat-file", "-t", revision])),
        ),
      ),
      downloaded: timed(
        download(self, kept, join(root, "kept.tar")).pipe(
          Effect.andThen(Exec.run(["tar", "-t", "-f", join(root, "kept.tar")])),
          Effect.map((listing) => listing.split("\n")[0]),
        ),
      ),
      uploaded: timed(
        upload(self, "out", join(root, "out")).pipe(
          Effect.map((path) => ({ path, content: readFileSync(join(store, "out"), "utf8") })),
        ),
      ),
      broken: timed(download(worker(up), gone, join(root, "gone.tar"))),
      refused: timed(upload(worker(up), "a bad name", join(root, "out"))),
    },
    { concurrency: "unbounded" },
  );
});

const result = await Effect.runPromise(
  transfers.pipe(Effect.scoped, Effect.provide(BunServices.layer)),
);

console.log(JSON.stringify({ away, kept: kept.slice(44), ...result }));

process.exit(0);
