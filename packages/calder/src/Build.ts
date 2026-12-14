import { readFileSync } from "node:fs";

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
