import { describe, expect, it } from "@effect/vitest";
import { Calder, Cmd, cmd, Event, Files, Flake, On, Secret, Step, Task } from "@calder-ci/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Bun from "#/Bun.ts";
import * as Expo from "#/Expo.ts";
import * as Pnpm from "#/Pnpm.ts";

const shell = Flake.make({ packages: [], checks: [], devShells: ["ci"] }).devShells.ci;
const install = Pnpm.install({ shell });
const tower = { platform: "x86_64-linux", shell } as const;
const towerInstall = Pnpm.install({ ...tower, name: "install-tower" });

const ios = Expo.runtimeVersion("ios", { shell, setup: install });
const android = Expo.runtimeVersion("android", { shell, setup: install });
const appStoreConnect = { key: "asc-key", keyId: "KEY123", issuerId: "issuer-1" };

/** What the stand-ins answer, as the real tools would for this commit. */
interface World {
  readonly runtimes?: { readonly ios?: string | null; readonly android?: string | null };
  /**
   * The runtime versions the store builds compute themselves, which they embed unless
   * `EXPO_UPDATES_FINGERPRINT_OVERRIDE` names another. CI's unless given.
   */
  readonly embedded?: { readonly ios?: string; readonly android?: string };
  /** Whether the app's expo-updates embeds `EXPO_UPDATES_FINGERPRINT_OVERRIDE`, as it does unless given. */
  readonly override?: boolean;
  /** The App Store versions of the app's version, by their states. */
  readonly versions?: ReadonlyArray<{
    readonly appVersionState?: string;
    readonly appStoreState?: string;
  }>;
  /** The runtime versions of the update groups on the channel's branch, newest first, per platform. */
  readonly published?: {
    readonly ios?: ReadonlyArray<string>;
    readonly android?: ReadonlyArray<string>;
  };
  /** Whether the app has eas-cli installed. */
  readonly eas?: boolean;
  /** How calder-pass exits, 0 unless given: 1 when Calder stopped the deploy before its point of no return. */
  readonly pass?: number;
  /** How gplay exits, 0 unless given. */
  readonly gplay?: number;
  /** How many of gplay's `edits commit` fail before one passes, and with which exit code. */
  readonly commits?: { readonly fails: number; readonly exit: number };
  /** The CMake versions in the Android SDK, 3.22.1 unless given. */
  readonly cmakes?: ReadonlyArray<string>;
}

const config = {
  name: "Hop",
  version: "1.2.0",
  ios: { bundleIdentifier: "dev.example.hop", appleTeamId: "TEAM42" },
  android: { package: "dev.example.hop" },
};

/**
 * Stand-ins for the tools the steps call. Each appends its name, its directory relative to the
 * repository and its arguments to `$FAKE/calls`, and answers from files in `$FAKE`.
 */
const fakes: { readonly [tool: string]: string } = {
  "expo-updates": `v=$(cat "$FAKE/runtime-$3")
if [ "$v" = null ]; then echo '{"runtimeVersion":null}'; else echo "{\\"runtimeVersion\\":\\"$v\\"}"; fi`,
  expo: `case "$1" in
  config) cat "$FAKE/config.json" ;;
  export) out=$(echo "$@" | sed 's/.*--output-dir \\([^ ]*\\).*/\\1/'); mkdir -p "$out/js"; echo '{"version":0}' > "$out/metadata.json"
    touch "$out/js/index.hbc" "$out/js/index.hbc.map" ;;
  prebuild)
    if [ "$3" = ios ]; then mkdir -p ios/Hop.xcworkspace; exit; fi
    mkdir -p android
    echo 'org.gradle.jvmargs=-Xmx2g' > android/gradle.properties
    cp "$FAKE/gradlew" android/gradlew ;;
esac`,
  pod: "true",
  xcodebuild: `if [ "$1" = archive ]; then
  app=$(echo "$@" | sed 's/.*-archivePath \\([^ ]*\\).*/\\1/')/Products/Applications/Hop.app
  mkdir -p "$app/EXUpdates.bundle"
  "$FAKE/embed" ios >"$app/EXUpdates.bundle/fingerprint"
else
  cp "$(echo "$@" | sed 's/.*-exportOptionsPlist \\([^ ]*\\).*/\\1/')" "$FAKE/export.plist"
fi`,
  asc: `echo "$ASC_KEY_ID $ASC_ISSUER_ID $(cat "$ASC_PRIVATE_KEY_PATH")" > "$FAKE/asc-auth"
if [ "$1" = versions ]; then cat "$FAKE/versions.json"; fi`,
  unzip: `cat "$2"`,
  keytool: `echo "Owner: CN=upload"; echo "SHA256: AA:BB"`,
  gplay: `echo "$GPLAY_SERVICE_ACCOUNT_JSON" > "$FAKE/gplay-account"
case "$1 $2" in
  "edits create") echo '{"id":"edit-7","expiryTimeSeconds":"1765500000"}'; exit ;;
  "edits delete") echo "Error: edit not found" >&2; exit 3 ;;
  "edits commit")
    left=$(cat "$FAKE/commit-fails")
    if [ "$left" -gt 0 ]; then echo $((left - 1)) > "$FAKE/commit-fails"; echo "Error: commit refused" >&2; exit "$(cat "$FAKE/commit-exit")"; fi ;;
esac
exit "$(cat "$FAKE/gplay-exit")"`,
  git: `echo "feat: a change"`,
  "calder-pass": `exit "$(cat "$FAKE/pass-exit")"`,
  pnpm: "true",
  bun: "true",
  eas: `echo "$EXPO_TOKEN" > "$FAKE/expo-token"
case "$1" in
  update:list) cat "$FAKE/published-$(echo "$@" | sed 's/.*--platform \\([a-z]*\\).*/\\1/').json" ;;
  update) echo '[{"id":"u-ios","group":"g-1","platform":"ios","runtimeVersion":"rv-ios","branch":"beta"},{"id":"u-android","group":"g-1","platform":"android","runtimeVersion":"rv-android","branch":"beta"}]' ;;
esac`,
};

/**
 * Prebuild's Gradle wrapper: keeps what it was given, runs the ninja beside the CMake that
 * local.properties names, as the Android Gradle plugin does, and writes the bundle.
 */
const gradlew = `#!/usr/bin/env bash
echo "gradlew \${PWD#$REPO} $*" >> "$FAKE/calls"
cp gradle.properties "$FAKE/gradle.properties"
cp "\${@: -2:1}" "$FAKE/init.gradle"
cmake=$(sed -n 's/^cmake\\.dir=//p' local.properties 2>/dev/null)
"\${cmake:-$ANDROID_HOME/cmake/3.22.1}/bin/ninja" -C app/.cxx
mkdir -p app/build/outputs/bundle/release
"$FAKE/embed" android >app/build/outputs/bundle/release/app-release.aab
`;

/** What expo-updates writes into a build of the platform `$1`. */
const embed = `#!/usr/bin/env bash
if [ -n "\${EXPO_UPDATES_FINGERPRINT_OVERRIDE:-}" ] && [ "$(cat "$FAKE/override")" = true ]; then
  echo "$EXPO_UPDATES_FINGERPRINT_OVERRIDE"
else
  cat "$FAKE/embedded-$1"
fi
`;

interface Ran {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Each stand-in call: the tool, its directory relative to the repository and its arguments. */
  readonly calls: ReadonlyArray<string>;
  readonly read: (path: string) => string | undefined;
  readonly repo: string;
}

/**
 * Runs a step's command in a scratch repository with the stand-ins first on PATH, the step's
 * environment, the values of the steps it interpolates and a file for each secret holding
 * `secret:<name>`.
 */
const run = (
  step: Step.Any,
  options: {
    readonly dir?: string;
    readonly world?: World;
    readonly values?: { readonly [step: string]: unknown };
  } = {},
): Ran => {
  const def = step.def;

  if (def._tag !== "Task" || typeof def.run === "function")
    throw new Error("not a task with one command");
  const repo = mkdtempSync(join(tmpdir(), "expo-"));
  const fake = join(repo, ".fake");
  const bin = join(fake, "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(repo, options.dir ?? "."), { recursive: true });
  const world = options.world ?? {};

  for (const [tool, body] of Object.entries(fakes)) {
    if (tool === "eas" && world.eas === false) continue;
    // Each records the Expo token it was given, which only eas should get.
    writeFileSync(
      join(bin, tool),
      `#!/usr/bin/env bash\nat=\${PWD#$REPO}\necho "${tool} \${at:-/} $*" >> "$FAKE/calls"\necho "${tool} \${EXPO_TOKEN:-none}" >> "$FAKE/tokens"\n${body}\n`,
      { mode: 0o755 },
    );
  }

  writeFileSync(join(fake, "gradlew"), gradlew, { mode: 0o755 });
  writeFileSync(join(fake, "embed"), embed, { mode: 0o755 });
  writeFileSync(join(fake, "override"), String(world.override ?? true));

  for (const version of world.cmakes ?? ["3.22.1"]) {
    const cmake = join(fake, "sdk", "cmake", version, "bin");
    mkdirSync(cmake, { recursive: true });
    writeFileSync(join(cmake, "cmake"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(
      join(cmake, "ninja"),
      `#!/usr/bin/env bash\necho "ninja \${PWD#$REPO} $*" >> "$FAKE/calls"\n`,
      { mode: 0o755 },
    );
  }

  writeFileSync(join(fake, "config.json"), JSON.stringify(config));
  writeFileSync(
    join(fake, "runtime-ios"),
    String(world.runtimes?.ios === undefined ? "rv-ios" : world.runtimes.ios),
  );
  writeFileSync(
    join(fake, "runtime-android"),
    String(world.runtimes?.android === undefined ? "rv-android" : world.runtimes.android),
  );
  writeFileSync(join(fake, "embedded-ios"), world.embedded?.ios ?? "rv-ios");
  writeFileSync(join(fake, "embedded-android"), world.embedded?.android ?? "rv-android");
  writeFileSync(join(fake, "gplay-exit"), String(world.gplay ?? 0));
  writeFileSync(join(fake, "commit-fails"), String(world.commits?.fails ?? 0));
  writeFileSync(join(fake, "commit-exit"), String(world.commits?.exit ?? 1));
  writeFileSync(join(fake, "pass-exit"), String(world.pass ?? 0));
  writeFileSync(
    join(fake, "versions.json"),
    JSON.stringify({ data: (world.versions ?? []).map((attributes) => ({ attributes })) }),
  );

  for (const platform of ["ios", "android"] as const) {
    const groups = (world.published?.[platform] ?? []).map((runtimeVersion) => ({
      runtimeVersion,
      group: "g",
    }));

    writeFileSync(
      join(fake, `published-${platform}.json`),
      JSON.stringify({ name: "beta", currentPage: groups }),
    );
  }

  const secrets = Object.fromEntries(
    Step.taskSecrets(def).map((name) => {
      const path = join(fake, `secret-${name}`);
      writeFileSync(
        path,
        name === "keystore" ? Buffer.from("keystore bytes").toString("base64") : `secret:${name}`,
      );

      return [name, path];
    }),
  );

  const [command, ...args] = Cmd.render(def.run, options.values ?? {}, { secrets });

  const result = spawnSync(command!, args, {
    cwd: repo,
    env: {
      ...process.env,
      ...def.env,
      ...Object.fromEntries(
        Object.entries(def.secrets).map(([env, ref]) => [env, secrets[ref.name]!]),
      ),
      PATH: `${bin}:${process.env.PATH}`,
      // A host's own JDK would run its real keytool on the stand-in bundle instead of the stand-in.
      JAVA_HOME: "",
      ANDROID_HOME: join(fake, "sdk"),
      FAKE: fake,
      REPO: repo,
    },
    // With a socket for stdin, as in Calder's workers, NixOS's bash sources /etc/bashrc, which resets PATH.
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });

  const read = (path: string) =>
    existsSync(join(repo, path)) ? readFileSync(join(repo, path), "utf8").trim() : undefined;

  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    calls: (read(".fake/calls") ?? "").split("\n"),
    read,
    repo,
  };
};

const task = (step: Step.Any) => {
  if (step.def._tag !== "Task") throw new Error("not a task");

  return step.def;
};

const values = { "runtime-ios": "rv-ios", "runtime-android": "rv-android" };

/** Each script run starts a dozen processes, which takes seconds on a loaded builder. */
const scripts = { timeout: 30_000 };

describe("Expo.runtimeVersion", scripts, () => {
  it("is what expo-updates resolves in the app's directory, as the step's value", () => {
    const step = Expo.runtimeVersion("android", { shell, setup: install, dir: "apps/app" });
    const ran = run(step, { dir: "apps/app" });
    expect(ran.status).toBe(0);
    expect(ran.calls[0]).toBe("expo-updates /apps/app runtimeversion:resolve --platform android");
    const value = task(step).value!;
    expect(Schema.decodeUnknownSync(value.schema)(JSON.parse(ran.read(value.path)!))).toBe(
      "rv-android",
    );
    expect(step.name).toBe("runtime-android");
  });

  it("fails for an app without a runtime version", () => {
    const ran = run(ios, { world: { runtimes: { ios: null } } });
    expect(ran.status).not.toBe(0);
    expect(ran.stderr).toContain("the app has no ios runtime version");
  });
});

describe("Expo.exportUpdate", scripts, () => {
  it("exports both platforms into its output without source maps, on the agent it names", () => {
    const step = Expo.exportUpdate({ shell, setup: towerInstall, dir: "apps/app" });
    const ran = run(step, { dir: "apps/app" });
    expect(ran.status).toBe(0);
    expect(ran.calls[0]).toBe(
      "expo /apps/app export --platform ios --platform android --output-dir .calder-expo-update --dump-assetmap --source-maps",
    );
    expect(ran.read("apps/app/.calder-expo-update/metadata.json")).toBeDefined();
    expect(ran.read("apps/app/.calder-expo-update/js/index.hbc")).toBeDefined();
    expect(ran.read("apps/app/.calder-expo-update/js/index.hbc.map")).toBeUndefined();
    expect(task(step).outputs).toEqual({ update: "apps/app/.calder-expo-update" });
    expect(task(step).platform).toBe("x86_64-linux");
    expect(task(step).lease).toBeUndefined();

    const mac = Expo.exportUpdate({
      platform: "aarch64-darwin",
      setup: Pnpm.install({ platform: "aarch64-darwin", name: "install-mac" }),
    });

    expect(task(mac).platform).toBe("aarch64-darwin");
  });

  it.effect("exports on the agent it names from a Bun install of that platform", () =>
    Effect.gen(function* () {
      const bunTower = Bun.install({ ...tower, name: "install-tower" });
      const step = Expo.exportUpdate({ ...tower, setup: bunTower });

      const plan = yield* Calder.plan(
        Calder.project({ rules: [On.push("main", [step])] }),
        Event.push("main"),
      );

      expect(plan.get("ota-export")?.needs).toEqual(["install-tower"]);
      expect(bunTower.def).toMatchObject({ platform: "x86_64-linux" });
    }),
  );
});

describe("Expo.publishUpdate", scripts, () => {
  const update = Expo.exportUpdate({ ...tower, setup: towerInstall }).pipe(
    Step.timeout("30 minutes"),
  );

  const publish = Expo.publishUpdate({
    shell,
    setup: install,
    update,
    channel: "beta",
    token: "expo-token",
    runtimes: { ios, android },
  });

  const exported = { ...values, "ota-export.update": "/nix/store/abc-ota-export-update" };

  it("publishes the export with the app's eas, and its value is each platform's update", () => {
    const ran = run(publish, { values: exported });
    expect(ran.status).toBe(0);
    expect(ran.calls.at(-1)).toBe(
      "eas / update --skip-bundler --input-dir /nix/store/abc-ota-export-update --channel beta --platform all " +
        "--message feat: a change --non-interactive --json",
    );
    expect(ran.read(".fake/expo-token")).toBe("secret:expo-token");
    expect(ran.stderr).not.toContain("warning");
    const value = task(publish).value!;
    expect(Schema.decodeUnknownSync(value.schema)(JSON.parse(ran.read(value.path)!))).toEqual([
      { id: "u-ios", group: "g-1", platform: "ios", runtimeVersion: "rv-ios" },
      { id: "u-android", group: "g-1", platform: "android", runtimeVersion: "rv-android" },
    ]);
  });

  it("gives the Expo token to eas alone", () => {
    const tokens = run(publish, { values: exported }).read(".fake/tokens")!.split("\n");
    expect(tokens.filter((line) => line.startsWith("eas "))).toEqual(
      Array(3).fill("eas secret:expo-token"),
    );
    expect(
      tokens.filter((line) => !line.startsWith("eas ")).every((line) => line.endsWith(" none")),
    ).toBe(true);
  });

  it("publishes nothing when this host resolves another runtime version than the store builds were keyed by", () => {
    const ran = run(publish, { values: exported, world: { runtimes: { android: "rv-other" } } });
    expect(ran.status).not.toBe(0);
    expect(ran.stderr).toContain(
      "Android on this host has the runtime version rv-other, but CI computed rv-android",
    );
    expect(ran.calls.some((call) => call.startsWith("eas / update "))).toBe(false);
  });

  it("warns when a reverted native change sends the update to an older runtime version, and publishes it", () => {
    const reverted = run(publish, {
      values: exported,
      world: { published: { ios: ["rv-new", "rv-ios"], android: ["rv-android"] } },
    });

    expect(reverted.status).toBe(0);
    expect(reverted.stderr).toContain(
      "warning: this ios update goes to runtime version rv-ios, which beta had updates for before, but its newest update went to rv-new. " +
        "A native change was reverted, and builds of rv-new keep their JavaScript until store builds of rv-ios replace them.",
    );
    expect(reverted.stderr).not.toContain("this android update");

    const ahead = run(publish, {
      values: exported,
      world: { published: { ios: ["rv-old"], android: ["rv-old"] } },
    });

    expect(ahead.stderr).not.toContain("warning");
  });

  it("fails when the app doesn't bring eas-cli, which its lockfile should pin", () => {
    const ran = run(publish, { values: exported, world: { eas: false } });
    expect(ran.status).not.toBe(0);
    expect(ran.stderr).toContain("eas is missing: add eas-cli to the app's devDependencies");
  });

  it.effect(
    "runs every time holding its own lease, after the export, and is named after its channel",
    () =>
      Effect.gen(function* () {
        expect(publish.name).toBe("ota-beta");
        expect(task(publish).reuse).toBe("never");
        // Each channel's publish has a lease of its own, so a second channel never waits for it.
        expect(task(publish).lease).toBe("ota-beta");

        const plan = yield* Calder.plan(
          Calder.project({ rules: [On.push("main", [publish])] }),
          Event.push("main"),
        );

        expect(plan.get("ota-beta")?.needs).toEqual(
          expect.arrayContaining([
            "install",
            "ota-export.update",
            "runtime-ios",
            "runtime-android",
          ]),
        );
        expect(plan.get("ota-export.update")?.needs).toEqual(["ota-export"]);
      }),
  );
});

describe("Expo.testflight", scripts, () => {
  const step = Expo.testflight({ runtime: ios, appId: "123", appStoreConnect });

  it("archives with a fresh build number and uploads with the step's own key", () => {
    const ran = run(step, { values });
    expect(ran.status).toBe(0);
    expect(ran.calls[0]).toBe("pnpm / install --frozen-lockfile");
    const archive = ran.calls.find((call) => call.startsWith("xcodebuild / archive"))!;
    expect(archive).toContain("-workspace ios/Hop.xcworkspace -scheme Hop -configuration Release");
    expect(archive).toContain("DEVELOPMENT_TEAM=TEAM42");
    expect(archive).toContain(
      `-authenticationKeyPath ${ran.repo}/.fake/secret-asc-key -authenticationKeyID KEY123 -authenticationKeyIssuerID issuer-1`,
    );
    expect(ran.read(".fake/export.plist")).toContain("<key>teamID</key><string>TEAM42</string>");
    expect(ran.read(".fake/asc-auth")).toBe("KEY123 issuer-1 secret:asc-key");
    const build = /build (\d+) of 1\.2\.0, runtime rv-ios/.exec(ran.stdout)?.[1];
    expect(build).toBe(new Date().toISOString().replace(/\D/g, "").slice(0, 12));
    expect(ran.calls.at(-1)).toBe(
      `asc / builds wait --app 123 --version 1.2.0 --build-number ${build} --platform IOS --timeout 45m --fail-on-invalid`,
    );
    // A superseded run's build stops until it asks to pass, just before the upload.
    expect(task(step).pointOfNoReturn).toBe(true);
    const pass = ran.calls.findIndex((call) => call.startsWith("calder-pass"));
    expect(ran.calls[pass + 1]).toMatch(/^xcodebuild \/ -exportArchive /);
  });

  it("uploads nothing once Calder stopped it before its point of no return", () => {
    const ran = run(step, { values, world: { pass: 1 } });
    expect(ran.status).toBe(1);
    expect(ran.calls.some((call) => call.includes("-exportArchive"))).toBe(false);
  });

  it("installs in an app's directory that has its own lockfile", () => {
    const own = Expo.testflight({
      dir: "mobile",
      ownLockfile: true,
      runtime: ios,
      appId: "123",
      appStoreConnect,
    });

    const ran = run(own, { dir: "mobile", values });
    expect(ran.status).toBe(0);
    expect(ran.calls[0]).toBe("pnpm / --dir mobile install --frozen-lockfile");
    expect(ran.calls.find((call) => call.startsWith("xcodebuild"))).toMatch(
      /^xcodebuild \/mobile archive/,
    );
  });

  it("installs with Bun for an app that installs with Bun, at the root or in its own directory", () => {
    const bun = Expo.testflight({
      packageManager: "bun",
      runtime: ios,
      appId: "123",
      appStoreConnect,
    });

    const root = run(bun, { values });
    expect(root.status).toBe(0);
    expect(root.calls[0]).toBe("bun / install --frozen-lockfile");

    const own = Expo.testflight({
      dir: "mobile",
      ownLockfile: true,
      packageManager: "bun",
      runtime: ios,
      appId: "123",
      appStoreConnect,
    });

    const app = run(own, { dir: "mobile", values });
    expect(app.status).toBe(0);
    expect(app.calls[0]).toBe("bun / --cwd=mobile install --frozen-lockfile");
  });

  it("stops before building when the version already passed review, by either of Apple's states", () => {
    for (const version of [
      { appVersionState: "READY_FOR_DISTRIBUTION" },
      { appStoreState: "READY_FOR_SALE" },
      { appVersionState: "ACCEPTED" },
    ]) {
      const ran = run(step, { values, world: { versions: [version] } });
      expect(ran.status).not.toBe(0);
      expect(ran.stderr).toContain("1.2.0 already passed App Store review");
      expect(ran.calls.some((call) => call.startsWith("xcodebuild"))).toBe(false);
    }

    const waiting = run(step, {
      values,
      world: {
        versions: [{ appVersionState: "WAITING_FOR_REVIEW", appStoreState: "WAITING_FOR_REVIEW" }],
      },
    });

    expect(waiting.status).toBe(0);
  }, 60_000);

  it("embeds the runtime version CI computed, although the build computes another itself", () => {
    const ran = run(step, { values, world: { embedded: { ios: "rv-rewritten" } } });
    expect(ran.status).toBe(0);
    const archive = join(ran.repo, "ios/build/Hop.xcarchive/Products/Applications/Hop.app");
    expect(readFileSync(join(archive, "EXUpdates.bundle/fingerprint"), "utf8").trim()).toBe(
      "rv-ios",
    );
    expect(ran.calls.some((call) => call.includes("-exportArchive"))).toBe(true);
  });

  it("builds nothing when this host's install has another runtime version than CI computed", () => {
    const ran = run(step, { values, world: { runtimes: { ios: "rv-host" } } });
    expect(ran.status).toBe(1);
    expect(ran.stderr).toContain(
      "iOS on this host has the runtime version rv-host, but CI computed rv-ios",
    );
    expect(ran.calls.some((call) => call.startsWith("xcodebuild"))).toBe(false);
  });

  it("uploads nothing when the build embeds another runtime version", () => {
    const ran = run(step, {
      values,
      world: { embedded: { ios: "rv-stale" }, override: false },
    });

    expect(ran.status).not.toBe(0);
    expect(ran.stderr).toContain(
      "the build has the runtime version rv-stale, but CI computed rv-ios",
    );
    expect(ran.calls.some((call) => call.includes("-exportArchive"))).toBe(false);
    expect(ran.calls.some((call) => call.startsWith("calder-pass"))).toBe(false);
  });

  it("runs on the Mac with its own lease, keyed by the runtime version alone, and is the only step with the key", () => {
    const def = task(step);
    expect(def.platform).toBe("aarch64-darwin");
    const elsewhere = { platform: "x86_64-linux" } as const;
    expect(
      task(Expo.testflight({ ...elsewhere, runtime: ios, appId: "123", appStoreConnect })).platform,
    ).toBe("aarch64-darwin");
    expect(def.lease).toBe("testflight");
    expect(def.reuse).toBe("key");
    expect(def.setup).toBeUndefined();
    expect(def.inputs).toEqual(Files.of());
    expect(def.secrets).toEqual({ ASC_PRIVATE_KEY_PATH: Secret.file("asc-key") });
    expect(task(ios).secrets).toEqual({});
  });
});

describe("Expo.playInternal", scripts, () => {
  const options = {
    runtime: android,
    keystore: "keystore",
    password: "password",
    serviceAccount: "play",
  };

  const step = Expo.playInternal(options);

  it("signs with the upload key, releases to the internal track and leaves no key behind", () => {
    const ran = run(step, { values });
    expect(ran.status).toBe(0);
    const properties = ran.read(".fake/gradle.properties")!;
    expect(properties).toMatch(/^android\.injected\.signing\.store\.file=\/\S+\/upload\.p12$/m);
    expect(properties).toContain("android.injected.signing.store.password=secret:password");
    expect(properties).toContain("android.injected.signing.key.alias=upload");
    expect(ran.read(".fake/init.gradle")).toContain(
      "android.ndkVersion = rootProject.ext.ndkVersion",
    );
    expect(existsSync(join(ran.repo, "android/gradle.properties"))).toBe(false);
    expect(ran.calls.at(-1)).toBe(
      "gplay / release --package dev.example.hop --track internal --bundle android/app/build/outputs/bundle/release/app-release.aab --wait",
    );
    expect(ran.read(".fake/gplay-account")).toBe(`${ran.repo}/.fake/secret-play`);
    expect(task(step).pointOfNoReturn).toBe(true);
    expect(ran.calls.at(-2)).toBe("calder-pass / ");
  });

  it("releases nothing once Calder stopped it before its point of no return", () => {
    const ran = run(step, { values, world: { pass: 1 } });
    expect(ran.status).toBe(1);
    expect(ran.calls.some((call) => call.startsWith("gplay"))).toBe(false);
  });

  it("installs in an app's directory that has its own lockfile", () => {
    const ran = run(Expo.playInternal({ ...options, dir: "mobile", ownLockfile: true }), {
      dir: "mobile",
      values,
    });

    expect(ran.status).toBe(0);
    expect(ran.calls[0]).toBe("pnpm / --dir mobile install --frozen-lockfile");
    expect(ran.calls.at(-1)).toMatch(/^gplay \/mobile release /);
  });

  it("installs with Bun for an app that installs with Bun, at the root or in its own directory", () => {
    const root = run(Expo.playInternal({ ...options, packageManager: "bun" }), { values });
    expect(root.status).toBe(0);
    expect(root.calls[0]).toBe("bun / install --frozen-lockfile");

    const app = run(
      Expo.playInternal({ ...options, dir: "mobile", ownLockfile: true, packageManager: "bun" }),
      { dir: "mobile", values },
    );

    expect(app.status).toBe(0);
    expect(app.calls[0]).toBe("bun / --cwd=mobile install --frozen-lockfile");
    expect(app.calls.at(-1)).toMatch(/^gplay \/mobile release /);
  });

  it("bundles the JavaScript in a Gradle run before the one that compiles", () => {
    const ran = run(step, { values });
    expect(ran.status).toBe(0);
    const gradle = ran.calls.filter((call) => call.startsWith("gradlew"));
    expect(gradle.map((call) => call.split(" ").at(-1))).toEqual([
      ":app:createBundleReleaseJsAndAssets",
      ":app:bundleRelease",
    ]);
  });

  it("compiles the native libraries at its width, which ninja would otherwise take from the host", () => {
    const ran = run(step, { values });
    expect(ran.status).toBe(0);
    const ninja = ran.calls.filter((call) => call.startsWith("ninja"));
    expect(ninja).toEqual(["ninja /android -j4 -C app/.cxx", "ninja /android -j4 -C app/.cxx"]);
  });

  it("compiles nothing when the Android SDK holds no CMake or more than one", () => {
    for (const cmakes of [[], ["3.22.1", "3.31.6"]]) {
      const ran = run(step, { values, world: { cmakes } });
      expect(ran.status).toBe(1);
      expect(ran.stderr).toContain("expected one CMake in");
      expect(ran.calls.some((call) => call.startsWith("gradlew"))).toBe(false);
    }
  });

  it("commits without sending the app's changes to review when asked", () => {
    const ran = run(Expo.playInternal({ ...options, changesNotSentForReview: true }), { values });
    expect(ran.status).toBe(0);
    expect(ran.calls.at(-1)).toBe(
      "gplay / release --package dev.example.hop --track internal --bundle android/app/build/outputs/bundle/release/app-release.aab --changes-not-sent-for-review",
    );
  });

  it("uploads without asking Calder when it finishes when superseded", () => {
    const finishes = Expo.playInternal({ ...options, finishesWhenSuperseded: true });
    const ran = run(finishes, { values, world: { pass: 1 } });
    expect(ran.status).toBe(0);
    expect(task(finishes).pointOfNoReturn).toBe(false);
    expect(ran.calls.some((call) => call.startsWith("calder-pass"))).toBe(false);
    expect(ran.calls.at(-1)).toMatch(/^gplay \/ release /);
  });

  it("fails with its noRetryCode when gplay says Play refused the commit for the Console's state", () => {
    const ran = run(step, { values, world: { gplay: 6 } });
    expect(task(step).noRetryCode).toBe(6);
    expect(ran.status).toBe(6);
    expect(run(step, { values, world: { gplay: 10 } }).status).toBe(10);
  });

  it("gives Gradle a versionCode in minutes since 1970", () => {
    const before = Math.floor(Date.now() / 60_000);
    const ran = run(step, { values });
    const code = Number(/build (\d+) of dev\.example\.hop/.exec(ran.stdout)?.[1]);
    expect(code).toBeGreaterThanOrEqual(before);
    expect(code).toBeLessThanOrEqual(before + 1);
  });

  it("embeds the runtime version CI computed, although the build computes another itself", () => {
    // As hopwatch's did once masked-view's build.gradle rewrote its own AndroidManifest.xml.
    const ran = run(step, { values, world: { embedded: { android: "rv-rewritten" } } });
    expect(ran.status).toBe(0);
    expect(ran.read("android/app/build/outputs/bundle/release/app-release.aab")).toBe("rv-android");
    expect(ran.calls.at(-1)).toMatch(/^gplay \/ release /);
  });

  it("builds nothing when this host's install has another runtime version than CI computed", () => {
    const ran = run(step, { values, world: { runtimes: { android: "rv-host" } } });
    expect(ran.status).toBe(1);
    expect(ran.stderr).toContain(
      "Android on this host has the runtime version rv-host, but CI computed rv-android",
    );
    expect(ran.calls.some((call) => call.startsWith("gradlew"))).toBe(false);
    expect(ran.calls.some((call) => call.startsWith("gplay"))).toBe(false);
  });

  it("releases nothing when the bundle embeds another runtime version", () => {
    const ran = run(step, {
      values,
      world: { embedded: { android: "rv-stale" }, override: false },
    });

    expect(ran.status).not.toBe(0);
    expect(ran.stderr).toContain(
      "the build has the runtime version rv-stale, but CI computed rv-android",
    );
    expect(ran.calls.some((call) => call.startsWith("gplay"))).toBe(false);
    expect(ran.calls.some((call) => call.startsWith("calder-pass"))).toBe(false);
  });

  it("runs on the tower unless told otherwise, keyed by the runtime version alone", () => {
    const def = task(step);
    // A newer run of the same key takes the result, although the build waits for a deploy.
    expect(def.reuse).toBe("key");
    expect(def.platform).toBe("x86_64-linux");
    // Never in the controller's own slots, whose host has no Android SDK.
    expect(def.offload).toBe("always");

    const mac = Expo.playInternal({
      platform: "aarch64-darwin",
      runtime: android,
      keystore: "k",
      password: "p",
      serviceAccount: "s",
    });

    expect(task(mac).platform).toBe("aarch64-darwin");
    expect(def.inputs).toEqual(Files.of());
    expect(def.lease).toBe("play");
    expect(Object.keys(def.secrets).toSorted()).toEqual([
      "GPLAY_SERVICE_ACCOUNT_JSON",
      "UPLOAD_KEYSTORE",
      "UPLOAD_KEYSTORE_PASSWORD",
    ]);
  });
});

describe("Expo.playPromote", scripts, () => {
  const options = {
    package: "dev.example.hop",
    versionCode: 29950692,
    track: "production",
    serviceAccount: "play",
  };

  const step = Expo.playPromote(options);

  it("releases the build it names to the track, to every user, in one edit", () => {
    const ran = run(step);
    expect(ran.status).toBe(0);
    expect(ran.calls.filter((call) => call.startsWith("gplay"))).toEqual([
      "gplay / edits create --package dev.example.hop --output json",
      'gplay / tracks update --package dev.example.hop --edit edit-7 --track production --releases [{"versionCodes":["29950692"],"status":"completed"}]',
      "gplay / edits commit --package dev.example.hop --edit edit-7",
    ]);
    expect(ran.read(".fake/gplay-account")).toBe(`${ran.repo}/.fake/secret-play`);
  });

  it("rolls out to a share of users, and commits without review when asked", () => {
    const staged = Expo.playPromote({ ...options, rollout: 0.2, changesNotSentForReview: true });
    const ran = run(staged);
    expect(ran.status).toBe(0);
    expect(ran.calls).toContain(
      'gplay / tracks update --package dev.example.hop --edit edit-7 --track production --releases [{"versionCodes":["29950692"],"status":"inProgress","userFraction":0.2}]',
    );
    expect(ran.calls.at(-1)).toBe(
      "gplay / edits commit --package dev.example.hop --edit edit-7 --changes-not-sent-for-review",
    );
  });

  it.effect("takes the versionCode from a step's value, such as the run's input", () =>
    Effect.gen(function* () {
      const chosen = Task.make("version-code", {
        run: cmd`true`,
        value: { path: "code.json", schema: Schema.Number },
      });

      const promote = Expo.playPromote({ ...options, versionCode: chosen });
      const ran = run(promote, { values: { "version-code": 31000000 } });
      expect(ran.status).toBe(0);
      expect(ran.calls.find((call) => call.includes("tracks update"))).toContain(
        '"versionCodes":["31000000"]',
      );

      const plan = yield* Calder.plan(
        Calder.project({ rules: [On.manual({}, [promote])] }),
        Event.manual({}),
      );

      expect(plan.get("play-production")?.needs).toEqual(["version-code"]);
    }),
  );

  it("refuses a versionCode that isn't a number before it opens an edit", () => {
    const chosen = Task.make("version-code", {
      run: cmd`true`,
      value: { path: "code.json", schema: Schema.String },
    });

    const bad = run(Expo.playPromote({ ...options, versionCode: chosen }), {
      values: { "version-code": "latest" },
    });

    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain('the versionCode to promote is "latest", not a number');
    expect(bad.calls.some((call) => call.startsWith("gplay"))).toBe(false);
  });

  const gplayCalls = (ran: Ran) =>
    ran.calls.filter((call) => call.startsWith("gplay")).map((call) => call.split(" ")[3]);

  it("removes its edit when Play refuses the track, and fails with its noRetryCode", () => {
    const ran = run(step, { world: { gplay: 6 } });
    expect(ran.status).toBe(6);
    expect(task(step).noRetryCode).toBe(6);
    expect(ran.calls.at(-1)).toBe(
      "gplay / edits delete --package dev.example.hop --edit edit-7 --confirm",
    );
    expect(ran.calls.some((call) => call.includes("edits commit"))).toBe(false);
  });

  it("fails at once with the Console's refusal of the commit, and removes its edit", () => {
    const ran = run(step, { world: { commits: { fails: 1, exit: 6 } } });
    expect(ran.status).toBe(6);
    expect(gplayCalls(ran)).toEqual(["create", "update", "commit", "delete"]);
    expect(ran.stderr.trim().split("\n").at(-1)).toBe("Error: commit refused");
  });

  it("tries once more when the commit fails otherwise, as when another edit replaced its own", () => {
    const ran = run(step, { world: { commits: { fails: 1, exit: 1 } } });
    expect(ran.status).toBe(0);
    expect(gplayCalls(ran)).toEqual([
      "create",
      "update",
      "commit",
      "delete",
      "create",
      "update",
      "commit",
    ]);
    const twice = run(step, { world: { commits: { fails: 2, exit: 1 } } });
    expect(twice.status).toBe(1);
    expect(gplayCalls(twice)).toEqual([
      "create",
      "update",
      "commit",
      "delete",
      "create",
      "update",
      "commit",
      "delete",
    ]);
  });

  it("refuses a rollout outside (0, 1] where the pipeline defines it", () => {
    expect(() => Expo.playPromote({ ...options, rollout: 0 })).toThrow(
      "play-production: rollout 0 is not above 0 and at most 1",
    );
    expect(() => Expo.playPromote({ ...options, rollout: 1.5 })).toThrow("rollout 1.5");
    expect(() => Expo.playPromote({ ...options, rollout: Number.NaN })).toThrow("rollout NaN");
  });

  it("runs every time on an agent with gplay, holding a lease named after it", () => {
    const def = task(step);
    expect(step.name).toBe("play-production");
    expect(def.lease).toBe("play-production");
    expect(def.reuse).toBe("never");
    expect(def.platform).toBe("x86_64-linux");
    expect(def.offload).toBe("always");
    expect(def.inputs).toEqual(Files.of());
    expect(Object.keys(def.secrets)).toEqual(["GPLAY_SERVICE_ACCOUNT_JSON"]);
    expect(task(Expo.playPromote({ ...options, name: "play-release" })).lease).toBe("play-release");
  });
});

describe("an Expo app with two channels", () => {
  it.effect("names each channel's store builds and their leases apart", () =>
    Effect.gen(function* () {
      const play = { keystore: "keystore", password: "password", serviceAccount: "play" };

      const prodIos = Expo.runtimeVersion("ios", {
        shell,
        setup: install,
        name: "runtime-ios-prod",
      });

      const prodAndroid = Expo.runtimeVersion("android", {
        shell,
        setup: install,
        name: "runtime-android-prod",
      });

      const steps = [
        Expo.testflight({ runtime: ios, appId: "123", appStoreConnect }),
        Expo.testflight({
          runtime: prodIos,
          appId: "123",
          appStoreConnect,
          name: "testflight-prod",
        }),
        Expo.playInternal({ ...play, runtime: android }),
        Expo.playInternal({ ...play, runtime: prodAndroid, name: "play-prod" }),
      ];

      const plan = yield* Calder.plan(
        Calder.project({ rules: [On.push("main", steps)] }),
        Event.push("main"),
      );

      expect(
        ["testflight", "testflight-prod", "play", "play-prod"].map(
          (name) => [name, task(plan.get(name)!.step).lease] as const,
        ),
      ).toEqual([
        ["testflight", "testflight"],
        ["testflight-prod", "testflight-prod"],
        ["play", "play"],
        ["play-prod", "play-prod"],
      ]);
    }),
  );
});

describe("an Expo release pipeline", () => {
  it.effect("exports on the tower from the tower's install, and refuses the controller's", () =>
    Effect.gen(function* () {
      const update = Expo.exportUpdate({ ...tower, setup: towerInstall });

      const plan = yield* Calder.plan(
        Calder.project({ rules: [On.push("main", [ios, android, update])] }),
        Event.push("main"),
      );

      expect(plan.get("ota-export")?.needs).toEqual(["install-tower"]);
      const wrong = Expo.exportUpdate({ shell, setup: install });

      const error = yield* Effect.flip(
        Calder.plan(Calder.project({ rules: [On.push("main", [wrong])] }), Event.push("main")),
      );

      expect(error.message).toContain(
        `"ota-export" runs on x86_64-linux but its setup "install" on the controller's platform`,
      );
    }),
  );
});
