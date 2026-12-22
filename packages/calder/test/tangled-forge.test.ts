import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { At, TangledRepo } from "#/controller/Forge.ts";
import { Mirror } from "#/controller/Mirror.ts";
import { pulls } from "#/controller/tangled/Forge.ts";
import { Knot, type Ticket } from "#/controller/tangled/Knot.ts";
import { config } from "./config.ts";

const repo: TangledRepo = "did:plc:bbfob23g4aqt7fujg3ns2pd3";

const project: At<TangledRepo> = {
  name: "satori",
  repo,
  defaultBranch: "main",
  targets: null,
  secrets: {},
};

/** A knot with one pull request from `topic`, whose newest round is of `round`, and what Calder did to it. */
const world = (options: {
  readonly source?: Ticket["round"]["source"];
  readonly dies?: boolean;
}) => {
  const did: Array<string> = [];

  const branches = new Map([
    ["main", "base"],
    ["topic", "tip"],
  ]);

  let ticket: Ticket = {
    number: 1,
    cid: "a",
    title: "a change",
    state: "open",
    targetBranch: "main",
    round: { head: "round", base: "base", source: options.source, by: "did:plc:hauke" },
  };

  let dies = options.dies === true;

  const services = Layer.mergeAll(
    config(),
    Layer.succeed(Knot)({
      branches: () => Effect.succeed(branches),
      ticket: () => Effect.sync(() => ticket),
      tickets: () => Effect.sync(() => [ticket]),
      complete: () =>
        Effect.suspend(() => {
          if (dies) {
            dies = false;

            return Effect.die(new Error("the controller stopped"));
          }

          did.push("complete");
          ticket = { ...ticket, state: "completed" };

          return Effect.void;
        }),
    } as unknown as Knot["Service"]),
    Layer.succeed(Mirror)({
      join: (_project: string, base: string, head: string) => Effect.succeed(`${base}+${head}`),
      push: (_project: string, sha: string, ref: string, push?: { readonly lease?: string }) =>
        Effect.sync(() => {
          did.push(`push ${sha} to ${ref} from ${push?.lease}`);
          branches.set("main", sha);
        }),
    } as unknown as Mirror["Service"]),
  );

  return { did, services };
};

describe("a pull request on the knot", () => {
  it.effect(
    "is at its branch's tip before a round says so, as the merge queue's own push leaves it",
    () =>
      Effect.gen(function* () {
        const forge = yield* pulls;
        expect(yield* forge.get(project, 1)).toMatchObject({
          sha: "tip",
          head: "topic",
          fork: false,
        });
      }).pipe(Effect.provide(world({ source: { repo, branch: "topic" } }).services)),
  );

  it.effect.each([undefined, { repo: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", branch: "topic" }])(
    "is a fork's at its round's head when its source is %o",
    (source) =>
      Effect.gen(function* () {
        const forge = yield* pulls;
        expect(yield* forge.get(project, 1)).toMatchObject({
          sha: "round",
          head: "refs/pull/1/head",
          fork: true,
        });
      }).pipe(Effect.provide(world({ source }).services)),
  );

  it.effect(
    "merges with a push from the base it saw, and shows merged once asked again after a stop",
    () => {
      const { did, services } = world({ source: { repo, branch: "topic" }, dies: true });

      return Effect.gen(function* () {
        const forge = yield* pulls;
        const pull = yield* forge.get(project, 1);
        yield* Effect.exit(forge.land(project, pull));
        expect(did).toEqual(["push base+tip to refs/heads/main from base"]);
        expect((yield* forge.get(project, 1)).state).toBe("open");
        // The next tick finds the head in the base.
        yield* forge.landed(project, pull);
        expect((yield* forge.get(project, 1)).state).toBe("merged");
      }).pipe(Effect.provide(services));
    },
  );
});
