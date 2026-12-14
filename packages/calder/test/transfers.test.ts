import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vite-plus/test";

interface Took {
  readonly ms: number;
  readonly value?: unknown;
  readonly error?: string;
}

interface Transfers {
  readonly away: number;
  readonly kept: string;
  readonly fetched: Took;
  readonly downloaded: Took;
  readonly uploaded: Took;
  readonly broken: Took;
  readonly refused: Took;
}

// A URL, not a joined path, so that CI's test step follows the script's imports into the controller and
// the worker and runs this test again when they change.
const script = fileURLToPath(new URL("./bun/transfers.ts", import.meta.url));

// Every srv-2 switch restarts the controller, which answered nothing for up to 86 s from 9 to 13 Dec: a git
// fetch gave up after 14 s, and a download or upload at once (studienbuch-3058's ota-export, 11 Dec).
describe("an agent's worker, while the controller is away", () => {
  let transfers: Transfers;
  let stdout: string;

  // The server and fetch are Bun's, which vitest's Node lacks. No skip without Bun: the devshell has it.
  beforeAll(() => {
    const ran = spawnSync("bun", [script], { encoding: "utf8", timeout: 90_000 });

    if (ran.status !== 0) throw new Error(`transfers.ts failed: ${ran.error ?? ran.stderr}`);
    stdout = ran.stdout;
    transfers = JSON.parse(stdout.trim().split("\n").at(-1)!) as Transfers;
  }, 120_000);

  it("fetches the revision once the controller is back", () => {
    expect(transfers.fetched).toMatchObject({ value: "commit\n" });
    expect(transfers.fetched.ms).toBeGreaterThanOrEqual(transfers.away);
  });

  it("downloads an input once the controller is back", () => {
    expect(transfers.downloaded).toMatchObject({ value: `${transfers.kept}/` });
    expect(transfers.downloaded.ms).toBeGreaterThanOrEqual(transfers.away);
  });

  it("uploads an output once the controller is back", () => {
    expect(transfers.uploaded).toMatchObject({
      value: { path: "/nix/store/00000000000000000000000000000000-out", content: "an output" },
    });
    expect(transfers.uploaded.ms).toBeGreaterThanOrEqual(transfers.away);
  });

  it("fails a download that the controller's tar broke off, rather than unpacking less", () => {
    expect(transfers.broken.error).toContain(
      "fetching /nix/store/00000000000000000000000000000000-gone failed",
    );
    // The controller says why.
    expect(stdout).toMatch(/tar of \/nix\/store\/0{32}-gone for job 0a1b exited 2: .*gone/);
  });

  // An output can be gigabytes: sending it again doesn't change the controller's answer.
  it("fails an upload the controller refuses at once", () => {
    expect(transfers.refused.error).toContain("uploading a bad name failed: 400 bad name");
    expect(transfers.refused.ms).toBeLessThan(2_000);
  });
});
