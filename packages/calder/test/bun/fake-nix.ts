// A stand-in for `nix` in the agent's Bun tests (agent-units.ts, push-roots.ts), run as `nix ...`:
// `build --out-link <link> -- <drvs>` links each derivation and registers the link in $FAKE_REGISTRY, as Nix
// registers an indirect root (Roots `registration`), except a derivation named `unrootable`. `copy` writes
// its arguments to $FAKE_OUT/nix, or, for a `slow` derivation, its pid to $FAKE_OUT/nix-slow.pid and runs
// 60 s, ignoring SIGTERM for a `stubborn` one.
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as Roots from "#/Roots.ts";

const args = process.argv.slice(2);
const out = process.env.FAKE_OUT!;
const drvs = args.slice(args.indexOf("--") + 1);

if (args.includes("build")) {
  if (drvs.some((drv) => drv.endsWith("-unrootable.drv"))) process.exit(1);
  const link = args[args.indexOf("--out-link") + 1]!;
  mkdirSync(dirname(link), { recursive: true });

  drvs.forEach((drv, i) => {
    const at = i === 0 ? link : `${link}-${i}`;
    symlinkSync(drv, at);
    symlinkSync(at, join(process.env.FAKE_REGISTRY!, Roots.registration(at)));
  });
} else if (args.join(" ").includes("slow")) {
  writeFileSync(join(out, "nix-slow.pid"), String(process.pid));

  if (args.join(" ").includes("stubborn")) process.on("SIGTERM", () => {});

  await Bun.sleep(60_000);
} else writeFileSync(join(out, "nix"), `${args.join(" ")}\n`);
