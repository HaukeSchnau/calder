import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { Refused, UiRpcs } from "@calder-ci/api";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { vi } from "vite-plus/test";
import { Agents } from "#/controller/Agents.ts";
import { Delivery } from "#/controller/Delivery.ts";
import * as Estimates from "#/controller/Estimates.ts";
import * as Fleet from "#/controller/Fleet.ts";
import { Jobs } from "#/controller/Jobs.ts";
import { Leases } from "#/controller/Leases.ts";
import { Live } from "#/controller/Live.ts";
import { Merges } from "#/controller/Merges.ts";
import { Mirror } from "#/controller/Mirror.ts";
import * as ByToken from "#/controller/Operator.ts";
import { type Project, Projects } from "#/controller/Projects.ts";
import * as Telemetry from "#/controller/Telemetry.ts";
import * as Ui from "#/controller/Ui.ts";
import { logger, Visibility } from "#/controller/Visibility.ts";
import { Runs } from "#/controller/Workflow.ts";
import * as Cli from "#/Operator.ts";
import { config } from "./config.ts";
import * as forge from "./forge.ts";
import { calls, handlers, use } from "./operator-calls.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const dir = mkdtempSync(join(tmpdir(), "calder-operator-"));
const right = join(dir, "right");
const other = join(dir, "other");
const empty = join(dir, "empty");
const absent = join(dir, "absent");

beforeAll(() => {
  writeFileSync(right, "s3cret\n");
  writeFileSync(other, "another\n");
  writeFileSync(empty, "\n");
});

afterAll(() => {
  delete process.env.CALDER_OPERATOR_TOKEN_FILE;
  rmSync(dir, { recursive: true });
});

/** Makes `call` from a CLI that reads `file`, or from one of a build that sends nothing, of a controller. */
const make = (
  call: (typeof calls)[number],
  file: string | null,
  operator: { readonly tokenFile: string; readonly calls: "log" | "refuse" } | null,
) =>
  Effect.gen(function* () {
    const lines: Array<string> = [];
    const reached: Array<string> = [];

    if (file !== null) process.env.CALDER_OPERATOR_TOKEN_FILE = file;

    const exit = yield* Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(UiRpcs);

      return yield* use(client, call);
    }).pipe(
      Effect.scoped,
      Effect.provide(handlers((name) => void reached.push(name))),
      Effect.provide(
        ByToken.byToken.pipe(
          Layer.provide(config({ operator, operatorToken: operator === null ? null : "s3cret" })),
        ),
      ),
      Effect.provide(file === null ? Layer.empty : Cli.layer),
      Effect.provide(
        Logger.layer([Logger.make<unknown, void>((e) => void lines.push(String(e.message)))]),
      ),
      Effect.flip,
      Effect.option,
    );

    return { refused: exit._tag === "Some" ? exit.value : null, reached, lines };
  });

const refuse = { tokenFile: "", calls: "refuse" as const };
const log = { tokenFile: "", calls: "log" as const };

describe.each(calls)("calder %s", (call) => {
  it.effect("passes with the operator token, without a line in the log", () =>
    Effect.gen(function* () {
      expect(yield* make(call, right, refuse)).toEqual({
        refused: null,
        reached: [call],
        lines: [],
      });
    }),
  );

  it.effect("is refused without the token or with another one, and says which file it read", () =>
    Effect.gen(function* () {
      for (const [file, token, why] of [
        [absent, "missing", `${call} needs the operator token: ${absent} doesn't exist. `],
        [empty, "missing", `${call} needs the operator token: ${empty} is empty. `],
        [
          other,
          "wrong",
          `${call} needs this controller's operator token: ${other} holds another one. `,
        ],
      ] as const) {
        const { refused, reached, lines } = yield* make(call, file, refuse);
        expect(refused).toBeInstanceOf(Refused);
        expect(refused).toMatchObject({ token });
        expect(Cli.explain(refused as Refused)).toContain(why);
        expect(Cli.explain(refused as Refused)).toContain("deploy the host again");
        expect(Cli.explain(refused as Refused)).not.toContain("\n");
        expect(reached).toEqual([]);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(`operator call refused, token ${token}: ${call} `);
        expect(lines[0]).not.toContain("another\n");
      }
    }),
  );

  it.effect("of a build that sends no token says to open a new shell", () =>
    Effect.gen(function* () {
      const { refused, lines } = yield* make(call, null, refuse);
      expect((refused as Refused).message).toContain("open a new shell");
      expect(lines[0]).toContain("build unnamed");
    }),
  );

  it.effect("passes without the token while the controller only logs, with one line each", () =>
    Effect.gen(function* () {
      const { refused, reached, lines } = yield* make(call, absent, log);
      expect(refused).toBeNull();
      expect(reached).toEqual([call]);
      expect(lines).toEqual([
        expect.stringMatching(
          new RegExp(
            `^operator call passed, token missing: ${call} (app|app-1|o/app) from an unknown address, build dev$`,
          ),
        ),
      ]);
    }),
  );

  it.effect("needs nothing of a controller without an operator token", () =>
    Effect.gen(function* () {
      expect(yield* make(call, absent, null)).toEqual({
        refused: null,
        reached: [call],
        lines: [],
      });
    }),
  );
});

describe("an operator call's line", () => {
  it.effect("holds names only, and reaches the journal whatever a caller writes", () =>
    Effect.gen(function* () {
      const journal: Array<string> = [];

      const console = {
        ...globalThis.console,
        log: (...line: ReadonlyArray<unknown>) => void journal.push(line.join(" ")),
      };

      const calls = [
        ["x\noperator call passed, token missing: merge y", "dev", "?", "dev"],
        ["did:a:b", "someproject1", "?", "?"],
        ["hidden", "6ys2g2bqvg8b", "?", "6ys2g2bqvg8b"],
        // Named like a word of the line itself.
        ["app", "a b", "app", "?"],
      ] as const;

      yield* Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(UiRpcs);
        const visibility = yield* Visibility;

        for (const name of ["hidden", "someproject1", "merge"])
          visibility.name(name, "did:plc:hidden");

        for (const [project, build] of calls)
          yield* client
            .merge({ project, pr: 1 })
            .pipe(RpcClient.withHeaders({ "calder-build": build }));
      }).pipe(
        Effect.scoped,
        Effect.provide(handlers(() => {})),
        Effect.provide(
          Layer.mergeAll(ByToken.byToken, logger).pipe(
            Layer.provideMerge(config({ operator: log, operatorToken: "s3cret", stateDir: dir })),
          ),
        ),
        Effect.provideService(Console.Console, console),
      );

      expect(journal.map((line) => line.slice(line.indexOf("operator call")))).toEqual(
        calls.map(([, , project, build]) =>
          expect.stringContaining(
            `operator call passed, token missing: merge ${project} from an unknown address, build ${build}`,
          ),
        ),
      );
    }),
  );

  it("names the address the proxy on the host saw, and the proxy", () => {
    expect(ByToken.callerOf("100.64.0.7", undefined)).toBe("100.64.0.7");
    expect(ByToken.callerOf("127.0.0.1", undefined)).toBe("127.0.0.1");
    expect(ByToken.callerOf("127.0.0.1", "6.6.6.6, 100.64.0.7")).toBe(
      "100.64.0.7 through 127.0.0.1",
    );
    expect(ByToken.callerOf("127.0.0.1", "did:plc:x")).toBe("? through 127.0.0.1");
    expect(ByToken.callerOf("127.0.0.1", "::1%did:a:b")).toBe("? through 127.0.0.1");
    // Anyone else may write that header.
    expect(ByToken.callerOf("100.64.0.7", "6.6.6.6")).toBe("100.64.0.7");
  });
});

describe("the operator token's file", () => {
  it("is in the user's configuration unless the environment names one", () => {
    process.env.CALDER_OPERATOR_TOKEN_FILE = right;
    expect(Cli.tokenFile()).toBe(right);
    delete process.env.CALDER_OPERATOR_TOKEN_FILE;
    expect(Cli.tokenFile()).toBe(join(homedir(), ".config", "calder", "token"));
  });

  it.skipIf(process.getuid?.() === 0)("is named with the reason when it can't be read", () => {
    const locked = join(dir, "locked");
    writeFileSync(locked, "s3cret");
    chmodSync(locked, 0);
    expect(Cli.readToken(locked)).toEqual({ missing: `${locked} can't be read (EACCES)` });
  });
});

// The listeners are Bun's, which vitest's Node lacks.
describe("the controller's listeners", () => {
  const script = fileURLToPath(new URL("./operator-listeners-bun.ts", import.meta.url));

  it("ask for the token on the private network and for a session in the web app", () => {
    const ran = spawnSync("bun", [script], { encoding: "utf8", timeout: 60_000 });
    expect(ran.stderr).toBe("");
    expect(JSON.parse(ran.stdout.trim().split("\n").at(-1)!)).toEqual({
      private: Object.fromEntries(
        calls.map((c) => [c, { with: "ran", without: "refused", wrong: "refused" }]),
      ),
      session: Object.fromEntries(calls.map((c) => [c, "ran"])),
      withoutSession: 401,
      elsewhere: [401, 401, 401, 401, 401, 401],
      // A message's own headers don't change what the line says about where it comes from.
      from: ["127.0.0.1", "100.64.0.7 through 127.0.0.1"],
    });
  }, 90_000);
});

const project: Project = {
  name: "app",
  repo: "o/app",
  defaultBranch: "main",
  targets: null,
  secrets: {},
};

const sha = "a".repeat(40);

describe("calder check", () => {
  const check = (pushed: Readonly<Record<string, string>>) =>
    Effect.gen(function* () {
      const created: Array<unknown> = [];
      let fetched = false;

      const services = Ui.handlers.pipe(
        Layer.provide([
          config(),
          Layer.succeed(SqlClient.SqlClient)({} as never),
          ...[
            Live,
            Jobs,
            Agents,
            Leases,
            Fleet.Fleet,
            Merges,
            Delivery,
            Telemetry.Telemetry,
            Estimates.Estimates,
          ].map((s) => Layer.succeed(s as never)({} as never)),
          forge.gitea({} as never),
          Layer.succeed(Mirror)({
            fetch: () => Effect.sync(() => void (fetched = true)),
            ref: (_: string, name: string) =>
              Effect.sync(() => (fetched ? (pushed[name] ?? null) : null)),
          } as never),
          Layer.succeed(Runs)({
            create: (input: unknown) =>
              Effect.sync(() => void created.push(input)).pipe(
                Effect.andThen(Effect.die("created")),
              ),
          } as never),
          Layer.succeed(Projects)({ byRepo: () => Effect.succeed(project) } as never),
        ]),
      );

      const exit = yield* Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(UiRpcs);

        return yield* client.check({ repo: "o/app", ref: "calder/check/x", sha });
      }).pipe(Effect.scoped, Effect.provide([services, ByToken.signedIn]), Effect.exit);

      return { created, exit };
    });

  it.effect("runs the commit its ref has at the forge", () =>
    Effect.gen(function* () {
      const { created } = yield* check({ "refs/calder/check/x": sha });
      expect(created).toEqual([
        { project: "app", event: { _tag: "Check", ref: "calder/check/x", base: "main" }, sha },
      ]);
    }),
  );

  it.effect("refuses a commit that its ref doesn't have there", () =>
    Effect.gen(function* () {
      for (const pushed of [
        {},
        { "refs/calder/check/x": "b".repeat(40) },
        { "refs/heads/bot": sha },
      ]) {
        const { created, exit } = yield* check(pushed);
        expect(created).toEqual([]);
        expect(String(exit)).toContain(`refs/calder/check/x of o/app doesn't point at ${sha}`);
      }
    }),
  );
});
