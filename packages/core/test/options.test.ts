import { describe, expect, it } from "@effect/vitest";
import { cmd, Deploy, Files, Flake, Nix, Secret, Setup, Task } from "#/index.ts";

const flake = Flake.make({ packages: ["system"], checks: [], devShells: [] });

describe("a setup", () => {
  it("takes no secret, since its tasks start from what it leaves and run where a secret may not go", () => {
    expect(() =>
      Setup.make("install", {
        inputs: Files.of("package.json"),
        run: cmd`install`,
        // @ts-expect-error: only tasks and actions have secrets
        secrets: { TOKEN: Secret.file("token") },
      }),
    ).toThrow(`Setup.make("install"): this Calder doesn't know the option "secrets"`);
  });
});

describe("an option inside an option", () => {
  it("fails where a ci.ts misspells it, naming it", () => {
    const system = Nix.build(flake.packages.system);

    expect(() =>
      // @ts-expect-error: `url` is a misspelling of `urls`
      Deploy.host({ host: "tower", system, probes: { url: ["https://tower"] } }),
    ).toThrow(`Deploy.host probes("deploy-tower"): this Calder doesn't know the option "url"`);

    expect(() =>
      // @ts-expect-error: `unit` is a misspelling of `units`
      Deploy.trial({ host: "tower", system, probes: { unit: ["sshd.service"] } }),
    ).toThrow(`Deploy.trial probes("trial-tower"): this Calder doesn't know the option "unit"`);

    expect(() =>
      // @ts-expect-error: `within` belongs in `probes`
      Deploy.promote({ host: "tower", system, within: "1 minute" }),
    ).toThrow(`Deploy.promote("deploy-tower"): this Calder doesn't know the option "within"`);

    expect(() =>
      // @ts-expect-error: `splits` is a misspelling of `split`
      Task.make("test", { run: cmd`true`, shards: { count: 2, splits: Files.all() } }),
    ).toThrow(`Task.make shards("test"): this Calder doesn't know the option "splits"`);

    expect(() =>
      // @ts-expect-error: `mem` is a misspelling of `memory`
      Nix.build(flake.packages.system, { reserve: { agent: "dev-hauke", mem: 1 } }),
    ).toThrow(`Nix.build reserve("system"): this Calder doesn't know the option "mem"`);

    expect(() =>
      // @ts-expect-error: `typed` is a misspelling of `types`
      Files.imports("src/**", { typed: true }),
    ).toThrow(`Files.imports: this Calder doesn't know the option "typed"`);
  });
});
