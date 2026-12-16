import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Pull from "effect/Pull";
import * as Stream from "effect/Stream";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import * as Exec from "#/Exec.ts";
import { AgentRpcs, type Job } from "#/Protocol.ts";
import * as Values from "#/Values.ts";
import { Agents } from "./Agents.ts";
import { Config } from "./Config.ts";
import { Jobs } from "./Jobs.ts";
import { Mirror } from "./Mirror.ts";

export const agentHandlers = AgentRpcs.toLayer(
  Effect.gen(function* () {
    const agents = yield* Agents;

    return {
      work: ({ token, name, ...agent }, { client }) =>
        agents.connect({ token, name }, agent, client.id),
      exited: ({ token, name, job, code }) => agents.exited({ token, name }, job, code),
      system: ({ token, name, system }, { client }) =>
        agents.system({ token, name }, system, client.id),
      offer: ({ token, name, slots, room, refusing, refusingBuilds, allowsReservedBuilds }) =>
        agents.offer({ token, name }, slots, room, refusing, refusingBuilds, allowsReservedBuilds),
    };
  }),
);

const unauthorized = HttpServerResponse.text("unauthorized", { status: 401 });

/** The agent's worker whose job and token the request carries as `Authorization: Bearer <job>:<token>`. */
const worker = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    const jobs = yield* Jobs;
    const match = /^Bearer ([0-9a-f]+):([0-9a-f]+)$/.exec(request.headers["authorization"] ?? "");

    if (match === null) return undefined;
    const active = yield* jobs.authorize(match[1]!, match[2]!).pipe(Effect.option);

    return active._tag === "Some" && active.value.remote ? active.value : undefined;
  });

/**
 * Splits a CGI program's output into its status, headers and body, reading only as far as the headers
 * end; the body streams on from `stdout` within the scope. Undefined if the output ended first.
 */
export const cgi = <E>(stdout: Stream.Stream<Uint8Array, E>) =>
  Effect.gen(function* () {
    const pull = yield* Stream.toPull(stdout);
    let head = Buffer.alloc(0);
    let split = -1;

    while (split === -1) {
      head = Buffer.concat([head, ...(yield* pull)]);
      split = head.indexOf("\r\n\r\n");
    }

    const headers: Record<string, string> = {};
    let status = 200;

    for (const line of head.subarray(0, split).toString().split("\r\n")) {
      const colon = line.indexOf(":");
      const [name, value] = [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];

      if (name.toLowerCase() === "status") status = Number(value.split(" ")[0]);
      else headers[name] = value;
    }

    const body = Stream.concat(
      Stream.succeed(head.subarray(split + 4)),
      Stream.fromPull(Effect.succeed(pull)),
    );

    return { status, headers, body };
  }).pipe(Pull.catchDone(() => Effect.undefined));

/**
 * Whether a job's worker may fetch the mirror of `project`: its own project's, and for a build evaluation
 * any mirrored project's (`known`), which the flake's inputs may name, as a local evaluation reads them
 * from disk through `RunInfo.mirrors`.
 */
export const readable = (spec: Job, project: string, known: ReadonlySet<string>) =>
  (spec._tag !== "Apply" && project === spec.run.project) ||
  (spec._tag === "Step" && spec.evaluate !== undefined && known.has(project));

/**
 * Read-only git over HTTP for agents' workers: `git http-backend` on a mirror `readable` allows, so they
 * check out without Gitea credentials. The pack streams through; the request's scope keeps git
 * running until the response is sent.
 */
export const git = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    const active = yield* worker(request);

    if (active === undefined) return unauthorized;
    const url = new URL(request.url, "http://calder");
    const match = /^\/git\/([^/]+)\.git\/(info\/refs|git-upload-pack)$/.exec(url.pathname);
    const mirror = yield* Mirror;
    const known = new Set(Object.values(mirror.byUrl()).map((path) => basename(path, ".git")));

    if (match === null || !readable(active.spec, match[1]!, known))
      return HttpServerResponse.text("not found", { status: 404 });
    const project = match[1]!;

    if (match[2] === "info/refs" && url.searchParams.get("service") !== "git-upload-pack") {
      return HttpServerResponse.text("only fetches", { status: 403 });
    }

    const path = mirror.path(project);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const handle = yield* spawner.spawn(
      ChildProcess.make("git", ["http-backend"], {
        env: {
          GIT_PROJECT_ROOT: dirname(path),
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: `/${basename(path)}/${match[2]}`,
          REQUEST_METHOD: request.method,
          QUERY_STRING: url.search.slice(1),
          CONTENT_TYPE: request.headers["content-type"] ?? "",
          HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
          HTTP_GIT_PROTOCOL: request.headers["git-protocol"] ?? "",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "uploadpack.allowAnySHA1InWant",
          GIT_CONFIG_VALUE_0: "true",
        },
        extendEnv: true,
        stdin: request.method === "POST" ? Stream.orDie(request.stream) : "ignore",
      }),
    );

    yield* Effect.forkScoped(Stream.runDrain(handle.stderr));
    const response = yield* cgi(handle.stdout);

    if (response === undefined)
      return HttpServerResponse.text("git http-backend failed", { status: 500 });

    return HttpServerResponse.stream(response.body, {
      status: response.status,
      headers: response.headers,
    });
  }).pipe(Effect.orDie);

/**
 * A task output an agent's worker produced, as a tar of one entry. Adding it here gives the same
 * content-addressed store path the worker computed, so later steps on this host can read it.
 */
export const output = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    const active = yield* worker(request);

    if (active === undefined) return unauthorized;
    const name = new URL(request.url, "http://calder").searchParams.get("name") ?? "";

    if (!/^[A-Za-z0-9+._?=-]+$/.test(name))
      return HttpServerResponse.text("bad name", { status: 400 });
    const uploads = join((yield* Config).stateDir, "uploads");
    mkdirSync(uploads, { recursive: true });
    const dir = mkdtempSync(join(uploads, `${active.id}-`));

    return yield* Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const tar = yield* spawner.spawn(
        ChildProcess.make("tar", ["-x", "-C", dir], { stdin: Stream.orDie(request.stream) }),
      );

      const [, stderr, code] = yield* Effect.all(
        [Stream.runDrain(tar.stdout), Stream.mkString(Stream.decodeText(tar.stderr)), tar.exitCode],
        { concurrency: "unbounded" },
      );

      const entries = readdirSync(dir);

      if (code !== 0 || entries.length !== 1)
        return HttpServerResponse.text(`bad upload: ${stderr}`, { status: 400 });
      const path = yield* Exec.run(["nix", "store", "add", "--name", name, join(dir, entries[0]!)]);

      return HttpServerResponse.text(path.trim());
    }).pipe(
      Effect.scoped,
      Effect.ensuring(Effect.sync(() => rmSync(dir, { recursive: true, force: true }))),
    );
  }).pipe(Effect.orDie);

/**
 * A store path among the job's inputs, as a tar of one entry named like the path without its hash,
 * for an agent's worker that can't substitute it: outputs of tasks that ran here.
 */
export const store = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    const active = yield* worker(request);

    if (active === undefined || active.spec._tag !== "Step") return unauthorized;
    const path = new URL(request.url, "http://calder").searchParams.get("path") ?? "";

    const input = Object.values(active.spec.inputs).some(
      (o) => o._tag === "Passed" && Values.decode(o.value) === path,
    );

    if (!input || !/^\/nix\/store\/[a-z0-9]{32}-[^/]+$/.test(path))
      return HttpServerResponse.text("not an input of this job", { status: 403 });
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const entry = basename(path);

    const tar = yield* spawner.spawn(
      ChildProcess.make(
        "tar",
        ["-c", "-C", "/nix/store", `--transform=s,^${entry.slice(0, 33)},,`, entry],
        { stdin: "ignore" },
      ),
    );

    const stderr = yield* Effect.forkScoped(Stream.mkString(Stream.decodeText(tar.stderr)));

    // A tar that failed, such as for a path this store no longer has, breaks the download off, which the
    // worker reports, rather than ending it as an archive that unpacks to less.
    const exited = Effect.gen(function* () {
      const code = yield* tar.exitCode;

      if (code === 0) return;
      const message = `tar of ${path} for job ${active.id} exited ${code}: ${(yield* Fiber.join(stderr)).trim()}`;
      yield* Effect.logWarning(message);

      return yield* Effect.fail(new Error(message));
    });

    return HttpServerResponse.stream(Stream.concat(tar.stdout, Stream.fromEffectDrain(exited)), {
      contentType: "application/x-tar",
    });
  }).pipe(Effect.orDie);
