import { cmd, Files, type Flake, Secret, type Step, Task } from "@calder-ci/core";
import { strict } from "@calder-ci/core/Options";
import type { ReleaseNotes } from "./AppStore.ts";

/**
 * What happens to a Play build after its upload: the rollout and the stop. `Expo` exports these steps,
 * whose build is `Expo.playBuild`'s. Each reads the track in the edit it writes. Play invalidates every
 * open edit of an app once another one is committed, so a commit never overwrites a change it hasn't seen.
 */

/**
 * gplay's own code for a commit that Play refuses for the app's review state, and these scripts' for any
 * other state only a person may change.
 */
const needsPerson = 6;

/** The most characters Play takes for one locale's release notes. */
const notesLimit = 500;

/**
 * `readNotes(files)` gives Play's release notes from the files by locale as JSON. It has no single quotes,
 * which bash quotes it in.
 */
const readNotes = `const readNotes = (files) => {
  const { readFileSync } = require("node:fs")
  const notes = Object.entries(JSON.parse(files))
    .map(([language, path]) => ({ language, text: readFileSync(path, "utf8").trim() }))
  for (const { language, text } of notes) {
    const length = [...text].length
    if (length > 0 && length <= ${notesLimit}) continue
    console.error("the release notes for " + language + " have " + length + " characters; Play takes 1 to ${notesLimit}")
    process.exit(${needsPerson})
  }
  return notes
}`;

/** `node -e <script> <files by locale as JSON>` prints Play's release notes. */
export const playNotesScript = `${readNotes}
console.log(JSON.stringify(readNotes(process.argv[1])))`;

/** What is wrong with a rollout, if anything. */
export const rolloutProblem = (rollout: number) =>
  rollout > 0 && rollout <= 1 ? undefined : `rollout ${rollout} is not above 0 and at most 1`;

export interface PlayStoreOptions {
  /** The agent's platform, x86_64 Linux by default, whose host provides `gplay`. */
  readonly platform?: Step.Platform;
  /** The dev shell with node. Without one the step runs with the host's PATH. */
  readonly shell?: Flake.FlakeRef<"devShells">;
  /** The step's name. Each function has its own default. */
  readonly name?: string;
  readonly after?: ReadonlyArray<Step.Any>;
  /** The app's package, its Expo config's `android.package`. */
  readonly package: string;
  /** The build, by its versionCode: a number, or a step whose value is one, such as `Expo.playBuild`. */
  readonly versionCode: number | Step.Step<string | number, any, any, any, any>;
  /** The track, such as `production`. */
  readonly track: string;
  /** The project's secret with the JSON key of a Play Console service account that may release. */
  readonly serviceAccount: string;
}

export interface PlayPromoteOptions extends PlayStoreOptions {
  /** The share of users who get it, above 0 and at most 1. Below 1 it is a staged rollout. 1 by default. */
  readonly rollout?: number;
  /** What's new, by locale. Without it the release keeps the notes it has on the track. */
  readonly releaseNotes?: ReleaseNotes;
  /** As `Expo.playInternal`'s: commits without sending the app's queued changes to Google's review. */
  readonly changesNotSentForReview?: boolean;
  /** Releases on a track whose rollout someone halted, which the step refuses otherwise. */
  readonly resume?: boolean;
}

const known = {
  platform: true,
  shell: true,
  name: true,
  after: true,
  package: true,
  versionCode: true,
  track: true,
  serviceAccount: true,
} as const;

/** `node -e` gets the package, the track and the versionCode first. gplay prints its own errors. */
const common = `
const { spawnSync } = require("node:child_process")
const [app, track, code, ...rest] = process.argv.slice(1)
if (!/^[0-9]+$/.test(code)) {
  console.error("the versionCode is " + JSON.stringify(code) + ", not a number")
  process.exit(${needsPerson})
}
const gplay = (args, quiet) => {
  const ran = spawnSync("gplay", args, { encoding: "utf8", stdio: ["ignore", "pipe", quiet ? "ignore" : "inherit"] })
  if (ran.error) throw ran.error
  // A call that a signal ended has no status, and it failed.
  return { status: ran.status === null ? 1 : ran.status, stdout: ran.stdout }
}
let edit
const inEdit = (...args) => gplay([...args, "--package", app, "--edit", edit])
const open = () => {
  const ran = gplay(["edits", "create", "--package", app, "--output", "json"])
  edit = ran.status === 0 ? JSON.parse(ran.stdout).id : undefined
  return edit !== undefined
}
// Best effort: an edit that another commit replaced is gone already.
const drop = () => {
  if (edit !== undefined) gplay(["edits", "delete", "--package", app, "--edit", edit, "--confirm"], true)
  edit = undefined
}
const end = (status, message) => {
  drop()
  if (status === 0) console.log(message)
  else console.error(message)
  process.exit(status)
}
const holds = (release) => (release.versionCodes || []).map(String).includes(code)
const codes = (release) => (release.versionCodes || []).join(", ")
const share = (release) => (release.status === "completed" ? 1 : release.userFraction || 0)
const write = (release) => inEdit("tracks", "update", "--track", track, "--releases", JSON.stringify([release])).status
`;

/**
 * `rest` holds the share, the notes' files as JSON, and `resume` and `unsent` or nothing. An attempt that
 * failed for another reason than the Console's review state tries once more, and reads the track again.
 */
const promoteScript = `${common}
${readNotes}
const [rollout, files, resume, unsent] = rest
const wanted = Number(rollout)
const notes = readNotes(files)
const attempt = () => {
  if (!open()) return 1
  const read = inEdit("tracks", "get", "--track", track)
  if (read.status !== 0) return read.status
  const releases = JSON.parse(read.stdout).releases || []
  const newer = releases.find((release) =>
    release.status !== "draft" && !holds(release) && (release.versionCodes || []).some((other) => Number(other) > Number(code)))
  if (newer !== undefined) end(${needsPerson}, track + " has the newer build " + codes(newer) + ", which releasing " + code + " would replace")
  const halted = releases.find(({ status }) => status === "halted")
  if (halted !== undefined && resume !== "resume")
    end(${needsPerson}, "the rollout of " + codes(halted) + " on " + track + " is halted. Going on needs a step with resume: true")
  const current = releases.find(holds) || { versionCodes: [code] }
  const now = share(current)
  if (current.status === "halted" && wanted < now)
    end(${needsPerson}, code + " was halted at " + now + " of users, and Play takes no smaller share than that")
  if (current.status !== "halted" && current.status !== "draft" && now >= wanted)
    end(0, code + " is out to " + now + " of users on " + track + " already, so nothing changed")
  const { userFraction, countryTargeting, ...kept } = current
  const release = {
    ...kept,
    ...(notes.length === 0 ? {} : { releaseNotes: notes }),
    ...(wanted === 1
      ? { status: "completed" }
      : { status: "inProgress", userFraction: wanted, ...(countryTargeting === undefined ? {} : { countryTargeting }) }),
  }
  console.log("releasing " + code + " of " + app + " to " + wanted + " of users on " + track)
  return write(release) || inEdit("edits", "commit", ...(unsent === "unsent" ? ["--changes-not-sent-for-review"] : [])).status
}
let status = attempt()
if (status !== 0) drop()
if (status !== 0 && status !== ${needsPerson}) {
  console.error("trying once more, since another edit of " + app + " may have replaced this one")
  status = attempt()
  if (status !== 0) drop()
}
process.exit(status)`;

/**
 * Halts and reads the track again until it shows the rollout halted. It tries more often than a promotion
 * does, whose edits can replace this one's. The last round only reads.
 */
const haltScript = `${common}
let wrote = false
let seen = "unknown, since gplay failed"
for (let tries = 0; tries <= 5; tries++) {
  if (tries > 0) spawnSync("sleep", ["5"])
  drop()
  if (!open()) continue
  const read = inEdit("tracks", "get", "--track", track)
  if (read.status !== 0) continue
  const releases = JSON.parse(read.stdout).releases || []
  const release = releases.find(holds)
  const other = releases.find((one) => one !== release && one.status === "inProgress")
  if (other !== undefined)
    end(1, "THE ROLLOUT GOES ON: " + codes(other) + " is rolling out on " + track + ", not " + code + ". Halt that one, by its versionCode")
  if (release === undefined) end(0, "nothing to halt: " + track + " has no release of " + code)
  if (release.status === "draft") end(0, "nothing to halt: " + code + " is a draft. A release after this still goes out")
  if (release.status === "halted")
    end(0, wrote ? "halted " + code + " on " + track : "nothing to do: someone halted " + code + " on " + track)
  const halted = releases.find(({ status }) => status === "halted")
  if (halted !== undefined)
    end(${needsPerson}, "Play cannot halt " + code + ", which users get since " + codes(halted) + " was halted. Release a fixed build")
  seen = release.status
  if (tries === 5) break
  if (write({ ...release, status: "halted" }) !== 0) continue
  const committed = inEdit("edits", "commit").status
  if (committed === ${needsPerson})
    end(${needsPerson}, "THE ROLLOUT GOES ON: Play takes no commit for the review state above. Halt " + code + " in the Play Console")
  if (committed === 0) {
    wrote = true
    edit = undefined
  }
}
end(1, "THE ROLLOUT GOES ON: " + code + " on " + track + " is " + seen + ". Halt it in the Play Console, or run this again")`;

/** What both steps share. They run every time, since only Play knows where the track stands. */
const storeStep = (options: PlayStoreOptions) => ({
  platform: options.platform ?? ("x86_64-linux" as const),
  ...(options.shell === undefined ? {} : { shell: options.shell }),
  after: options.after ?? [],
  reuse: "never" as const,
  offload: "always" as const,
  secrets: { GPLAY_SERVICE_ACCOUNT_JSON: Secret.file(options.serviceAccount) },
  noRetryCode: needsPerson,
});

const checkPromote = strict<PlayPromoteOptions>("Expo.playPromote", {
  ...known,
  rollout: true,
  releaseNotes: true,
  changesNotSentForReview: true,
  resume: true,
});

/**
 * Releases the build `versionCode` to a Play track, to everyone or to the share `rollout`, named
 * `play-<track>`. Unlike `gplay promote`, which copies whatever another track holds at the time, it names
 * the build, so a newer upload in between never goes out in its place. A larger `rollout` widens a
 * rollout. It never narrows one, so a run that starts again after a later step widened it changes nothing,
 * and it refuses to replace a newer build.
 *
 * After `playHalt` it fails unless `resume` is set, also when the halt comes between its read and its
 * commit: Play then refuses the commit, and the second attempt reads the halted track. A step with
 * `resume` goes on after any halt, also one made since it first ran, so don't rerun it after another stop.
 *
 * It holds the lease named after it. Steps of the app's other channels hold other leases, so a store
 * build's upload may replace its open edit meanwhile, for which it has the second attempt. When Play
 * refuses the commit for the app's review state in the Console, it fails and Calder doesn't retry it.
 */
export const playPromote = (options: PlayPromoteOptions) => {
  checkPromote(options, options.name);
  const name = options.name ?? `play-${options.track}`;
  const rollout = options.rollout ?? 1;
  const problem = rolloutProblem(rollout);

  if (problem !== undefined) throw new Error(`${name}: ${problem}`);
  const notes = options.releaseNotes ?? {};

  return Task.make(name, {
    ...storeStep(options),
    inputs: Files.of(...Object.values(notes)),
    lease: name,
    run: cmd`node -e ${promoteScript} ${options.package} ${options.track} ${options.versionCode} ${rollout} ${JSON.stringify(notes)} ${options.resume === true ? "resume" : ""} ${options.changesNotSentForReview === true ? "unsent" : ""}`,
  });
};

const checkHalt = strict<PlayStoreOptions>("Expo.playHalt", known);

/**
 * Halts the release of the build on a track, named `play-<track>-halt`: nobody else gets it, and phones
 * that have it keep it. Play halts a finished rollout only where the track had another finished one before
 * it. With nothing to halt it passes and says so. It reads the track again after its commit and fails
 * while a rollout goes on. It holds no lease, because Calder skips a step with one once its branch moved
 * on, and a stop has to happen anyway.
 *
 * Google doesn't document whether managed publishing holds a halt back like other changes, and the API
 * can't tell: look at the Play Console's Publishing overview after a halt.
 */
export const playHalt = (options: PlayStoreOptions) => {
  checkHalt(options, options.name);

  return Task.make(options.name ?? `play-${options.track}-halt`, {
    ...storeStep(options),
    inputs: Files.of(),
    run: cmd`node -e ${haltScript} ${options.package} ${options.track} ${options.versionCode}`,
  });
};
