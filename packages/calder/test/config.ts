import * as Layer from "effect/Layer";
import { Config } from "#/controller/Config.ts";
import * as Visibility from "#/controller/Visibility.ts";

/** A controller configuration in which nothing a test doesn't set is reachable, and what stays on its host. */
export const config = (overrides: Partial<Config["Service"]> = {}) =>
  Visibility.layer.pipe(Layer.provideMerge(settings(overrides)));

const settings = (overrides: Partial<Config["Service"]>) =>
  Layer.succeed(Config)({
    listen: { host: "127.0.0.1", port: 0 },
    url: "http://calder.test",
    publicUrl: "http://calder.test",
    web: null,
    stateDir: "/nonexistent/state",
    runtimeDir: "/nonexistent/run",
    sdk: "/nonexistent/sdk",
    ui: null,
    workerCommand: [],
    system: "x86_64-linux",
    gitea: { url: "http://gitea.test", tokenFile: "", webhookSecretFile: "" },
    tangled: null,
    promotion: { tokenFile: "" },
    operator: null,
    cache: { url: "http://cache.test", publish: null },
    host: "test",
    telemetry: { otlp: null, logs: null, traces: null, private: false },
    jobs: { mode: "process", slots: { plans: 1, builds: 1, tasks: 1, actions: 1 } },
    owners: [],
    untrustedBranches: [],
    fleet: [],
    egress: null,
    agents: null,
    projects: {},
    retention: { days: 30 },
    giteaToken: "",
    webhookSecret: "",
    promotionToken: "",
    operatorToken: null,
    placementKey: null,
    botPassword: null,
    ...overrides,
  });
