import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { Hosting, NoBranch, Pulls, type TangledRepo } from "#/controller/Forge.ts";
import * as Forges from "#/controller/Forges.ts";
import { Gitea } from "#/controller/Gitea.ts";
import { Mirror } from "#/controller/Mirror.ts";
import { Projects } from "#/controller/Projects.ts";
import * as Tangled from "#/controller/tangled/Forge.ts";
import * as Knot from "#/controller/tangled/Knot.ts";
import { config } from "./config.ts";
import { allSent } from "./forge.ts";
import * as knots from "./knot.ts";

const { satori, org, hauke, stranger, main, round, tangled } = knots;

/** Only a merge needs the mirror and the project (tangled-merges.test.ts). */
const unusedGit = Layer.mergeAll(
  Layer.succeed(Mirror)({} as unknown as Mirror["Service"]),
  Layer.succeed(Projects)({} as unknown as Projects["Service"]),
);

const forge = (
  knot: ReturnType<typeof knots.make>,
  options: Parameters<typeof config>[0] = { tangled },
) =>
  Layer.fresh(
    Layer.mergeAll(Tangled.hosting, Tangled.pulls).pipe(
      Layer.provideMerge(Knot.layer),
      Layer.provide([config(options), knot.client, unusedGit]),
    ),
  );

const fork = "did:plc:forkforkforkforkforkfork";
const sha = (digit: string) => digit.repeat(40);

describe("the knot's own answers about Satori", () => {
  it.effect("describe the repository and its closed pull request", () =>
    Effect.gen(function* () {
      const knot = yield* Knot.Knot;
      const hosting = yield* Hosting;
      const pulls = yield* Pulls;

      expect([...(yield* knot.repos).keys()]).toEqual(["did:web:knot.schnau.dev", satori]);
      expect(yield* knot.manifest(satori)).toEqual({
        owner: org,
        name: "Satori",
        spindle: undefined,
      });
      expect(yield* hosting.head(satori, "main")).toBe(main);
      expect(yield* hosting.carriesPipeline(satori, "main")).toBe(false);
      expect(yield* hosting.carriesPipeline(satori, "gone")).toBe(false);
      expect(yield* knot.hasFile(satori, "main", "README.md")).toBe(true);
      expect(yield* hosting.remote(satori)).toMatchObject({ url: `https://knot.test/${satori}` });
      expect(yield* pulls.open(satori)).toEqual([]);
      expect(yield* pulls.get(satori, 1)).toEqual({
        number: 1,
        title: "docs: say where the mirror lives (PR check, not for merge)",
        state: "closed",
        base: "main",
        // Its branch is gone.
        head: "refs/pull/1/head",
        sha: round,
        fork: false,
        offered: true,
        draft: false,
      });
      const closedAt = Date.parse("2026-12-20T22:37:05Z");
      expect(yield* pulls.closedSince(satori, closedAt)).toEqual([
        { number: 1, base: "main", head: "pr-check", closedAt },
      ]);
      expect(yield* pulls.closedSince(satori, closedAt + 1)).toEqual([]);
    }).pipe(Effect.provide(forge(knots.make()))),
  );

  it.effect("say nothing of a repository the knot doesn't have or doesn't show", () =>
    Effect.gen(function* () {
      const nobody = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
      expect(yield* (yield* Knot.Knot).manifest(nobody)).toBeUndefined();
      expect(yield* (yield* Hosting).offered(nobody)).toBeUndefined();
    }).pipe(Effect.provide(forge(knots.make()))),
  );
});

describe("a branch's head", () => {
  it.effect("is told apart from a branch, a repository and a knot that isn't there", () => {
    const knot = knots.make();

    return Effect.gen(function* () {
      const hosting = yield* Hosting;

      const why = (repo: TangledRepo, branch: string) =>
        Effect.map(Effect.sandbox(hosting.head(repo, branch)).pipe(Effect.flip), Cause.squash);

      expect(yield* why(satori, "gone")).toBeInstanceOf(NoBranch);
      expect(yield* why("did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", "main")).not.toBeInstanceOf(NoBranch);

      knot.answers.find((a) => a.params.collection === "org.tangled.git.refs")!.status = 503;
      const asking = yield* Effect.forkChild(why(satori, "gone"));
      yield* TestClock.adjust("6 minutes");
      expect(yield* Fiber.join(asking)).not.toBeInstanceOf(NoBranch);
    }).pipe(Effect.provide(forge(knot)));
  });
});

describe("a repository Calder may make a project of", () => {
  it.effect("names Calder as its spindle and is one of the configured owners'", () => {
    const knot = knots.make();
    knot.fork(fork, stranger);

    return Effect.gen(function* () {
      const hosting = yield* Hosting;
      expect(yield* hosting.offered(satori)).toBeUndefined();

      knot.settle(satori, { spindle: tangled.spindle });
      knot.settle(fork, { spindle: tangled.spindle });
      expect(yield* hosting.repos).toEqual([
        { repo: satori, name: "Satori", defaultBranch: "main" },
      ]);
      expect(yield* hosting.offered(fork)).toBeUndefined();
      expect(yield* hosting.offered("schnau/Satori")).toBeUndefined();
    }).pipe(Effect.provide(forge(knot)));
  });
});

describe("a repository's address", () => {
  it.effect("is its owner's handle and its name, also after a rename", () => {
    const knot = knots.make();

    return Effect.gen(function* () {
      const hosting = yield* Hosting;
      yield* Effect.yieldNow;
      expect(hosting.address(satori)).toBeUndefined();
      yield* hosting.offered(satori);
      expect(hosting.address(satori)).toBe("schnau.dev/Satori");

      knot.settle(satori, { declaration: { owner: org, name: "Saturn" } });
      yield* hosting.offered(satori);
      expect(hosting.address(satori)).toBe("schnau.dev/Saturn");
    }).pipe(Effect.provide(forge(knot)));
  });

  it.effect("holds nothing up while the owner's handle can't be had, and comes once it can", () => {
    const knot = knots.make();
    knot.directory.down = true;

    return Effect.gen(function* () {
      const hosting = yield* Hosting;
      yield* hosting.offered(satori);
      expect(hosting.address(satori)).toBeUndefined();

      knot.directory.down = false;
      yield* TestClock.adjust("5 minutes");
      expect(hosting.address(satori)).toBe("schnau.dev/Satori");
    }).pipe(Effect.provide(forge(knot)));
  });
});

describe("a private repository", () => {
  const hidden = () => {
    const knot = knots.make();
    knot.settle(satori, { spindle: tangled.spindle });
    knot.hides(satori);

    return knot;
  };

  it.effect("is offered and fetched as Calder's account", () => {
    const knot = hidden();

    return Effect.gen(function* () {
      const hosting = yield* Hosting;
      expect(yield* hosting.repos).toEqual([
        { repo: satori, name: "Satori", defaultBranch: "main" },
      ]);

      const { url, env } = yield* hosting.remote(satori);
      expect(url).toBe(`https://knot.test/${satori}`);
      expect(env).toMatchObject({
        GIT_CONFIG_KEY_0: "http.extraHeader",
        GIT_CONFIG_VALUE_0: expect.stringMatching(
          `^Authorization: Bearer ${satori} org.tangled.git.uploadPack `,
        ),
      });
    }).pipe(Effect.provide(forge(knot, knots.withBot)));
  });

  it.effect("is not there without the account", () =>
    Effect.gen(function* () {
      const hosting = yield* Hosting;
      expect(yield* hosting.repos).toEqual([]);
      expect(yield* hosting.offered(satori)).toBeUndefined();
    }).pipe(Effect.provide(forge(hidden()))),
  );

  it.effect("reuses a token for reads, and no longer than the PDS made it for", () => {
    const knot = hidden();
    const minted = () => knot.asked.filter((a) => a.endsWith("getServiceAuth")).length;

    return Effect.gen(function* () {
      const { manifest } = yield* Knot.Knot;
      yield* manifest(satori);
      yield* manifest(satori);
      expect(minted()).toBe(1);
      yield* TestClock.adjust("41 seconds");
      yield* manifest(satori);
      expect(minted()).toBe(2);
    }).pipe(Effect.provide(forge(knot, knots.withBot)));
  });
});

describe("a public repository", () => {
  it.effect("is read and fetched without the account, also by a controller that has it", () => {
    const knot = knots.make();

    return Effect.gen(function* () {
      const { env } = yield* (yield* Hosting).remote(satori);
      expect(env).toEqual({ GIT_TERMINAL_PROMPT: "0" });
      expect(knot.logins()).toBe(0);
    }).pipe(Effect.provide(forge(knot, knots.withBot)));
  });
});

describe("whose code a pull request is", () => {
  const branch = { repo: satori, branch: "topic" };

  /** Satori's pull request #2 after `rounds`, while the repository's own `topic` is at `tip`. */
  const read = (rounds: (knot: ReturnType<typeof knots.make>) => void) => {
    const knot = knots.make();
    knot.pushes(satori, "topic", sha("b"));
    knot.opens(2);
    rounds(knot);

    return Effect.gen(function* () {
      const [pull] = yield* (yield* Pulls).open(satori);
      const { refs } = yield* (yield* Hosting).remote(satori);

      return { pull, fetched: refs.filter((ref) => ref.includes("refs/pull/")) };
    }).pipe(Effect.provide(forge(knot)));
  };

  it.effect(
    "a collaborator's, from a branch of the repository, is at the branch's tip, which a push moves first",
    () =>
      Effect.gen(function* () {
        const { pull, fetched } = yield* read((knot) =>
          knot.submits(hauke, 2, { head: sha("a"), source: branch }),
        );

        expect(pull).toMatchObject({ head: "topic", sha: sha("b"), fork: false, offered: true });
        expect(fetched).toEqual([]);
      }),
  );

  it.effect("the owner's own account counts like a collaborator", () =>
    Effect.gen(function* () {
      const { pull } = yield* read((knot) =>
        knot.submits(org, 2, { head: sha("a"), source: branch }),
      );

      expect(pull).toMatchObject({ offered: true });
    }),
  );

  it.effect("a stranger's round on top of a collaborator's takes the pull request away", () =>
    Effect.gen(function* () {
      const { pull, fetched } = yield* read((knot) => {
        knot.submits(hauke, 2, { head: sha("a"), source: branch });
        knot.submits(stranger, 2, {
          head: sha("c"),
          source: { repo: fork, branch: "topic" },
          seconds: 61,
        });
      });

      expect(pull).toMatchObject({ sha: sha("c"), fork: true, offered: false });
      expect(fetched).toEqual([]);
    }),
  );

  it.effect("and does so too when it names the repository's own branch as its source", () =>
    Effect.gen(function* () {
      const { pull } = yield* read((knot) => {
        knot.submits(hauke, 2, { head: sha("a"), source: branch });
        knot.submits(stranger, 2, { head: sha("a"), source: branch, seconds: 61 });
      });

      expect(pull).toMatchObject({ offered: false });
    }),
  );

  it.effect.each(["before", "after"])(
    "a stranger's round of the same second, listed %s the collaborator's, does as well",
    (order) =>
      Effect.gen(function* () {
        const { pull } = yield* read((knot) => {
          const both = [
            () => knot.submits(hauke, 2, { head: sha("a"), source: branch }),
            () => knot.submits(stranger, 2, { head: sha("c") }),
          ];

          for (const submit of order === "after" ? both : both.toReversed()) submit();
        });

        expect(pull).toMatchObject({ offered: false });
      }),
  );

  it.effect("a collaborator's round on a stranger's pull request offers it", () =>
    Effect.gen(function* () {
      const { pull } = yield* read((knot) => {
        knot.submits(stranger, 2, { head: sha("c") });
        knot.submits(hauke, 2, { head: sha("a"), source: branch, seconds: 61 });
      });

      expect(pull).toMatchObject({ head: "topic", offered: true });
    }),
  );

  it.effect("without a source branch it is a fork's, and only a collaborator's is offered", () =>
    Effect.gen(function* () {
      const theirs = yield* read((knot) => knot.submits(stranger, 2, { head: sha("c") }));
      expect(theirs.pull).toMatchObject({ fork: true, offered: false });
      expect(theirs.fetched).toEqual([]);

      const ours = yield* read((knot) => knot.submits(hauke, 2, { head: sha("c") }));
      expect(ours.pull).toMatchObject({ head: "refs/pull/2/head", fork: true, offered: true });
      expect(ours.fetched).toEqual([`+${sha("c")}:refs/pull/2/head`]);
    }),
  );

  it.effect(
    "a fork's stays at its round, though its branch is named like one of the repository's",
    () =>
      Effect.gen(function* () {
        const source = { repo: fork, branch: "topic" };
        const theirs = yield* read((knot) => knot.submits(stranger, 2, { head: sha("c"), source }));
        expect(theirs.pull).toMatchObject({ sha: sha("c"), fork: true, offered: false });

        const ours = yield* read((knot) => knot.submits(hauke, 2, { head: sha("c"), source }));
        expect(ours.pull).toMatchObject({
          head: "refs/pull/2/head",
          sha: sha("c"),
          fork: true,
          offered: true,
        });
      }),
  );

  it.effect("one ticket Calder can't read hides no other", () =>
    Effect.gen(function* () {
      const { pull } = yield* read((knot) => {
        knot.submits(hauke, 2, { head: sha("a"), source: branch });
        knot.opens(3, { title: { $type: "a.new.markup" } });
        knot.submits(stranger, 3, { head: sha("c") });
      });

      expect(pull).toMatchObject({ number: 2, offered: true });
    }),
  );
});

describe("closed pull requests", () => {
  it.effect("keep the time they closed when a label moves their ticket afterwards", () => {
    const knot = knots.make();

    return Effect.gen(function* () {
      const pulls = yield* Pulls;
      const [before] = yield* pulls.closedSince(satori, 0);
      const versions = knot.answers.find((a) => a.method.endsWith("listRecordVersions"))!;
      versions.body.versions = [{ createdAt: "2026-12-22T00:00:00Z" }];
      expect(yield* pulls.closedSince(satori, 0)).toEqual([before]);
    }).pipe(Effect.provide(forge(knot)));
  });

  it.effect("cost no request when only strangers submitted rounds", () => {
    const knot = knots.make();
    knot.opens(2, { state: "closed" });
    knot.submits(stranger, 2, { head: sha("c") });

    return Effect.gen(function* () {
      const closings = yield* (yield* Pulls).closedSince(satori, 0);
      expect(closings.map(({ number }) => number)).toEqual([1]);
      expect(knot.asked.filter((a) => a.includes("listRecordVersions"))).toHaveLength(1);
    }).pipe(Effect.provide(forge(knot)));
  });
});

describe("comments of Calder's account", () => {
  it.effect("are edited in place, and posted anew once someone deleted one", () => {
    const knot = knots.make();

    return Effect.gen(function* () {
      const pulls = yield* Pulls;
      const id = yield* pulls.comment(satori, 1, "one", null);
      expect(yield* pulls.comment(satori, 1, "two", id)).toBe(id);
      expect(knot.comments).toHaveLength(1);
      expect(knot.comments[0]!.value).toMatchObject({
        subject: { uri: `at://${satori}/org.tangled.track.ticket/1` },
        body: { $type: "org.tangled.markup.markdown", text: "two" },
      });

      knot.comments.splice(0);
      const other = yield* pulls.comment(satori, 1, "three", id);
      expect(other).not.toBe(id);
      expect(knot.wrote).toEqual([
        "comment on #1: one",
        `edit of ${id}: two`,
        "comment on #1: three",
      ]);
      expect(knot.logins()).toBe(1);
    }).pipe(Effect.provide(forge(knot, knots.withBot)));
  });

  it.effect("sign in again once the session ended", () => {
    const knot = knots.make();

    return Effect.gen(function* () {
      const pulls = yield* Pulls;
      const id = yield* pulls.comment(satori, 1, "one", null);
      knot.expire();
      yield* pulls.comment(satori, 1, "two", id);
      expect(knot.wrote).toEqual(["comment on #1: one", `edit of ${id}: two`]);
      expect(knot.logins()).toBe(2);
    }).pipe(Effect.provide(forge(knot, knots.withBot)));
  });

  it.effect("are written again when the ticket or the comment changed since Calder read it", () => {
    const knot = knots.make();

    return Effect.gen(function* () {
      const pulls = yield* Pulls;
      knot.failing.set("com.atproto.repo.createRecord", "changed");
      const id = yield* pulls.comment(satori, 1, "one", null);
      knot.failing.set("com.atproto.repo.putRecord", "changed");
      yield* pulls.comment(satori, 1, "two", id);
      expect(knot.wrote).toEqual(["comment on #1: one", `edit of ${id}: two`]);
    }).pipe(Effect.provide(forge(knot, knots.withBot)));
  });

  it.effect("aren't posted twice when the knot took one without answering", () => {
    const knot = knots.make();
    knot.failing.set("com.atproto.repo.createRecord", "after");

    return Effect.gen(function* () {
      const exit = yield* Effect.exit((yield* Pulls).comment(satori, 1, "one", null));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(knot.wrote).toEqual(["comment on #1: one"]);
    }).pipe(Effect.provide(forge(knot, knots.withBot)));
  });
});

describe("a knot that can't answer", () => {
  it.effect("is asked again while it reads its repositories, and refused requests aren't", () => {
    const knot = knots.make();
    const manifest = knot.answers.find((a) => a.params.collection === "org.tangled.repo.manifest")!;
    const { status } = manifest;
    manifest.status = 503;

    return Effect.gen(function* () {
      const reading = yield* Effect.forkChild((yield* Knot.Knot).manifest(satori));
      yield* TestClock.adjust("500 millis");
      expect(knot.asked).toHaveLength(1);
      manifest.status = status;
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(reading)).toMatchObject({ name: "Satori" });
      expect(knot.asked).toHaveLength(2);

      manifest.status = 400;
      manifest.body = { error: "InvalidRequest" };
      const exit = yield* Effect.exit((yield* Knot.Knot).manifest(satori));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(knot.asked).toHaveLength(3);
    }).pipe(Effect.provide(forge(knot)));
  });
});

describe("both forges", () => {
  const unused = () => Effect.die(new Error("unused"));

  const gitea = Layer.succeed(Gitea)({
    status: unused,
    head: () => Effect.succeed("gitea's head"),
    comment: unused,
    repos: () => Effect.succeed([{ repo: "schnau/Satori", defaultBranch: "main" }]),
    repo: unused,
    hasFile: unused,
    pull: unused,
    mergePull: unused,
    openPulls: unused,
    closedPulls: unused,
  });

  const both = (knot: ReturnType<typeof knots.make>, options: Parameters<typeof config>[0]) =>
    Layer.fresh(
      Layer.mergeAll(Forges.hosting, Forges.pulls).pipe(
        Layer.provide([
          config({ owners: ["schnau"], ...options }),
          gitea,
          allSent,
          knot.client,
          unusedGit,
        ]),
      ),
    );

  it.effect("answer for their own repositories, one also while the other can't", () => {
    const knot = knots.make();

    return Effect.gen(function* () {
      const hosting = yield* Hosting;
      expect(yield* hosting.head("schnau/Satori", "main")).toBe("gitea's head");
      expect(yield* hosting.head(satori, "main")).toBe(main);
      knot.answers.splice(0);
      expect(yield* hosting.repos).toEqual([
        { repo: "schnau/Satori", name: "Satori", defaultBranch: "main" },
      ]);
    }).pipe(Effect.provide(both(knot, { tangled })));
  });

  it.effect(
    "know the address of either's repositories, also once a failed lookup is repeated",
    () => {
      const knot = knots.make();
      knot.directory.down = true;

      return Effect.gen(function* () {
        const hosting = yield* Hosting;
        yield* hosting.offered(satori);
        yield* TestClock.adjust("1 minute");
        expect(hosting.address("schnau/Satori")).toBe("schnau/Satori");
        expect(hosting.address(satori)).toBeUndefined();

        knot.directory.down = false;
        yield* TestClock.adjust("5 minutes");
        expect(hosting.address(satori)).toBe("schnau.dev/Satori");
      }).pipe(Effect.provide(both(knot, { tangled })));
    },
  );

  it.effect("are Gitea alone without a knot in the configuration", () => {
    const knot = knots.make();

    return Effect.gen(function* () {
      const hosting = yield* Hosting;
      expect(yield* hosting.repos).toHaveLength(1);
      expect(yield* hosting.offered(satori)).toBeUndefined();
      expect(knot.asked).toEqual([]);
    }).pipe(Effect.provide(both(knot, {})));
  });
});
