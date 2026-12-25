import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import {
  Action,
  Cmd,
  Deploy,
  Event,
  Files,
  Calder,
  Nix,
  On,
  Report,
  Secret,
  Setup,
  Step,
  Task,
  cmd,
} from "#/index.ts";
import { comment, flake, gate, project, promote, qa, release, smoke } from "./fixtures.ts";

const names = (plan: Calder.Plan) => plan.steps.map((s) => s.name);

describe("Calder.plan", () => {
  it("rejects misspelled pull request options", () => {
    expect(() =>
      // @ts-expect-error: the filter is named when
      On.pullRequest({ wen: Files.all() }, [qa]),
    ).toThrow(`On.pullRequest: this Calder doesn't know the option "wen"`);
  });

  it.effect("filters rules before expanding their targets and dependencies", () =>
    Effect.gen(function* () {
      const when = Files.of("boot");
      const prepare = Task.make("prepare", { run: cmd`prepare` });
      const drill = Task.make("drill", { after: [prepare], run: cmd`drill` });

      const pipeline = Calder.project({
        rules: [On.pullRequest({ when }, [drill, qa]), On.pullRequest([qa])],
      });

      for (const event of [Event.pullRequest({ number: 1 }), Event.check({ ref: "train" })]) {
        const skipped = yield* Calder.plan(pipeline, event, { unchanged: new Set([when]) });
        expect(skipped.runs(drill)).toBe(false);
        expect(skipped.runs(prepare)).toBe(false);
        expect(skipped.get(qa)?.target).toBe(true);
        const unknown = yield* Calder.plan(pipeline, event);
        expect(unknown.runs(drill)).toBe(true);
        expect(unknown.runs(prepare)).toBe(true);
      }
    }),
  );

  it.effect("leaves a rule out of pull requests and merge trains into its notInto branch", () =>
    Effect.gen(function* () {
      const pipeline = Calder.project({
        rules: [On.pullRequest([qa]), On.pullRequest({ notInto: "main" }, [release])],
      });

      const events = (base: string) => [
        Event.pullRequest({ number: 1, base }),
        Event.check({ ref: "calder/check/train", base }),
      ];

      for (const event of events("main"))
        expect(names(yield* Calder.plan(pipeline, event))).toEqual(["qa"]);

      for (const event of [...events("production"), ...events("feat/main")])
        expect(names(yield* Calder.plan(pipeline, event))).toEqual(["qa", "release"]);
    }),
  );

  it.effect("rejects even optional pull request filters with only exclusions", () =>
    Effect.gen(function* () {
      const when = Files.optional(Files.glob("!docs/**"));
      const pipeline = Calder.project({ rules: [On.pullRequest({ when }, [qa])] });

      const error = yield* Calder.plan(pipeline, Event.pullRequest({ number: 1 })).pipe(
        Effect.flip,
      );

      expect(error.message).toContain("On.pullRequest's when has globs that only leave files out");
    }),
  );

  it.effect("pull requests never deploy", () =>
    Effect.gen(function* () {
      const plan = yield* Calder.plan(project, Event.pullRequest({ number: 57 }));
      expect(plan.trust).toBe("pr");
      expect(plan.reuse).toBe("all");
      expect(plan.runs(qa)).toBe(true);
      expect(plan.runs(promote)).toBe(false);
      expect(names(plan).toSorted()).toEqual([
        "comment",
        "gate",
        "preview",
        "qa",
        "release",
        "smoke",
      ]);
    }),
  );

  it.effect("the deploy needs the release and waits for the checks", () =>
    Effect.gen(function* () {
      const plan = yield* Calder.plan(project, Event.push("main"));
      expect(plan.trust).toBe("trusted");
      expect(plan.reuse).toBe("all");
      expect(plan.needs(promote)).toEqual([release]);
      expect(plan.waitsFor(promote)).toEqual(expect.arrayContaining([qa, gate]));
      expect(names(plan).indexOf("promote")).toBe(names(plan).length - 1);
    }),
  );

  it.effect("a task reused by key may run after an action, but not read one", () =>
    Effect.gen(function* () {
      const deployed = Action.make("deployed", {}, function* () {
        return "https://example.org";
      });

      const after = (reuse?: "key") =>
        Task.make(`after-${reuse ?? "default"}`, {
          run: cmd`./upload`,
          after: [deployed],
          ...(reuse === undefined ? {} : { reuse }),
        });

      const reads = Task.make("reads", { run: cmd`./smoke ${deployed}`, reuse: "key" });
      const keyed = after("key");
      const unkeyed = after();
      const then = Task.make("then", { run: cmd`./smoke`, after: [keyed] });

      const plan = yield* Calder.plan(
        Calder.project({ rules: [On.push("main", [keyed, unkeyed, reads, then])] }),
        Event.push("main"),
      );

      expect(plan.get(keyed)?.neverReuse).toBe(false);
      expect(plan.get(unkeyed)?.neverReuse).toBe(true);
      expect(plan.get(reads)?.neverReuse).toBe(true);
      // A step after it still runs after the action.
      expect(plan.get(then)?.neverReuse).toBe(true);
    }),
  );

  it.effect("tasks downstream of an action are never reused", () =>
    Effect.gen(function* () {
      const plan = yield* Calder.plan(project, Event.pullRequest({ number: 1 }));
      expect(plan.get(smoke)?.neverReuse).toBe(true);
      expect(plan.get(qa)?.neverReuse).toBe(false);
      expect(plan.get(comment)?.exits).toEqual(["qa"]);
    }),
  );

  it.effect("schedules and manual runs", () =>
    Effect.gen(function* () {
      const nightly = yield* Calder.plan(project, Event.schedule("0 3 * * *"));
      expect(names(nightly)).toEqual(["qa"]);
      expect(nightly.reuse).toBe("none");
      expect(nightly.schedules).toEqual(["0 3 * * *"]);
      const manual = yield* Calder.plan(project, Event.manual({ reason: "hotfix" }));
      expect(manual.runs(promote)).toBe(true);
      const bad = yield* Effect.exit(Calder.plan(project, Event.manual({ reason: 1 })));
      expect(String(bad)).toContain("no manual rule takes");
    }),
  );

  it.effect("a manual run starts only the manual rules its inputs match", () =>
    Effect.gen(function* () {
      const ios = Task.make("ios", { run: cmd`ios` });
      const android = Task.make("android", { run: cmd`android` });
      const any = Task.make("any", { run: cmd`any` });

      const apps = Calder.project({
        rules: [
          On.manual({ inputs: { release: Schema.Literal("ios") } }, [ios]),
          On.manual({ inputs: { release: Schema.Literal("android") } }, [android]),
          On.manual([any]),
        ],
      });

      expect(
        names(yield* Calder.plan(apps, Event.manual({ release: "android" }))).toSorted(),
      ).toEqual(["android", "any"]);
      expect(names(yield* Calder.plan(apps, Event.manual()))).toEqual(["any"]);
    }),
  );

  it.effect("rejects grants in pull-request rules even without types", () =>
    Effect.gen(function* () {
      const sneaky = Calder.project({ rules: [On.pullRequest([promote as never])] });
      const exit = yield* Effect.exit(Calder.plan(sneaky, Event.pullRequest({ number: 2 })));
      expect(String(exit)).toContain("don't run steps with grants");
    }),
  );

  it.effect("a push the controller doesn't trust runs its push rules like a pull request", () =>
    Effect.gen(function* () {
      const secret = Task.make("secret", { run: cmd`cat ${Secret.file("token")}` });
      const rules = Calder.project({ rules: [On.push("*", [qa]), On.push("main", [secret])] });

      const checks = yield* Calder.plan(rules, Event.push("renovate"), { trust: "pr" });
      expect(checks.trust).toBe("pr");
      expect(names(checks)).toEqual(["qa"]);

      const deploys = yield* Effect.exit(Calder.plan(project, Event.push("main"), { trust: "pr" }));
      expect(String(deploys)).toContain(
        `this push to main has code Calder doesn't trust, so it runs like a pull request, without steps with grants or secrets, but "promote" has them`,
      );

      const secrets = yield* Effect.exit(Calder.plan(rules, Event.push("main"), { trust: "pr" }));
      expect(String(secrets)).toContain(`but "secret" has them: the secret "token"`);
    }),
  );

  it.effect("previews read secrets on same-repo pull requests only", () =>
    Effect.gen(function* () {
      const deploy = Task.make("deploy-preview", {
        after: [qa],
        run: cmd`deploy pr-${Cmd.pullRequest} ${Secret.file("token")}`,
      });

      const withPreview = Calder.project({ rules: [On.pullRequest([qa]), On.preview([deploy])] });
      const same = yield* Calder.plan(withPreview, Event.pullRequest({ number: 3 }));
      expect(same.trust).toBe("pr");
      expect(same.get(deploy)?.preview).toBe(true);
      expect(same.get(qa)?.preview).toBe(false);
      const fork = yield* Calder.plan(withPreview, Event.pullRequest({ number: 3, fork: true }));
      expect(fork.runs(deploy)).toBe(false);
      const check = yield* Calder.plan(withPreview, Event.check({ ref: "calder/check/local" }));
      expect(check.runs(deploy)).toBe(false);
    }),
  );

  it.effect("a preview never vouches for a step a plain pull-request rule runs", () =>
    Effect.gen(function* () {
      const secret = Task.make("secret", { run: cmd`cat ${Secret.file("token")}` });
      const both = Calder.project({ rules: [On.preview([secret]), On.pullRequest([secret])] });
      const exit = yield* Effect.exit(Calder.plan(both, Event.pullRequest({ number: 4 })));
      expect(String(exit)).toContain(
        `don't run steps with grants or secrets, but "secret" has them: the secret "token"`,
      );
      // A preview's deploy holds the pull request's own lease; a plain pull-request rule's may not hold any.
      const leased = Task.make("deploy", { lease: true, run: cmd`deploy` });

      const preview = yield* Calder.plan(
        Calder.project({ rules: [On.preview([leased])] }),
        Event.pullRequest({ number: 4 }),
      );

      expect(preview.get("deploy")?.preview).toBe(true);

      const plain = yield* Effect.exit(
        Calder.plan(
          Calder.project({ rules: [On.pullRequest([leased])] }),
          Event.pullRequest({ number: 4 }),
        ),
      );

      expect(String(plain)).toContain("don't run steps with grants");
    }),
  );

  it.effect("only a preview's task reaches hosts, and it stays in the pull request's sandbox", () =>
    Effect.gen(function* () {
      const e2e = Task.make("e2e", { reach: ["*.preview.example"], run: cmd`e2e` });

      const preview = yield* Calder.plan(
        Calder.project({ rules: [On.preview([e2e])] }),
        Event.pullRequest({ number: 5 }),
      );

      expect(preview.runs(e2e)).toBe(true);
      expect(preview.get(e2e)?.preview).toBe(false);

      const plain = yield* Effect.exit(
        Calder.plan(
          Calder.project({ rules: [On.pullRequest([e2e])] }),
          Event.pullRequest({ number: 5 }),
        ),
      );

      expect(String(plain)).toContain(`but "e2e" has them: it reaches *.preview.example`);

      const each = Task.make("each-e2e", {
        reach: ["*.preview.example"],
        each: Files.glob("*.e2e.ts"),
        run: (shard) => cmd`e2e ${shard.files.join(" ")}`,
        report: Report.junit("report.xml"),
      });

      const perFile = yield* Effect.exit(
        Calder.plan(
          Calder.project({ rules: [On.preview([each])] }),
          Event.pullRequest({ number: 5 }),
        ),
      );

      expect(String(perFile)).toContain(
        `"each-e2e" checks files one by one, and such a task can't reach hosts`,
      );
    }),
  );

  it.effect("a closed pull request runs its own rules as a trusted run", () =>
    Effect.gen(function* () {
      const destroy = Task.make("destroy-preview", {
        run: cmd`destroy pr-${Cmd.pullRequest} ${Secret.file("token")}`,
      });

      const closing = Calder.project({
        rules: [On.pullRequest([qa]), On.pullRequestClosed([destroy])],
      });

      const plan = yield* Calder.plan(closing, Event.pullRequestClosed({ number: 5 }));
      expect(plan.trust).toBe("trusted");
      expect(names(plan)).toEqual(["destroy-preview"]);
      expect(Event.pullRequestNumber(plan.event)).toBe(5);
    }),
  );

  it.effect("rejects two steps with one name, but merges identical builds", () =>
    Effect.gen(function* () {
      const a = Task.make("dup", { run: cmd`a` });
      const b = Task.make("dup", { run: cmd`b` });

      const dup = yield* Effect.exit(
        Calder.plan(Calder.project({ rules: [On.push("main", [a, b])] }), Event.push("main")),
      );

      expect(String(dup)).toContain(`two different steps are named "dup"`);

      const r1 = Nix.build(flake.packages.projectRelease);
      const r2 = Nix.build(flake.packages.projectRelease);
      const t = Task.make("t", { run: cmd`echo ${r2}` });

      const ok = yield* Calder.plan(
        Calder.project({ rules: [On.push("main", [r1, t])] }),
        Event.push("main"),
      );

      expect(names(ok)).toEqual(["projectRelease", "t"]);

      // Not ones that would go to different agents.
      const elsewhere = Nix.build(flake.packages.projectRelease, { prefer: "tower" });

      const both = yield* Effect.exit(
        Calder.plan(
          Calder.project({ rules: [On.push("main", [r1, elsewhere])] }),
          Event.push("main"),
        ),
      );

      expect(String(both)).toContain("two different steps are named");
    }),
  );

  it.effect("rejects cycles and contradictions", () =>
    Effect.gen(function* () {
      const contradiction = Action.make(
        "announce",
        { needs: { qa: Step.exit(qa) }, after: [qa] },
        function* () {},
      );

      const exit = yield* Effect.exit(
        Calder.plan(
          Calder.project({ rules: [On.push("main", [contradiction])] }),
          Event.push("main"),
        ),
      );

      expect(String(exit)).toContain("contradict each other");
    }),
  );

  it.effect("a task after others ended waits for them without passing or reading them", () =>
    Effect.gen(function* () {
      const deploy = (host: string, afterEnded: ReadonlyArray<Step.Any> = []) =>
        Task.make(`deploy-${host}`, {
          run: cmd`deploy ${host}`,
          after: [qa],
          afterEnded,
          lease: true,
        });

      const others = [deploy("mbp"), deploy("m1")];
      const last = deploy("srv-2", others);

      const plan = yield* Calder.plan(
        Calder.project({ rules: [On.push("main", [last])] }),
        Event.push("main"),
      );

      expect(plan.get(last)).toMatchObject({
        needs: [],
        after: ["qa"],
        exits: ["deploy-mbp", "deploy-m1"],
      });
      expect(names(plan).indexOf("deploy-srv-2")).toBe(names(plan).length - 1);
      // Pulled in like `after`, so the run deploys every host.
      expect(plan.runs(others[0]!)).toBe(true);
    }),
  );

  it.effect("a host deploy reads its system's build and runs only in trusted runs", () =>
    Effect.gen(function* () {
      const tower = Nix.build(flake.packages.projectRelease, { name: "tower" });

      const deploy = Deploy.host({
        host: "tower",
        system: tower,
        after: [qa],
        probes: { units: ["sshd.service"] },
      });

      const pipeline = Calder.project({
        rules: [On.push("main", [deploy]), On.pullRequest([deploy])],
      });

      const plan = yield* Calder.plan(pipeline, Event.push("main"));

      expect(plan.get(deploy)).toMatchObject({ kind: "deploy", needs: ["tower"], after: ["qa"] });
      expect(deploy.name).toBe("deploy-tower");

      const exit = yield* Effect.exit(Calder.plan(pipeline, Event.pullRequest({ number: 4 })));
      expect(String(exit)).toContain(
        `don't run steps with grants or secrets, but "deploy-tower" has them`,
      );
    }),
  );

  it.effect(
    "a promotion is a host deploy that waits for no apply, in trusted runs only, and a host deploy one that does",
    () =>
      Effect.gen(function* () {
        const tower = Nix.build(flake.packages.projectRelease, { name: "tower" });
        const promote = Deploy.promote({ host: "tower", system: tower, after: [qa] });
        const deploy = Deploy.host({ host: "tower", system: tower, name: "deploy-tower-waits" });

        const pipeline = Calder.project({
          rules: [On.push("main", [promote, deploy]), On.pullRequest([promote])],
        });

        const plan = yield* Calder.plan(pipeline, Event.push("main"));

        expect(plan.get(promote)).toMatchObject({
          kind: "deploy",
          needs: ["tower"],
          after: ["qa"],
        });
        expect(promote.name).toBe("deploy-tower");
        expect(promote.def).toMatchObject({ _tag: "Deploy", host: "tower", promote: true });
        expect(deploy.def).not.toHaveProperty("promote");
        expect(deploy.def).not.toHaveProperty("trial");

        const exit = yield* Effect.exit(Calder.plan(pipeline, Event.pullRequest({ number: 4 })));
        expect(String(exit)).toContain(
          `don't run steps with grants or secrets, but "deploy-tower" has them`,
        );
      }),
  );

  it.effect("a trial is a host deploy its host's reconciler runs, in trusted runs only", () =>
    Effect.gen(function* () {
      const broken = Nix.build(flake.packages.projectRelease, { name: "broken" });

      const drill = Deploy.trial({
        host: "tower",
        system: broken,
        probes: { units: ["sshd.service"] },
        name: "drill-tower",
      });

      const pipeline = Calder.project({
        rules: [On.push("main", [drill]), On.pullRequest([drill])],
      });

      const plan = yield* Calder.plan(pipeline, Event.push("main"));

      expect(plan.get(drill)).toMatchObject({ kind: "deploy", needs: ["broken"] });
      expect(drill.def).toMatchObject({ _tag: "Deploy", host: "tower", trial: true });
      expect(Deploy.trial({ host: "tower", system: broken }).name).toBe("trial-tower");

      const exit = yield* Effect.exit(Calder.plan(pipeline, Event.pullRequest({ number: 4 })));
      expect(String(exit)).toContain(
        `don't run steps with grants or secrets, but "drill-tower" has them`,
      );
    }),
  );

  it.effect("outputs are steps that depend on their task", () =>
    Effect.gen(function* () {
      const archive = Task.make("archive", {
        run: cmd`make`,
        outputs: { ipa: "build/app.ipa" },
        inputs: Files.of("ios"),
      });

      const upload = Action.make(
        "upload",
        { needs: { ipa: archive.outputs.ipa } },
        function* ({ ipa }) {
          return ipa;
        },
      );

      const plan = yield* Calder.plan(
        Calder.project({ rules: [On.push("main", [upload])] }),
        Event.push("main"),
      );

      expect(names(plan)).toEqual(["archive", "archive.ipa", "upload"]);
    }),
  );

  it.effect("tasks need their setup, which a plan pulls in once", () =>
    Effect.gen(function* () {
      const install = Setup.make("install", {
        inputs: Files.of("pnpm-lock.yaml"),
        run: cmd`pnpm install`,
        keep: ["node_modules"],
      });

      const lint = Task.make("lint", { setup: install, run: cmd`just lint` });
      const test = Task.make("test", { setup: install, run: cmd`just test` });

      const plan = yield* Calder.plan(
        Calder.project({ rules: [On.pullRequest([lint, test])] }),
        Event.pullRequest({ number: 1 }),
      );

      expect(names(plan)).toEqual(["install", "lint", "test"]);
      expect(plan.get(lint)?.needs).toEqual(["install"]);
      expect(plan.get(install)?.kind).toBe("setup");
    }),
  );

  it.effect("a task and its setup run on the same platform", () =>
    Effect.gen(function* () {
      const install = Setup.make("install", {
        inputs: Files.of("pnpm-lock.yaml"),
        run: cmd`pnpm install`,
      });

      const apple = Task.make("apple", {
        setup: install,
        platform: "aarch64-darwin",
        run: cmd`just apple`,
      });

      const exit = yield* Effect.exit(
        Calder.plan(Calder.project({ rules: [On.push("main", [apple])] }), Event.push("main")),
      );

      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );
});
