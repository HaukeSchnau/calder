import { describe, expect, it } from "@effect/vitest";
import { execFile, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";

const main = new URL("../src/main.ts", import.meta.url).pathname;
const modules = new URL("../../../nix/modules/", import.meta.url).pathname;
const bun = spawnSync("bun", ["--version"]).status === 0;
const run = promisify(execFile);

/**
 * How the hosts start `calder agent`, besides `--url` and `--token-file`: as Calder's agent.nix and
 * darwin-agent.nix build it, and as fleet builds m1's (services/apple-builder/operations/calder-agent.nix).
 */
const hosts: Record<string, ReadonlyArray<string>> = {
  "agent.nix, deploys only, as srv-1's": [
    "--name",
    "srv-1",
    "--slots",
    "0",
    "--workspaces",
    "/tmp",
    "--deploys",
    "srv-1",
    "--switch",
    "/bin/calder-switch",
  ],
  "agent.nix with fleet's memory budget, as tower's": [
    "--name",
    "tower",
    "--slots",
    "2",
    "--memory",
    "8589934592",
    "--each",
    "1073741824",
    "--workspaces",
    "/tmp",
    "--units",
    "/run/jobs",
    "--deploys",
    "tower",
    "--switch",
    "/bin/calder-switch",
  ],
  "agent.nix with a memory gate, as dev-hauke's before fleet's budgets": [
    "--name",
    "dev-hauke-tasks",
    "--slots-file",
    "/run/calder-tasks/slots",
    "--workspaces",
    "/tmp",
    "--units",
    "/run/jobs",
    "--portable-only",
    "--deploys",
    "dev-hauke",
    "--switch",
    "/bin/calder-switch",
  ],
  "darwin-agent.nix": [
    "--name",
    "mbp",
    "--slots",
    "0",
    "--workspaces",
    "/tmp",
    "--deploys",
    "mbp",
    "--switch",
    "/bin/calder-switch",
  ],
  "fleet's m1": [
    "--name",
    "m1",
    "--slots",
    "2",
    "--workspaces",
    "/tmp",
    "--admission",
    "/bin/builder-control",
    "--units",
    "/tmp/jobs",
    "--sandbox",
    "/bin/job",
    "--deploys",
    "m1",
    "--switch",
    "/bin/calder-switch",
  ],
};

/**
 * The flags of `calder agent` that agents of every Calder a controller may still publish know. Agents run
 * the controller's Calder (agent-follow.nix), so a unit that passes a flag it doesn't know yet restarts
 * on it until the controller restarts, maybe a day later, as on 2 Dec with `--memory`.
 */
const known = new Set([
  "--url",
  "--token-file",
  "--name",
  "--slots",
  "--slots-file",
  "--memory",
  "--each",
  "--workspaces",
  "--admission",
  "--units",
  "--sandbox",
  "--portable-only",
  "--deploys",
  "--switch",
]);

/** The flags Calder's agent modules pass `calder agent`. */
const moduleFlags = () => {
  const linux = readFileSync(`${modules}agent.nix`, "utf8");
  const start = linux.indexOf('"agent"');
  const unit = linux.slice(start, linux.indexOf("Restart =", start));
  const darwin = readFileSync(`${modules}darwin-agent.nix`, "utf8");

  return new Set([...`${unit}\n${darwin}`.matchAll(/"(--[^"=\s]+)/g)].map((m) => m[1]!));
};

describe.skipIf(!bun)("the command lines the hosts start their agents with", () => {
  it("parse, so each agent goes on to read its token", async () => {
    const outputs = await Promise.all(
      Object.values(hosts).map((args) =>
        run(
          "bun",
          [
            main,
            "agent",
            "--url",
            "http://127.0.0.1:9",
            "--token-file",
            "/nonexistent/calder-agent-missing-token",
            ...args,
          ],
          { timeout: 60_000 },
        ).catch((e: { stdout: string; stderr: string }) => `${e.stdout}${e.stderr}`),
      ),
    );

    for (const [i, output] of outputs.entries())
      expect(output, Object.keys(hosts)[i]).toMatch(
        /ENOENT: no such file or directory, open '\/nonexistent\/calder-agent-missing-token'/,
      );
  }, 60_000);

  it("pass only flags this Calder and every agent before it know", async () => {
    const help = (await run("bun", [main, "agent", "--help"])).stdout;
    const own = help.slice(help.indexOf("\nFLAGS"), help.indexOf("\nGLOBAL FLAGS"));
    const takes = new Set([...own.matchAll(/^ {2}(--\S+)/gm)].map((m) => m[1]!));
    const flags = moduleFlags();
    expect(flags).toContain("--url");

    for (const flag of flags) {
      expect(
        takes.has(flag),
        `the agent modules pass ${flag}, which calder agent doesn't take`,
      ).toBe(true);
      expect(
        known.has(flag),
        `the agent modules pass ${flag}, which an agent running an older controller's Calder doesn't know: pass the setting in the unit's environment with Flag.withFallbackConfig, as CALDER_EVALUATION_STORE does for --evaluation-store, or wait until the controllers run a Calder that knows it and add it to \`known\``,
      ).toBe(true);
    }
  }, 60_000);

  it("reads CALDER_BUILD_MIN_FREE and validates --build-min-free as positive bytes", async () => {
    const base = [
      main,
      "agent",
      "--url",
      "http://127.0.0.1:9",
      "--token-file",
      "/nonexistent/calder-agent-missing-token",
      ...hosts["agent.nix with fleet's memory budget, as tower's"]!,
    ];

    const fromEnv = await run("bun", base, {
      env: { ...process.env, CALDER_BUILD_MIN_FREE: "53687091200" },
      timeout: 60_000,
    }).catch((e: { stdout: string; stderr: string }) => `${e.stdout}${e.stderr}`);

    expect(fromEnv).toMatch(
      /ENOENT: no such file or directory, open '\/nonexistent\/calder-agent-missing-token'/,
    );

    const invalid = await run("bun", [...base, "--build-min-free", "0"], {
      timeout: 60_000,
    }).catch((e: { stdout: string; stderr: string }) => `${e.stdout}${e.stderr}`);

    expect(invalid).toContain("--build-min-free is bytes above 0");

    const reservedFromEnv = await run("bun", base, {
      env: {
        ...process.env,
        CALDER_BUILD_MIN_FREE: "53687091200",
        CALDER_RESERVED_BUILD_MIN_FREE: "16106127360",
      },
      timeout: 60_000,
    }).catch((e: { stdout: string; stderr: string }) => `${e.stdout}${e.stderr}`);

    expect(reservedFromEnv).toMatch(
      /ENOENT: no such file or directory, open '\/nonexistent\/calder-agent-missing-token'/,
    );

    const reservedZero = await run(
      "bun",
      [...base, "--build-min-free", "53687091200", "--reserved-build-min-free", "0"],
      { timeout: 60_000 },
    ).catch((e: { stdout: string; stderr: string }) => `${e.stdout}${e.stderr}`);

    expect(reservedZero).toContain("--reserved-build-min-free is bytes above 0");

    const reservedAlone = await run("bun", [...base, "--reserved-build-min-free", "16106127360"], {
      timeout: 60_000,
    }).catch((e: { stdout: string; stderr: string }) => `${e.stdout}${e.stderr}`);

    expect(reservedAlone).toContain("--reserved-build-min-free requires --build-min-free");

    const reservedNotLower = await run(
      "bun",
      [...base, "--build-min-free", "53687091200", "--reserved-build-min-free", "53687091200"],
      { timeout: 60_000 },
    ).catch((e: { stdout: string; stderr: string }) => `${e.stdout}${e.stderr}`);

    expect(reservedNotLower).toContain("--reserved-build-min-free must be below --build-min-free");
  }, 60_000);
});
