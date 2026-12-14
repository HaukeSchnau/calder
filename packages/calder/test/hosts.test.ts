import type { Domain } from "@calder-ci/api";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Reactivity from "effect/reactivity/Reactivity";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { vi } from "vite-plus/test";
import * as Agent from "#/Agent.ts";
import * as Cli from "#/Cli.ts";
import * as Agents from "#/controller/Agents.ts";
import { migrations } from "#/controller/Db.ts";
import * as Hosts from "#/controller/Hosts.ts";
import { agentHandlers } from "#/controller/Remote.ts";
import { agentToken } from "#/Keys.ts";
import { AgentRpcs } from "#/Protocol.ts";
import { config } from "./config.ts";
import { clientOf } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

type Work = Rpc.Payload<Extract<RpcGroup.Rpcs<typeof AgentRpcs>, { readonly _tag: "work" }>>;

const decodeWork = Schema.decodeUnknownSync(
  AgentRpcs.requests.get("work")!.payloadSchema,
) as unknown as (input: unknown) => Work;

/** The `work` payload as the controller decodes an agent's JSON, so fields an older agent omits get their defaults. */
const sent = (fields: { readonly name: string } & Record<string, unknown>) =>
  decodeWork({
    token: agentToken("key", fields.name),
    platform: "x86_64-linux",
    slots: 0,
    running: [],
    build: "b",
    ...fields,
  });

const system = (n: number) => {
  const path = `/nix/store/${String(n).repeat(32)}-nixos-system-tower`;

  return { running: path, profile: path };
};

describe("host states", () => {
  it.live(
    "come from the deploying agent's connect, say unknown for an older agent, and ignore another agent's claim",
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "calder-hosts-"));
        writeFileSync(join(dir, "key"), "key");

        // A migrated database that says each time a host's state is written.
        const db = new DatabaseSync(":memory:");
        yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
        yield* Migrator.make({})({
          loader: Migrator.fromRecord(migrations),
          table: "calder_migrations",
        }).pipe(Effect.provideService(SqlClient.SqlClient, yield* clientOf(db)), Effect.orDie);
        const written = yield* Queue.unbounded<void>();

        const sql = yield* clientOf(db, {
          around: (text, statement) =>
            text.includes("into host_states")
              ? Effect.tap(statement, () => Queue.offer(written, undefined))
              : statement,
        });

        // The controller's agent routes and Agents layer, on that database.
        const context = yield* Layer.build(
          agentHandlers.pipe(
            Layer.provideMerge(Agents.layer),
            Layer.provide(
              config({
                agents: {
                  keyFile: join(dir, "key"),
                  wake: [],
                  deploys: {
                    tower: { agent: "tower", projects: ["fleet"] },
                    mbp: { agent: "mbp", projects: ["fleet"] },
                  },
                },
              }),
            ),
            Layer.provide(Layer.succeed(SqlClient.SqlClient)(sql)),
            Layer.provide(
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
                {} as ChildProcessSpawner.ChildProcessSpawner["Service"],
              ),
            ),
          ),
        );

        const client = yield* RpcTest.makeClient(AgentRpcs).pipe(Effect.provide(context));
        const agents = Context.get(context, Agents.Agents);
        const states = Hosts.list.pipe(Effect.provideService(SqlClient.SqlClient, sql));

        const connect = (payload: Work) =>
          client.work(payload).pipe(Stream.runDrain, Effect.forkScoped);

        const tower = yield* connect(sent({ name: "tower", deploys: "tower", system: system(1) }));
        yield* Queue.take(written);
        expect(yield* states).toEqual([
          { host: "tower", agent: "tower", system: system(1), reportedAt: expect.any(Number) },
        ]);

        // Its token proves only its name, and the config gives tower to the agent named tower: the next
        // write is tower's own reconnect, which the intruder's connect went before.
        yield* connect(sent({ name: "intruder", deploys: "tower", system: system(9) }));
        yield* Fiber.interrupt(tower);
        const again = yield* connect(sent({ name: "tower", deploys: "tower", system: system(2) }));
        yield* Queue.take(written);
        expect((yield* states).map((s) => s.system)).toEqual([system(2)]);

        // Between connects the agent says again what its host runs, as after a switch by other means; another
        // agent's word changes nothing, so the next write is tower's.
        const as = (name: string) => ({ token: agentToken("key", name), name });
        yield* client.system({ ...as("intruder"), system: system(8) });
        yield* client.system({ ...as("tower"), system: system(3) });
        yield* Queue.take(written);
        expect((yield* states).map((s) => s.system)).toEqual([system(3)]);

        // An agent from before this change sends no system: it still connects, and its host's row says unknown.
        yield* Fiber.interrupt(again);
        const older = sent({ name: "tower", deploys: "tower" });
        expect(older.system).toBeNull();
        yield* connect(older);
        yield* Queue.take(written);
        expect((yield* states).map((s) => s.system)).toEqual([null]);

        const now = Date.now();

        expect(
          Hosts.view(
            { tower: { agent: "tower" }, mbp: { agent: "mbp" } },
            yield* states,
            agents.usage(),
          ).map((h) => Cli.hostRow(h, now)),
        ).toEqual([
          ["mbp", "mbp", "away", "never reported", "", "", ""],
          ["tower", "tower", "connected", "unknown", "", "reported 0s ago", ""],
        ]);
      }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it("show what a host runs and boots, and no report from an agent the config no longer names", () => {
    const now = 10 * 60_000;
    const report = { host: "tower", agent: "tower", reportedAt: now - 60_000 };
    const at = { name: "tower", connected: false, leftAt: now - 120_000 };

    expect(
      Hosts.view(
        { tower: { agent: "tower" } },
        [{ ...report, system: { running: system(1).running, profile: system(2).running } }],
        [at],
      ).map((h) => Cli.hostRow(h, now)),
    ).toEqual([
      [
        "tower",
        "tower",
        "away 2m",
        system(1).running,
        `boots ${system(2).running}`,
        "reported 1m ago",
        "",
      ],
    ]);
    expect(
      Hosts.view({ tower: { agent: "tower-2" } }, [{ ...report, system: system(1) }], [at])[0]!
        .reportedAt,
    ).toBeNull();
  });

  it("show the last switch the host's reconciler started", () => {
    const now = 10 * 60_000;

    const trial = {
      host: "tower",
      kind: "trial" as const,
      system: system(2).running,
      generation: 7,
      run: "fleet-12",
      step: "drill-tower",
      startedAt: now - 180_000,
    };

    const row = (apply: Domain.HostApply & { readonly host: string }) =>
      Cli.hostRow(Hosts.view({ tower: { agent: "tower" } }, [], [], [apply])[0]!, now).at(-1);

    expect(row({ ...trial, status: "applying", reason: "", endedAt: null })).toBe(
      "trial fleet-12 drill-tower applying for 3m",
    );
    expect(
      row({
        ...trial,
        status: "failed",
        reason: "sshd.service isn't active",
        endedAt: now - 60_000,
      }),
    ).toBe("trial fleet-12 drill-tower failed 1m ago");
  });

  it("are read through the host's links, and are none where a link is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "calder-system-"));
    writeFileSync(join(dir, "system-1"), "");
    writeFileSync(join(dir, "system-2"), "");
    symlinkSync(join(dir, "system-1"), join(dir, "current-system"));
    symlinkSync(join(dir, "system-2"), join(dir, "profile"));

    expect(Agent.hostSystem(join(dir, "current-system"), join(dir, "profile"))).toEqual({
      running: join(dir, "system-1"),
      profile: join(dir, "system-2"),
    });
    expect(Agent.hostSystem(join(dir, "missing"), join(dir, "profile"))).toBeNull();
  });
});
