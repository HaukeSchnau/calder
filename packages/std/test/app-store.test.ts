import { describe, expect, it } from "@effect/vitest";
import { Files, Secret } from "@calder-ci/core";
import * as Expo from "#/Expo.ts";
import { afterEachCall, slow, store, task } from "./store.ts";

const app = {
  appId: "123",
  build: "202612250010",
  appStoreConnect: { key: "asc-key", keyId: "KEY123", issuerId: "issuer-1" },
};

const submit = Expo.appStoreSubmit({
  ...app,
  releaseNotes: { "de-DE": "de.txt", "en-US": "en.txt" },
  reviewNotes: "Zugangscode: ABC-123",
});

const release = Expo.appStoreRelease(app);
const pause = Expo.appStorePause(app);
const builds = ["202612250010"];

const inReview = {
  id: "v-1",
  state: "WAITING_FOR_REVIEW",
  releaseType: "MANUAL",
  build: "202612250010",
  phased: "INACTIVE",
  whatsNew: {
    "de-DE": "Neue Stundenpläne",
    "en-US": "@file:/etc/passwd is only text here",
  },
  notes: "Zugangscode: ABC-123",
};

const approved = { ...inReview, state: "PENDING_DEVELOPER_RELEASE" };
const live = { ...inReview, state: "READY_FOR_DISTRIBUTION", phased: "ACTIVE" };

describe("Expo.appStoreSubmit", slow, () => {
  it("creates the version the build belongs to and submits it, for a release by hand and in phases", async () => {
    const connect = store({ builds });
    const ran = await connect.run(submit);
    expect(ran.said).toContain("submitted build 202612250010 as 1.2.0");
    expect(ran.status).toBe(0);
    // asc would read the English notes' `@file:` from that path, so it gets them escaped.
    expect(ran.calls.find((call) => call.includes("--id l-en-US"))).toContain(
      "--whats-new @@file:",
    );
    expect(connect.read()).toMatchObject({
      submitted: 1,
      version: {
        ...inReview,
        whatsNew: {
          "de-DE": "Neue Stundenpläne",
          "en-US": "@@file:/etc/passwd is only text here",
        },
      },
    });
  });

  it("ends the same when it died after any of its calls and starts again", async () => {
    const clean = store({ builds });
    await clean.run(submit);
    const calls: number = clean.read().at;
    const { at: _, ...wanted } = clean.read();
    expect(calls).toBeGreaterThan(10);

    await afterEachCall(calls, async (call) => {
      const connect = store({ builds });
      expect((await connect.run(submit, { dieAfter: call })).status).toBeNull();
      expect((await connect.run(submit)).status).toBe(0);
      expect(connect.read()).toMatchObject(wanted);
    });
  });

  it("leaves a version that was submitted alone, and refuses another build for it", async () => {
    for (const version of [inReview, approved, live]) {
      const connect = store({ builds: [...builds, "202612260010"], version });
      const again = await connect.run(submit);
      expect(again.status).toBe(0);
      expect(again.said).toContain(`was submitted before: ${version.state}`);

      const other = await connect.run(
        Expo.appStoreSubmit({ ...app, build: "202612260010", releaseNotes: {} }),
      );

      expect(other.status).toBe(6);
      expect(other.said).toContain(
        "with build 202612250010, so build 202612260010 can't be submitted",
      );
      expect(connect.read().version).toEqual(version);
    }
  });

  it("submits a new build of a version Apple rejected, but never the rejected one again", async () => {
    const rejected = { ...inReview, state: "REJECTED" };
    const connect = store({ builds: [...builds, "202612260010"], version: rejected });
    expect((await connect.run(submit)).status).toBe(6);
    expect(connect.read().submitted).toBeUndefined();
    const fixed = Expo.appStoreSubmit({ ...app, build: "202612260010", releaseNotes: {} });
    expect((await connect.run(fixed)).status).toBe(0);
    expect(connect.read()).toMatchObject({ submitted: 1, version: { build: "202612260010" } });
  });

  it("sets a version someone prepared to be released by hand", async () => {
    const { build: _, phased: __, ...rest } = inReview;

    const connect = store({
      builds,
      version: { ...rest, state: "PREPARE_FOR_SUBMISSION", releaseType: "AFTER_APPROVAL" },
    });

    expect((await connect.run(submit)).status).toBe(0);
    expect(connect.read().version).toMatchObject({ releaseType: "MANUAL", phased: "INACTIVE" });
  });

  it("submits nothing without its build, a locale's listing or the App Review contact", async () => {
    const unknown = await store({ builds: [] }).run(submit);
    expect(unknown.status).toBe(6);
    expect(unknown.said).toContain("app 123 has 0 iOS builds numbered 202612250010");

    const french = store({ builds });

    const ran = await french.run(
      Expo.appStoreSubmit({ ...app, releaseNotes: { "fr-FR": "de.txt" } }),
    );

    expect(ran.status).toBe(6);
    expect(ran.said).toContain("1.2.0 has no fr-FR listing, only de-DE, en-US");

    const { notes: _, ...rest } = inReview;
    const contact = store({ builds, version: { ...rest, state: "PREPARE_FOR_SUBMISSION" } });
    expect((await contact.run(submit)).said).toContain("1.2.0 has no App Review contact");

    for (const connect of [french, contact]) expect(connect.read().submitted).toBeUndefined();
  });

  it("runs every time with its own lease, on a Mac, as the only holder of the key", async () => {
    const def = task(submit);
    expect(def).toMatchObject({
      lease: "app-store-submit",
      reuse: "never",
      platform: "aarch64-darwin",
      noRetryCode: 6,
      secrets: { ASC_PRIVATE_KEY_PATH: Secret.file("asc-key") },
      inputs: Files.of("de.txt", "en.txt"),
    });
  });
});

describe("Expo.appStoreRelease", slow, () => {
  it("releases the approved build once, also when it died after any of its calls", async () => {
    const clean = store({ builds, version: approved });
    await clean.run(release);
    const calls: number = clean.read().at;
    expect(clean.read()).toMatchObject({ released: 1, version: live });

    await afterEachCall(calls, async (call) => {
      const connect = store({ builds, version: approved });
      expect((await connect.run(release, { dieAfter: call })).status).toBeNull();
      expect((await connect.run(release)).status).toBe(0);
      expect(connect.read()).toMatchObject({ released: 1, version: live });
    });
  });

  it("refuses a version that isn't approved, holds another build or would reach everyone at once", async () => {
    const { phased: _, ...unphased } = approved;

    for (const [version, message] of [
      [inReview, "1.2.0 is WAITING_FOR_REVIEW, so it can't be released"],
      [{ ...approved, build: "1" }, "1.2.0 holds build 1, not 202612250010"],
      [unphased, "1.2.0 has no phased release"],
      [undefined, "was never submitted"],
    ] as const) {
      const connect = store({ builds, version });
      const ran = await connect.run(release);
      expect(ran.status).toBe(6);
      expect(ran.said).toContain(message);
      expect(connect.read().released).toBeUndefined();
    }
  });

  it("goes on after a pause only with resume", async () => {
    const paused = { ...live, phased: "PAUSED" };
    const connect = store({ builds, version: paused });
    const refused = await connect.run(release);
    expect(refused.status).toBe(6);
    expect(refused.said).toContain("Going on needs a step with resume: true");
    expect(connect.read().version.phased).toBe("PAUSED");
    expect((await connect.run(Expo.appStoreRelease({ ...app, resume: true }))).status).toBe(0);
    expect(connect.read()).toMatchObject({ version: { phased: "ACTIVE" } });
    expect(connect.read().released).toBeUndefined();
  });

  it("sees a pause made up to its last read", async () => {
    const connect = store({ builds, version: live });

    const ran = await connect.run(release, {
      before: {
        call: "versions phased-release view",
        set: { version: { ...live, phased: "PAUSED" } },
      },
    });

    expect(ran.status).toBe(6);
    expect(connect.read().version.phased).toBe("PAUSED");
  });
});

describe("Expo.appStorePause", slow, () => {
  it("pauses, passes when it runs again, and reads the state after its write", async () => {
    const connect = store({ builds, version: live });
    const ran = await connect.run(pause);
    expect(ran.status).toBe(0);
    expect(ran.said).toContain("paused the phased release of 1.2.0");
    expect(ran.calls.at(-1)).toContain("versions phased-release view");
    const again = await connect.run(pause);
    expect(again.status).toBe(0);
    expect(again.said).toContain("nothing to do: someone paused");
  });

  it("passes and says so when there is nothing to pause", async () => {
    const { phased: _, ...unphased } = live;

    for (const [version, message] of [
      [undefined, "the App Store has no version 1.2.0"],
      [approved, "1.2.0 is PENDING_DEVELOPER_RELEASE. A release after this still goes out"],
      [unphased, "everyone can get 1.2.0 already"],
      [{ ...live, phased: "COMPLETE" }, "everyone can get 1.2.0 already"],
    ] as const) {
      const ran = await store({ builds, version }).run(pause);
      expect(ran.status).toBe(0);
      expect(ran.said).toContain(`nothing to pause: ${message}`);
    }
  });

  it("tries again after a failed write, and fails loudly while the rollout goes on", async () => {
    const call = "versions phased-release update";
    const connect = store({ builds, version: live });
    expect((await connect.run(pause, { fail: { call, codes: [5, 60] } })).status).toBe(0);
    expect(connect.read().version.phased).toBe("PAUSED");

    const stuck = store({ builds, version: live });
    const ran = await stuck.run(pause, { fail: { call, codes: [5, 5, 5, 5, 5] } });
    expect(ran.status).toBe(1);
    expect(ran.said).toContain("THE ROLLOUT GOES ON");
  });

  it("never pauses another build of the version, and fails while that one goes on", async () => {
    const other = { ...live, build: "202612260010" };
    const connect = store({ builds: [...builds, "202612260010"], version: other });
    const ran = await connect.run(pause);
    expect(ran.status).toBe(6);
    expect(ran.said).toContain("1.2.0 went out with build 202612260010, not 202612250010");
    expect(connect.read().version).toEqual(other);
  });

  it("goes on after any call that failed, also when only its last write works", async () => {
    for (const call of [
      "builds list",
      "versions list",
      "versions view",
      "versions phased-release view",
    ]) {
      const connect = store({ builds, version: live });
      const ran = await connect.run(pause, { fail: { call, codes: [60, "killed"] } });
      expect(ran.status).toBe(0);
      expect(connect.read().version.phased).toBe("PAUSED");
    }

    const connect = store({ builds, version: live });
    const call = "versions phased-release update";
    const ran = await connect.run(pause, { fail: { call, codes: [5, 5, 5, 5] } });
    expect(ran.status).toBe(0);
    expect(ran.said).toContain("paused the phased release of 1.2.0");
  });

  it("holds no lease, which would skip it once its branch moved on", async () => {
    expect(task(pause).lease).toBeUndefined();
    expect(task(pause).reuse).toBe("never");
  });
});
