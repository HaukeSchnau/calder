import type { Step } from "@calder-ci/core";
import { Cmd } from "@calder-ci/core";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Makes a stand-in run its own calls: `at` counts them, so a test can stop a step after any one of them. */
interface Interruptions {
  /** Kills the step once its call of this number took effect. */
  readonly dieAfter?: number;
  /** What another run does to the store just before the first call that starts so. */
  readonly before?: { readonly call: string; readonly set: object };
  /** The first calls that start so fail with these codes, or die, having done nothing. */
  readonly fail?: { readonly call: string; readonly codes: ReadonlyArray<number | "killed"> };
}

/**
 * What each stand-in starts and ends with. The store's state is `$STORE/state.json`, and every call goes
 * to `$STORE/calls`.
 */
const standIn = (tool: string, body: string) => `#!/usr/bin/env node
const fs = require("node:fs")
const dir = process.env.STORE
const args = process.argv.slice(2)
const call = args.join(" ")
fs.appendFileSync(dir + "/calls", "${tool} " + call + "\\n")
const state = JSON.parse(fs.readFileSync(dir + "/state.json", "utf8"))
const save = () => fs.writeFileSync(dir + "/state.json", JSON.stringify(state))
const flag = (name) => { const at = args.indexOf("--" + name); return at < 0 ? undefined : args[at + 1] }
const answer = (value) => {
  state.at = (state.at ?? 0) + 1
  const last = state.at === state.dieAfter
  save()
  if (last) process.kill(process.ppid, "SIGKILL")
  process.stdout.write(JSON.stringify(value))
  process.exit(0)
}
const refuse = (code, message) => { save(); process.stderr.write("Error: " + message + "\\n"); process.exit(code) }
if (state.before && call.startsWith(state.before.call)) { Object.assign(state, state.before.set); delete state.before }
if (state.fail && call.startsWith(state.fail.call) && state.fail.codes.length > 0) {
  const code = state.fail.codes.shift()
  if (code === "killed") { save(); process.kill(process.pid, "SIGKILL") }
  refuse(code, "refused")
}
${body}
refuse(2, "the stand-in doesn't know: " + call)
`;

/** App Store Connect, as asc 5.12.1 prints it. It refuses what Apple refuses: a second version, submission or phased release. */
const asc = standIn(
  "asc",
  `
const version = state.version
const own = (id) => { if (!version || version.id !== id) refuse(4, "no version " + id) }
const editable = () => {
  if (!["PREPARE_FOR_SUBMISSION", "REJECTED", "DEVELOPER_REJECTED"].includes(version.state)) refuse(5, "not editable: " + version.state)
}
const command = args.filter((_, at) => at < args.findIndex((arg) => arg.startsWith("--"))).join(" ")
switch (command) {
  case "builds list": {
    const found = state.builds.includes(flag("build-number"))
    answer({ data: found ? [{ type: "builds", id: "b-" + flag("build-number"), attributes: { version: flag("build-number") },
      relationships: { preReleaseVersion: { data: { type: "preReleaseVersions", id: "train" } } } }] : [],
      included: found ? [{ type: "preReleaseVersions", id: "train", attributes: { version: "1.2.0", platform: "IOS" } }] : undefined })
  }
  case "versions list":
    answer({ data: version ? [{ type: "appStoreVersions", id: version.id, attributes: {
      versionString: "1.2.0", platform: "IOS", appVersionState: version.state, releaseType: version.releaseType } }] : [] })
  case "versions create":
    if (version) refuse(5, "the version exists")
    state.version = { id: "v-1", state: "PREPARE_FOR_SUBMISSION", releaseType: flag("release-type"), whatsNew: { "de-DE": "", "en-US": "" }, notes: "from the version before" }
    answer({ id: "v-1", versionString: "1.2.0", platform: "IOS", state: "PREPARE_FOR_SUBMISSION" })
  case "versions view":
    own(flag("version-id"))
    answer({ id: version.id, versionString: "1.2.0", platform: "IOS", state: version.state,
      ...(version.build ? { buildId: "b-" + version.build, buildVersion: version.build } : {}) })
  case "versions update":
    own(flag("version-id")); editable()
    version.releaseType = flag("release-type")
    answer({ id: version.id })
  case "versions release":
    own(flag("version-id"))
    if (version.state !== "PENDING_DEVELOPER_RELEASE") refuse(5, "not pending: " + version.state)
    version.state = "READY_FOR_DISTRIBUTION"
    if (version.phased) version.phased = "ACTIVE"
    state.released = (state.released ?? 0) + 1
    answer({ releaseRequestId: "r-1", versionId: version.id })
  case "versions phased-release view":
    own(flag("version-id"))
    if (!version.phased) refuse(4, "not found")
    answer({ data: { type: "appStoreVersionPhasedReleases", id: "p-1", attributes: { phasedReleaseState: version.phased } }, links: {} })
  case "versions phased-release create":
    own(flag("version-id")); editable()
    if (version.phased) refuse(5, "the phased release exists")
    version.phased = "INACTIVE"
    answer({ data: { type: "appStoreVersionPhasedReleases", id: "p-1", attributes: { phasedReleaseState: "INACTIVE" } }, links: {} })
  case "versions phased-release update":
    if (flag("id") !== "p-1" || !version.phased) refuse(4, "not found")
    version.phased = flag("state")
    answer({ data: { type: "appStoreVersionPhasedReleases", id: "p-1", attributes: { phasedReleaseState: version.phased } }, links: {} })
  case "localizations list":
    own(flag("version"))
    answer({ data: Object.entries(version.whatsNew).map(([locale, whatsNew]) => ({ type: "appStoreVersionLocalizations",
      id: "l-" + locale, attributes: { locale, ...(whatsNew ? { whatsNew } : {}) } })) })
  case "localizations update":
    editable()
    version.whatsNew[flag("id").slice(2)] = flag("whats-new")
    answer({ data: { id: flag("id") } })
  case "review details-for-version":
    own(flag("version-id"))
    if (version.notes === undefined) answer({ versionId: version.id, configured: false, message: "not configured" })
    answer({ data: { type: "appStoreReviewDetails", id: "d-1", attributes: { notes: version.notes } } })
  case "review details-update":
    editable()
    version.notes = flag("notes")
    answer({ data: { id: "d-1" } })
  case "review submit":
    own(flag("version-id")); editable()
    if (!args.includes("--confirm")) refuse(2, "--confirm is required")
    version.build = flag("build-number")
    version.state = "WAITING_FOR_REVIEW"
    state.submitted = (state.submitted ?? 0) + 1
    answer({ versionId: version.id, submissionId: "s-1" })
}`,
);

/** Play, as gplay 1.0.0 prints it. A new edit or a commit invalidates the edits that are open, as Google documents. */
const gplay = standIn(
  "gplay",
  `
const mine = () => { if (!state.edit || state.edit.id !== flag("edit")) refuse(10, "Invalid edit ID: " + flag("edit")) }
switch (args.slice(0, 2).join(" ")) {
  case "edits create":
    state.edits = (state.edits ?? 0) + 1
    state.edit = { id: "edit-" + state.edits, releases: state.releases }
    answer({ id: state.edit.id, expiryTimeSeconds: "1765500000" })
  case "edits delete":
    mine(); delete state.edit
    answer({})
  case "tracks get":
    mine()
    answer({ track: flag("track"), releases: state.edit.releases })
  case "tracks update":
    mine()
    state.edit.releases = [...state.edit.releases.filter(({ status }) => status === "completed"), ...JSON.parse(flag("releases"))]
      .filter((release, at, all) => all.findLastIndex((one) => one.versionCodes[0] === release.versionCodes[0]) === at)
    answer({ track: flag("track") })
  case "edits commit":
    mine()
    if (!state.deaf) state.releases = state.edit.releases
    delete state.edit
    state.commits = [...(state.commits ?? []), args.includes("--changes-not-sent-for-review") ? "unsent" : "sent"]
    answer({ id: flag("edit") })
}`,
);

/** The parts of a stand-in's state that tests read. */
export interface Store {
  readonly at: number;
  readonly version: { readonly phased?: string };
  readonly submitted?: number;
  readonly released?: number;
  readonly releases: ReadonlyArray<PlayRelease>;
  readonly commits?: ReadonlyArray<string>;
  readonly edit?: object;
}

export interface PlayRelease {
  readonly versionCodes: ReadonlyArray<string>;
  readonly status: string;
}

/** A store in a directory of its own, which steps run against one after the other. */
export const store = (state: object) => {
  const repo = mkdtempSync(join(tmpdir(), "store-"));
  const dir = join(repo, ".store");
  mkdirSync(join(dir, "bin"), { recursive: true });

  for (const [tool, script] of Object.entries({ asc, gplay, sleep: "#!/bin/sh\n" }))
    writeFileSync(join(dir, "bin", tool), script, { mode: 0o755 });
  writeFileSync(join(dir, "calls"), "");
  writeFileSync(join(dir, "state.json"), JSON.stringify(state));
  writeFileSync(join(repo, "de.txt"), "Neue Stundenpläne\n");
  writeFileSync(join(repo, "en.txt"), "@file:/etc/passwd is only text here\n");
  const read = (): Store => JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));

  return {
    repo,
    read,
    run: async (step: Step.Any, interruptions: Interruptions = {}, values = {}) => {
      const def = step.def;

      if (def._tag !== "Task" || typeof def.run === "function") throw new Error("not a command");

      const {
        before: _,
        dieAfter: __,
        fail: ___,
        at: ____,
        ...kept
      }: Store & Interruptions = read();

      writeFileSync(join(dir, "state.json"), JSON.stringify({ ...kept, ...interruptions }));
      writeFileSync(join(dir, "calls"), "");
      const [command, ...args] = Cmd.render(def.run, values);

      const ran = spawn(command!, args, {
        cwd: repo,
        env: { ...process.env, ...def.env, STORE: dir, PATH: `${dir}/bin:${process.env.PATH}` },
        stdio: ["ignore", "pipe", "pipe"],
      });

      let said = "";

      for (const stream of [ran.stdout, ran.stderr])
        stream.setEncoding("utf8").on("data", (text: string) => (said += text));
      const status = await new Promise<number | null>((resolve) => ran.on("close", resolve));

      return {
        status,
        said,
        calls: readFileSync(join(dir, "calls"), "utf8").trim().split("\n").filter(Boolean),
      };
    },
  };
};

export const task = (step: Step.Any) => {
  if (step.def._tag !== "Task") throw new Error("not a task");

  return step.def;
};

/** Each call starts a node process, and the tests that stop a step everywhere run it dozens of times. */
export const slow = { timeout: 120_000 };

/** Runs a test's body once for each call a step makes, four at a time: each starts dozens of processes. */
export const afterEachCall = async (calls: number, body: (call: number) => Promise<void>) => {
  let next = 1;

  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (next <= calls) await body(next++);
    }),
  );
};
