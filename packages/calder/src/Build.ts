import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * This install's Calder build: the start of its source's content hash, which `nix/package.nix` writes,
 * or "dev" in a checkout. Agents report theirs so people see what each one runs, and a pipeline that
 * fails to load names it, since its std can be older than the one the pipeline was written for.
 */
export const id = (() => {
  try {
    return readFileSync(new URL("../../../build", import.meta.url), "utf8").trim();
  } catch {
    return "dev";
  }
})();

/**
 * The argv that starts this install's Calder. The package's wrapper (nix/package.nix) carries Bun's flags
 * in one /nix/store path, as a Mac's sandbox command (`calder agent --sandbox`) requires of every argument.
 * A checkout runs Bun with the flags it started with.
 */
export const command = (() => {
  const wrapper = fileURLToPath(new URL("../../../../../bin/calder", import.meta.url));

  return id !== "dev" && existsSync(wrapper)
    ? [wrapper]
    : [process.argv[0]!, ...process.execArgv, process.argv[1]!];
})();
