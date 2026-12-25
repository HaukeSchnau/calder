import { describe, expect, it } from "@effect/vitest";
import { cmd, Files, Secret, Task } from "@calder-ci/core";
import * as Schema from "effect/Schema";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import * as Expo from "#/Expo.ts";
import { afterEachCall, type PlayRelease, slow, store, task } from "./store.ts";

const play = {
  package: "dev.example.hop",
  versionCode: 101,
  track: "production",
  serviceAccount: "play",
};

const old = { name: "100", versionCodes: ["100"], status: "completed" };
const staged = { name: "101", versionCodes: ["101"], status: "inProgress", userFraction: 0.2 };
const halted = { ...staged, status: "halted" };
const full = { name: "101", versionCodes: ["101"], status: "completed" };
const promote = Expo.playPromote({ ...play, rollout: 0.2 });
const widen = Expo.playPromote({ ...play, rollout: 0.5 });
const halt = Expo.playHalt(play);

const of = (releases: ReadonlyArray<PlayRelease>, code: string) =>
  releases.find((one) => one.versionCodes[0] === code);

describe("Expo.playPromote", slow, () => {
  it("releases the build it names to a share of users, with its notes", async () => {
    const track = store({ releases: [old] });
    const noted = Expo.playPromote({ ...play, rollout: 0.2, releaseNotes: { "de-DE": "de.txt" } });
    const ran = await track.run(noted);
    expect(ran.status).toBe(0);

    expect(of(track.read().releases, "101")).toEqual({
      versionCodes: ["101"],
      status: "inProgress",
      userFraction: 0.2,
      releaseNotes: [{ language: "de-DE", text: "Neue Stundenpläne" }],
    });

    expect(track.read().commits).toEqual(["sent"]);
    expect(task(noted).inputs).toEqual(Files.of("de.txt"));
  });

  it("rolls a draft out, widens a rollout and completes it, keeping what the release holds", async () => {
    const targeted = { ...staged, status: "draft", countryTargeting: { countries: ["DE"] } };
    const track = store({ releases: [old, targeted] });
    expect((await track.run(promote)).status).toBe(0);
    expect((await track.run(widen)).status).toBe(0);
    expect(of(track.read().releases, "101")).toEqual({
      ...staged,
      userFraction: 0.5,
      countryTargeting: { countries: ["DE"] },
    });
    const everyone = Expo.playPromote({ ...play, changesNotSentForReview: true });
    expect((await track.run(everyone)).status).toBe(0);
    expect(of(track.read().releases, "101")).toEqual(full);
    expect(track.read().commits).toEqual(["sent", "sent", "unsent"]);
  });

  it("ends the same when it died after any of its calls, and never narrows or repeats a rollout", async () => {
    const clean = store({ releases: [old] });
    await clean.run(promote);
    const calls: number = clean.read().at;

    await afterEachCall(calls, async (call) => {
      const track = store({ releases: [old] });
      expect((await track.run(promote, { dieAfter: call })).status).toBeNull();
      expect((await track.run(promote)).status).toBe(0);
      expect(track.read().releases).toEqual(clean.read().releases);
      expect(track.read().commits).toEqual(["sent"]);
    });

    for (const release of [{ ...staged, userFraction: 0.5 }, full]) {
      const track = store({ releases: [release] });
      expect((await track.run(promote)).status).toBe(0);
      expect(track.read().releases).toEqual([release]);
      expect(track.read().commits).toBeUndefined();
    }
  });

  it("refuses a halted track without resume, and a build older than the track's", async () => {
    for (const release of [halted, { ...halted, versionCodes: ["100"] }]) {
      const track = store({ releases: [release] });
      const ran = await track.run(widen);
      expect(ran.status).toBe(6);
      expect(ran.said).toContain("is halted. Going on needs a step with resume: true");
      expect(track.read().commits).toBeUndefined();
      expect(
        (await track.run(Expo.playPromote({ ...play, rollout: 0.5, resume: true }))).status,
      ).toBe(0);
      expect(of(track.read().releases, "101")).toMatchObject({
        status: "inProgress",
        userFraction: 0.5,
      });
    }

    const narrower = store({ releases: [halted] });
    expect(
      (await narrower.run(Expo.playPromote({ ...play, rollout: 0.1, resume: true }))).said,
    ).toContain("was halted at 0.2");

    const newer = store({ releases: [{ ...staged, versionCodes: ["102"] }] });
    const ran = await newer.run(Expo.playPromote({ ...play, resume: true }));
    expect(ran.status).toBe(6);
    expect(ran.said).toContain("production has the newer build 102");
  });

  it("loses to a halt that commits between its read and its write or commit", async () => {
    for (const call of ["tracks update", "edits commit"]) {
      const track = store({ releases: [old, staged] });

      // The halt's commit leaves the promotion's edit invalid.
      const ran = await track.run(widen, {
        before: { call, set: { releases: [old, halted], edit: null } },
      });

      expect(ran.status).toBe(6);
      expect(ran.said).toContain("trying once more");
      expect(ran.said).toContain("is halted");
      expect(track.read().releases).toEqual([old, halted]);
      expect(track.read().commits).toBeUndefined();
    }
  });

  it("tries once more when another edit replaced its own, and not when the Console refuses", async () => {
    const call = "edits commit";
    const replaced = store({ releases: [old] });
    expect((await replaced.run(promote, { fail: { call, codes: [10] } })).status).toBe(0);
    const twice = store({ releases: [old] });
    expect((await twice.run(promote, { fail: { call, codes: [10, 10] } })).status).toBe(10);
    const refused = store({ releases: [old] });
    const ran = await refused.run(promote, { fail: { call, codes: [6] } });
    expect(ran.status).toBe(6);
    expect(ran.calls.filter((one) => one.startsWith("gplay edits commit"))).toHaveLength(1);
    expect(refused.read().edit).toBeUndefined();
  });

  it("commits nothing when writing the track was killed", async () => {
    const track = store({ releases: [old] });
    const fail = { call: "tracks update", codes: ["killed", "killed"] } as const;
    expect((await track.run(promote, { fail })).status).toBe(1);
    expect(track.read().releases).toEqual([old]);
    expect(track.read().commits).toBeUndefined();
  });

  it("takes the versionCode from a step, and refuses one that isn't a number", async () => {
    const chosen = Task.make("version-code", {
      run: cmd`true`,
      value: { path: "code.json", schema: Schema.String },
    });

    const step = Expo.playPromote({ ...play, versionCode: chosen });
    const track = store({ releases: [old] });
    const bad = await track.run(step, {}, { "version-code": "latest" });
    expect(bad.said).toContain('the versionCode is "latest", not a number');
    expect(bad.calls).toEqual([]);
    expect((await track.run(step, {}, { "version-code": "101" })).status).toBe(0);
    expect(of(track.read().releases, "101")?.status).toBe("completed");
  });

  it("refuses notes Play doesn't take before it opens an edit", async () => {
    const track = store({ releases: [old] });
    writeFileSync(join(track.repo, "long.txt"), "ä".repeat(501));

    const ran = await track.run(
      Expo.playPromote({ ...play, releaseNotes: { "de-DE": "long.txt" } }),
    );

    expect(ran.status).toBe(6);
    expect(ran.said).toContain(
      "the release notes for de-DE have 501 characters; Play takes 1 to 500",
    );
    expect(ran.calls).toEqual([]);
  });

  it("refuses a rollout outside (0, 1] where the pipeline defines it", async () => {
    for (const rollout of [0, 1.5, Number.NaN])
      expect(() => Expo.playPromote({ ...play, rollout })).toThrow(
        `play-production: rollout ${rollout} is not above 0 and at most 1`,
      );
  });

  it("runs every time on an agent with gplay, holding a lease named after it", async () => {
    expect(promote.name).toBe("play-production");
    expect(task(promote)).toMatchObject({
      lease: "play-production",
      reuse: "never",
      platform: "x86_64-linux",
      offload: "always",
      noRetryCode: 6,
      secrets: { GPLAY_SERVICE_ACCOUNT_JSON: Secret.file("play") },
    });
    expect(task(Expo.playPromote({ ...play, name: "play-go" })).lease).toBe("play-go");
  });
});

describe("Expo.playHalt", slow, () => {
  it("halts a staged or finished rollout, reads the track after its commit, and passes again", async () => {
    for (const release of [staged, full]) {
      const track = store({ releases: [old, release] });
      const ran = await track.run(halt);
      expect(ran.status).toBe(0);
      expect(ran.said).toContain("halted 101 on production");
      expect(of(track.read().releases, "101")).toEqual({ ...release, status: "halted" });
      const commit = ran.calls.findIndex((call) => call.startsWith("gplay edits commit"));
      expect(ran.calls.slice(commit).some((call) => call.startsWith("gplay tracks get"))).toBe(
        true,
      );
      const again = await track.run(halt);
      expect(again.status).toBe(0);
      expect(again.said).toContain("nothing to do: someone halted 101");
      expect(track.read().commits).toHaveLength(1);
    }
  });

  it("passes and says so when there is nothing to halt, but not while another build rolls out", async () => {
    const none = await store({ releases: [old] }).run(halt);
    expect(none.status).toBe(0);
    expect(none.said).toContain("nothing to halt: production has no release of 101");
    const draft = await store({ releases: [old, { ...staged, status: "draft" }] }).run(halt);
    expect(draft.status).toBe(0);
    expect(draft.said).toContain("101 is a draft. A release after this still goes out");
    const other = await store({ releases: [old, { ...staged, versionCodes: ["102"] }] }).run(halt);
    expect(other.status).toBe(1);
    expect(other.said).toContain("THE ROLLOUT GOES ON: 102 is rolling out on production, not 101");
  });

  it("wins over a promotion that replaces its edits or commits before it", async () => {
    const track = store({ releases: [old, staged] });

    const ran = await track.run(halt, {
      before: {
        call: "edits commit",
        set: { releases: [old, { ...staged, userFraction: 0.5 }], edit: null },
      },
      fail: { call: "tracks update", codes: [10] },
    });

    expect(ran.status).toBe(0);
    expect(of(track.read().releases, "101")).toEqual({ ...halted, userFraction: 0.5 });
  });

  it("fails loudly while the rollout goes on", async () => {
    const failing = await store({ releases: [staged] }).run(halt, {
      fail: { call: "edits commit", codes: [10, 10, 10, 10, 10] },
    });

    // Play takes each commit, and the track stays as it was.
    const deaf = await store({ releases: [staged], deaf: true }).run(halt);

    for (const ran of [failing, deaf]) {
      expect(ran.status).toBe(1);
      expect(ran.said).toContain("THE ROLLOUT GOES ON: 101 on production is inProgress");
    }

    const refused = await store({ releases: [staged] }).run(halt, {
      fail: { call: "edits commit", codes: [6] },
    });

    expect(refused.status).toBe(6);
    expect(refused.said).toContain("Halt 101 in the Play Console");
  });

  it("never halts the build that users get beside a newer rollout", async () => {
    const fallback = Expo.playHalt({ ...play, versionCode: 100 });

    for (const [release, status, message] of [
      [staged, 1, "THE ROLLOUT GOES ON: 101 is rolling out on production, not 100"],
      [halted, 6, "Play cannot halt 100, which users get since 101 was halted"],
    ] as const) {
      const track = store({ releases: [old, release] });
      const ran = await track.run(fallback);
      expect(ran.status).toBe(status);
      expect(ran.said).toContain(message);
      expect(track.read().releases).toEqual([old, release]);
    }
  });

  it("goes on after any call that failed, also when only its last commit works", async () => {
    for (const [call, codes] of [
      ["edits create", [63, "killed"]],
      ["tracks get", [63, "killed"]],
      ["tracks update", [63, "killed"]],
      ["edits commit", [10, 10, 10, 10]],
    ] as const) {
      const track = store({ releases: [old, staged] });
      const ran = await track.run(halt, { fail: { call, codes } });
      expect(ran.status).toBe(0);
      expect(ran.said).toContain("halted 101 on production");
      expect(of(track.read().releases, "101")).toEqual(halted);
    }
  });

  it("holds no lease, which would skip it once its branch moved on", async () => {
    expect(halt.name).toBe("play-production-halt");
    expect(task(halt).lease).toBeUndefined();
    expect(task(halt).reuse).toBe("never");
  });
});
