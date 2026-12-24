import { cmd, Files, type Flake, Secret, type Step, Task } from "@calder-ci/core";
import { strict } from "@calder-ci/core/Options";

/**
 * What happens to a TestFlight build after its upload: App Review, the release, and the stop. `Expo`
 * exports these steps, whose build is `Expo.testflight`'s.
 *
 * Each names one build by its number and reads what App Store Connect holds before it writes, so a run
 * that died halfway can start again: what an earlier run did stays, and only the rest happens. A state
 * that only a person may change, such as a build Apple rejected, ends the step with exit code 6, which
 * starts no rerun.
 */

export interface AppStoreConnectKey {
  /** The project's secret with the API key's `.p8` file. */
  readonly key: string;
  readonly keyId: string;
  readonly issuerId: string;
}

/**
 * Release notes by locale, such as `{ "de-DE": "release-notes/de-DE.txt" }`: files relative to the
 * repository root.
 */
export interface ReleaseNotes {
  readonly [locale: string]: string;
}

export interface AppStoreOptions {
  /** The agent's platform, a Mac by default, whose host provides `asc`. */
  readonly platform?: Step.Platform;
  /** The dev shell with node. Without one the step runs with the host's PATH. */
  readonly shell?: Flake.FlakeRef<"devShells">;
  /** The step's name. Each function has its own default. */
  readonly name?: string;
  readonly after?: ReadonlyArray<Step.Any>;
  /** The app's Apple ID in App Store Connect. Channels with bundle ids of their own have one each. */
  readonly appId: string;
  /**
   * The build, by its number (`CFBundleVersion`), or a step whose value it is, such as `Expo.testflight`
   * with a `group`.
   */
  readonly build: string | Step.Step<string | number, any, any, any, any>;
  /** An API key that may manage the app's versions. */
  readonly appStoreConnect: AppStoreConnectKey;
}

export interface AppStoreSubmitOptions extends AppStoreOptions {
  /** "What's New" for each locale the version has. */
  readonly releaseNotes: ReleaseNotes;
  /**
   * What App Review should know, such as how to sign in, or a step whose value it is. It shows in the
   * step's command. Without it the version keeps the notes it has.
   */
  readonly reviewNotes?: string | Step.Step<string, any, any, any, any>;
}

const known = {
  platform: true,
  shell: true,
  name: true,
  after: true,
  appId: true,
  build: true,
  appStoreConnect: true,
} as const;

/**
 * Exits when the store's state needs a person. asc uses 6 for its read-only mode alone, which nothing here
 * turns on.
 */
const needsPerson = 6;

/**
 * `node -e` gets the app's Apple ID and the build number first. `asc` prints its own errors, so a failed
 * call only passes on its exit code. The version comes from the build, so the two can't disagree. Apple
 * reports a version's state as appVersionState, and as the deprecated appStoreState.
 */
const common = `
const { spawnSync } = require("node:child_process")
const [app, build, ...rest] = process.argv.slice(1)
const stop = (message) => {
  console.error(message)
  process.exit(${needsPerson})
}
const done = (message) => {
  console.log(message)
  process.exit(0)
}
const run = (args, errors = "inherit") => {
  const ran = spawnSync("asc", [...args, "--output", "json"], { encoding: "utf8", stdio: ["ignore", "pipe", errors] })
  if (ran.error) throw ran.error
  return ran
}
let fail = (status) => process.exit(status || 1)
const asc = (...args) => {
  const ran = run(args)
  if (ran.status !== 0) fail(ran.status)
  return JSON.parse(ran.stdout)
}
if (!/^[0-9.]+$/.test(build)) stop("the build is " + JSON.stringify(build) + ", not a build number")
const versionName = () => {
  const { data, included } = asc("builds", "list", "--app", app, "--build-number", build, "--platform", "IOS")
  if (data.length !== 1) stop("app " + app + " has " + data.length + " iOS builds numbered " + build)
  const train = data[0].relationships.preReleaseVersion.data.id
  return included.find(({ type, id }) => type === "preReleaseVersions" && id === train).attributes.version
}
const find = (name) => asc("versions", "list", "--app", app, "--platform", "IOS", "--version", name).data
  .find(({ attributes }) => attributes.versionString === name)
const stateOf = ({ attributes }) => attributes.appVersionState || attributes.appStoreState
const attachedTo = (version) => asc("versions", "view", "--version-id", version.id, "--include-build").buildVersion || "none"
const phasedOf = (version) => {
  const ran = run(["versions", "phased-release", "view", "--version-id", version.id], "pipe")
  // asc exits with 4 for what App Store Connect doesn't have.
  if (ran.status === 4) return undefined
  process.stderr.write(ran.stderr)
  if (ran.status !== 0) fail(ran.status)
  const { data } = JSON.parse(ran.stdout)
  return data && data.id ? data : undefined
}
`;

/**
 * `rest` holds the release notes' files by locale as JSON and the review notes, empty to keep them.
 * Submitting comes last and everything before it is written only where it differs, so a run that starts
 * again changes nothing it already set. `asc review submit` attaches the build and takes up a submission
 * that an earlier run left unsent.
 */
const submitScript = `${common}
const { readFileSync } = require("node:fs")
const [files, reviewNotes] = rest
const notes = Object.entries(JSON.parse(files)).map(([locale, path]) => [locale, readFileSync(path, "utf8").trim()])
for (const [locale, text] of notes) if (text === "") stop("the release notes for " + locale + " are empty")
// asc reads a value that starts with @env: or @file: from there, and @@ as a plain @.
const literal = (text) => (text.startsWith("@") ? "@" + text : text)

const name = versionName()
let version = find(name)
if (version === undefined) {
  asc("versions", "create", "--app", app, "--platform", "IOS", "--version", name, "--release-type", "MANUAL")
  version = find(name)
  if (version === undefined) {
    console.error("App Store Connect doesn't list " + name + " yet, which this step just created")
    process.exit(1)
  }
}
const state = stateOf(version)
const attached = attachedTo(version)
const refused = ["REJECTED", "METADATA_REJECTED", "DEVELOPER_REJECTED", "INVALID_BINARY"]
if (![...refused, "PREPARE_FOR_SUBMISSION", "READY_FOR_REVIEW"].includes(state)) {
  if (attached === build) done("build " + build + " of " + name + " was submitted before: " + state)
  stop(name + " is " + state + " with build " + attached + ", so build " + build + " can't be submitted as " + name)
}
if (refused.includes(state) && attached === build)
  stop(name + " is " + state + " with build " + build + " attached, which a run may have left unsent. Submit it in App Store Connect, or upload a new build")

if (version.attributes.releaseType !== "MANUAL")
  asc("versions", "update", "--version-id", version.id, "--release-type", "MANUAL")
const localizations = asc("localizations", "list", "--version", version.id, "--paginate").data
for (const [locale, text] of notes) {
  const found = localizations.find(({ attributes }) => attributes.locale === locale)
  if (found === undefined)
    stop(name + " has no " + locale + " listing, only " + localizations.map(({ attributes }) => attributes.locale).join(", "))
  if ((found.attributes.whatsNew || "").trim() !== text)
    asc("localizations", "update", "--id", found.id, "--whats-new", literal(text))
}
if (reviewNotes !== "") {
  const detail = asc("review", "details-for-version", "--version-id", version.id).data
  if (!detail || !detail.id)
    stop(name + " has no App Review contact, which Apple wants before notes: enter it once in App Store Connect")
  if ((detail.attributes.notes || "").trim() !== reviewNotes.trim())
    asc("review", "details-update", "--id", detail.id, "--notes", literal(reviewNotes))
}
if (phasedOf(version) === undefined) asc("versions", "phased-release", "create", "--version-id", version.id)
asc("review", "submit", "--app", app, "--version-id", version.id, "--build-number", build, "--confirm")
console.log("submitted build " + build + " as " + name + ", to be released by hand and in phases")`;

/** The version's states from its release on. */
const released = `const released = [
  "PROCESSING_FOR_DISTRIBUTION", "READY_FOR_DISTRIBUTION", "PROCESSING_FOR_APP_STORE", "READY_FOR_SALE",
].includes(state)`;

/**
 * `rest` holds `resume` when the step may go on after a stop. The phased release is read last before the
 * write.
 */
const releaseScript = `${common}
const resume = rest[0] === "resume"
const name = versionName()
const version = find(name)
if (version === undefined) stop("build " + build + " was never submitted: the App Store has no version " + name)
const attached = attachedTo(version)
if (attached !== build) stop(name + " holds build " + attached + ", not " + build)
const state = stateOf(version)
${released}
if (state === "REPLACED_WITH_NEW_VERSION") done("a newer version replaced " + name)
if (!released && state !== "PENDING_DEVELOPER_RELEASE") stop(name + " is " + state + ", so it can't be released")
const phased = phasedOf(version)
if (phased !== undefined && phased.attributes.phasedReleaseState === "PAUSED") {
  if (!resume || !released) stop("the phased release of " + name + " is paused. Going on needs a step with resume: true")
  asc("versions", "phased-release", "update", "--id", phased.id, "--state", "ACTIVE")
  done("resumed the phased release of " + name)
}
if (released) done(name + " was released before: " + state)
// Without one, releasing hands the version to everyone at once.
if (phased === undefined)
  stop(name + " has no phased release: turn it on in App Store Connect, or release the version there")
asc("versions", "release", "--version-id", version.id, "--confirm")
console.log("released " + name + " with build " + build + ", in phases")`;

/**
 * Reads, pauses and reads again until App Store Connect shows the phased release paused. A call that failed,
 * such as beside another change, thus gets another try instead of ending the stop. The last round only reads.
 */
const pauseScript = `${common}
let paused = false
let seen = "unknown, since asc failed"
fail = () => { throw new Error("asc failed") }
const round = (last) => {
  const name = versionName()
  const version = find(name)
  if (version === undefined) done("nothing to pause: the App Store has no version " + name)
  const state = stateOf(version)
  ${released}
  if (state === "REPLACED_WITH_NEW_VERSION") stop("a newer version replaced " + name + ". Pause that one, by its build")
  if (!released) done("nothing to pause: " + name + " is " + state + ". A release after this still goes out")
  const attached = attachedTo(version)
  if (attached !== build) stop(name + " went out with build " + attached + ", not " + build + ". Pause that one, by its number")
  const phased = phasedOf(version)
  const phase = phased === undefined ? undefined : phased.attributes.phasedReleaseState
  if (phase === "PAUSED") done((paused ? "paused" : "nothing to do: someone paused") + " the phased release of " + name)
  if (phase === undefined || phase === "COMPLETE") done("nothing to pause: everyone can get " + name + " already")
  seen = phase
  if (last || phase !== "ACTIVE") return
  run(["versions", "phased-release", "update", "--id", phased.id, "--state", "PAUSED"])
  paused = true
}
for (let tries = 0; tries <= 5; tries++) {
  if (tries > 0) spawnSync("sleep", ["5"])
  try {
    round(tries === 5)
  } catch (error) {
    console.error(error.message)
  }
}
console.error("THE ROLLOUT GOES ON: the phased release with build " + build + " is " + seen + ". Pause it in App Store Connect, or run this again")
process.exit(1)`;

/**
 * What every step here shares. They run every time, since only App Store Connect knows where the version
 * stands.
 */
const storeStep = (options: AppStoreOptions) => ({
  platform: options.platform ?? ("aarch64-darwin" as const),
  ...(options.shell === undefined ? {} : { shell: options.shell }),
  after: options.after ?? [],
  reuse: "never" as const,
  env: {
    ASC_KEY_ID: options.appStoreConnect.keyId,
    ASC_ISSUER_ID: options.appStoreConnect.issuerId,
    ASC_BYPASS_KEYCHAIN: "1",
  },
  secrets: { ASC_PRIVATE_KEY_PATH: Secret.file(options.appStoreConnect.key) },
  noRetryCode: needsPerson,
});

const checkSubmit = strict<AppStoreSubmitOptions>("Expo.appStoreSubmit", {
  ...known,
  releaseNotes: true,
  reviewNotes: true,
});

/**
 * Submits a build to App Review, named `app-store-submit`: creates the App Store version the build belongs
 * to if it is missing, writes its release and review notes, attaches the build, and sets it to be released
 * by hand and in phases. Once approved it waits for `appStoreRelease`.
 *
 * A build that was submitted before is left alone, however its review ended: one that Apple or a person
 * turned down fails the step. The version's listing, screenshots and App Review contact come from App
 * Store Connect, which carries them over from the version before.
 */
export const appStoreSubmit = (options: AppStoreSubmitOptions) => {
  checkSubmit(options, options.name);
  const name = options.name ?? "app-store-submit";

  return Task.make(name, {
    ...storeStep(options),
    inputs: Files.of(...Object.values(options.releaseNotes)),
    lease: name,
    run: cmd`node -e ${submitScript} ${options.appId} ${options.build} ${JSON.stringify(options.releaseNotes)} ${options.reviewNotes ?? ""}`,
  });
};

export interface AppStoreReleaseOptions extends AppStoreOptions {
  /** Goes on with a phased release that someone paused, which the step refuses otherwise. */
  readonly resume?: boolean;
}

const checkRelease = strict<AppStoreReleaseOptions>("Expo.appStoreRelease", {
  ...known,
  resume: true,
});

/**
 * Releases the approved version that holds the build, named `app-store-release`. Apple then hands it to
 * more people each day for a week. It fails for a version without a phased release, which would reach
 * everyone at once, and leaves alone one that was released before.
 *
 * After `appStorePause` it fails unless `resume` is set. A step with `resume` goes on after any pause, also one
 * made since it first ran, so don't rerun it after another stop. App Store Connect has no write that depends on
 * what was read, and no pause for a version that isn't released yet: a pause between this step's
 * last read and its release finds nothing to stop, and the release goes out. Pausing again stops it.
 */
export const appStoreRelease = (options: AppStoreReleaseOptions) => {
  checkRelease(options, options.name);
  const name = options.name ?? "app-store-release";

  return Task.make(name, {
    ...storeStep(options),
    inputs: Files.of(),
    lease: name,
    run: cmd`node -e ${releaseScript} ${options.appId} ${options.build} ${options.resume === true ? "resume" : ""}`,
  });
};

const checkPause = strict<AppStoreOptions>("Expo.appStorePause", known);

/**
 * Pauses the phased release of the version that holds the build, named `app-store-pause`: nobody else gets
 * it automatically, for up to 30 days. With nothing to pause it passes and says so. It reads the state
 * again after its write and fails while the rollout goes on. It holds no lease, because Calder skips a
 * step with one once its branch moved on, and a stop has to happen anyway.
 */
export const appStorePause = (options: AppStoreOptions) => {
  checkPause(options, options.name);

  return Task.make(options.name ?? "app-store-pause", {
    ...storeStep(options),
    inputs: Files.of(),
    run: cmd`node -e ${pauseScript} ${options.appId} ${options.build}`,
  });
};
