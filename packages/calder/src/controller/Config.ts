import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { readFileSync } from "node:fs";

/** Overrides for a project; every repository of an allowed owner is a project without any. */
export const ProjectConfig = Schema.Struct({
  /** Gitea's `owner/name`, or the DID of a repository on the knot (`tangled`). */
  repo: Schema.Union([
    Schema.TemplateLiteral(["did:", Schema.String]),
    Schema.TemplateLiteral([Schema.String, "/", Schema.String]),
  ]),
  /** What its releases, `defaultBranchSecrets` and derived placement token go by, so its forge doesn't decide it. */
  defaultBranch: Schema.String,
  /** Promotion endpoints in deploy order, instead of asking the fleet which hosts run the app. */
  targets: Schema.optional(Schema.Array(Schema.String)),
  /** Secrets steps of this project may be granted: name to a file the controller can read. */
  secrets: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /**
   * Secrets only runs of the default branch get (its pushes, schedules and manual runs, `Rows.ofDefaultBranch`),
   * like `secrets` otherwise. A name in both maps counts as this map's.
   */
  defaultBranchSecrets: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /**
   * The flake needs more memory to evaluate than a pull request's job gets: its pull requests' plans and
   * build evaluations run in `calder-job-pr-large@` (a fork's in `calder-job-fork-large@`), which the host gives more.
   */
  largeEvaluations: Schema.optional(Schema.Boolean),
  /** False keeps Calder from rerunning the default branch head's failed deploy (Delivery.ts). */
  retryDeploys: Schema.optional(Schema.Boolean),
  /**
   * Hosts the project's pull-request tasks may reach on private addresses, such as its previews: exact
   * names, or `*.example.org` for subdomains. A task names those it needs (Task `reach`), which these
   * must cover.
   */
  reach: Schema.optional(Schema.Array(Schema.String)),
});

export type ProjectConfig = typeof ProjectConfig.Type;

export const ConfigSchema = Schema.Struct({
  listen: Schema.Struct({ host: Schema.String, port: Schema.Number }),
  /**
   * Where agents and their workers reach `listen` on a private network, to fetch revisions and upload
   * outputs, and where people there open outputs: the web app (`web`) serves none and sends them here.
   */
  url: Schema.String,
  /** Where people open the UI, such as `https://calder.example/app`; commit statuses and comments link there. */
  publicUrl: Schema.String,
  /**
   * The UI for people beyond the private network: served at the path of `publicUrl` on a listener of its
   * own for a proxy to expose. `publicUrl` has to be an https URL the account server can fetch, or
   * `http://127.0.0.1:<port>/<path>` to try it on one machine. Null without one.
   */
  web: Schema.NullOr(
    Schema.Struct({
      listen: Schema.Struct({ host: Schema.String, port: Schema.Number }),
      /** The URL of the AT Protocol account server (PDS) where people sign in. */
      pds: Schema.String,
      /** The DIDs of the accounts that may open the UI. */
      users: Schema.Array(Schema.TemplateLiteral(["did:", Schema.String])),
    }),
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  stateDir: Schema.String,
  runtimeDir: Schema.String,
  /** The `node_modules` that each revision's `.calder/node_modules` links to. */
  sdk: Schema.String,
  /** The built web UI, served at `/`. */
  ui: Schema.NullOr(Schema.String),
  /** argv that starts a worker in process mode, before the job id. */
  workerCommand: Schema.Array(Schema.String),
  system: Schema.String,
  /** Null without one: then every project is on the knot, and what Calder enrolled from Gitea is none any more. */
  gitea: Schema.NullOr(
    Schema.Struct({
      url: Schema.String,
      tokenFile: Schema.String,
      webhookSecretFile: Schema.String,
    }),
  ),
  /** The Tangled knot whose repositories Calder runs beside Gitea's. Null without one. */
  tangled: Schema.NullOr(
    Schema.Struct({
      /** Its URL, such as `https://knot.example`. */
      knot: Schema.String,
      /** Calder's DID as a spindle, `did:web:<host>`, which a repository names in its settings to be enrolled. */
      spindle: Schema.String,
      /**
       * Where the knot and Tangled's web app reach Calder (tangled/Spindle.ts), for a proxy to expose at the
       * host of `spindle`: `/.well-known/did.json` and `/xrpc/`. Anyone may call what it serves.
       */
      listen: Schema.Struct({ host: Schema.String, port: Schema.Number }),
      /** DIDs of the accounts whose repositories are enrolled when they carry `.calder/ci.ts`, like `owners`. */
      owners: Schema.Array(Schema.String),
      /**
       * Calder's account, a collaborator of those repositories, which reads the private ones, comments on pull
       * requests, submits a round when a branch moves, and merges. Of the controllers that serve a repository, only
       * one may have it, or each submits every round. Null for a controller that only reads public ones.
       */
      bot: Schema.NullOr(
        Schema.Struct({
          /** The URL of its PDS. */
          pds: Schema.String,
          /** Its handle or DID. */
          account: Schema.String,
          /** The file with an app password of it. */
          passwordFile: Schema.String,
        }),
      ).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
    }),
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  promotion: Schema.Struct({ tokenFile: Schema.String }),
  /**
   * The operator token, which the calls that change something (`Operator` in UiRpc.ts) carry on `listen`, and what
   * becomes of a call without it: `log` writes a line and lets it pass, `refuse` writes the line and refuses it. In the web
   * app the sign-in stands for it. Null without one.
   */
  operator: Schema.NullOr(
    Schema.Struct({ tokenFile: Schema.String, calls: Schema.Literals(["log", "refuse"]) }),
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /**
   * The key of the fleet's placement tokens. A project's token, HMAC-SHA256(key, project), is its
   * secret `placement-token` unless it configures one: the release's host accepts it for that
   * project's placement only. Only runs of the default branch get it, like `defaultBranchSecrets`.
   */
  placementKeyFile: Schema.optional(Schema.NullOr(Schema.String)),
  /** The fleet's binary cache, which the hosts substitute from. */
  cache: Schema.Struct({
    /** Its substituter URL. A narinfo there means the path was built before. */
    url: Schema.String,
    /**
     * argv that copies store paths, appended, into the cache. `--pin <name>` before the path also keeps it as
     * that name's release, and `--pin-only <name>` does only that, for a path the cache has (fleet's
     * nix-cache-publish). Null when this controller only reads the cache.
     */
    publish: Schema.NullOr(Schema.Array(Schema.String)),
  }),
  /** This controller's host, as the fleet's promotion endpoints name it. */
  host: Schema.String,
  telemetry: Schema.Struct({
    otlp: Schema.NullOr(Schema.String),
    /** vitals' hub, which answers `GET /api/logs` with a run's step output. */
    logs: Schema.NullOr(Schema.String),
    /** vitals' hub, which answers `GET /api/traces/<id>` in Tempo's OTLP JSON. */
    traces: Schema.NullOr(Schema.String),
    /**
     * Whether what Calder logs and measures of private Tangled repositories goes where the rest does: into the
     * journal, and over `otlp` with the gauge that failing steps alert from. Otherwise it stays in files here.
     */
    private: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  }),
  jobs: Schema.Struct({
    /** systemd: template units per pool (`calder-job-pr@`, `-fork@`, `-trusted@`) with their own users. process: child processes, for development. */
    mode: Schema.Literals(["systemd", "process"]),
    slots: Schema.Struct({
      plans: Schema.Number,
      builds: Schema.Number,
      tasks: Schema.Number,
      actions: Schema.Number,
      /** Builds' evaluations that run here, as many as plans by default. One may take gigabytes and half an hour. */
      evaluations: Schema.optional(Schema.Number),
    }),
    /**
     * Bytes one of this host's jobs may hold, such as its jobs' slice's MemoryHigh. A task whose expected
     * peak is larger runs on an agent that holds the whole of it while one is connected, instead of
     * swapping here. Absent, every task may run here.
     */
    memory: Schema.optional(Schema.Number),
    /**
     * Bytes of the host's available memory its tasks leave to its other work: a task starts beside others
     * only while what is available beyond this has room for its expected peak, or `memory` over the task
     * slots for one without, and the host doesn't stall on memory (HostMemory `admits`). Absent, only the
     * slots count.
     */
    headroom: Schema.optional(Schema.Number),
  }),
  /** Gitea owners whose repositories are enrolled when they carry `.calder/ci.ts`. */
  owners: Schema.Array(Schema.String),
  /**
   * Branches, as Gitea's branch protection names them (globs such as `renovate/**`), that a bot pushes:
   * their runs run like a fork's pull request (Trust.ts). Calder trusts every other branch, so Gitea's
   * branch protection must let the bot push these only, and only the trusted push the rest.
   */
  untrustedBranches: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  /**
   * The hosts' promotion endpoints, in deploy order. Calder asks each which apps it runs. One whose host
   * sleeps while idle has `wake`, the command that wakes it, such as `systemctl start calder-wake@tower.service`.
   * An `optional` one that doesn't answer is left out of the promotion instead of failing it, so a workstation
   * that is down doesn't hold back every project's deploy; it gets the next release it is up for.
   */
  fleet: Schema.Array(
    Schema.Union([
      Schema.String,
      Schema.Struct({
        url: Schema.String,
        wake: Schema.optional(Schema.NonEmptyArray(Schema.String)),
        optional: Schema.optional(Schema.Boolean),
      }),
    ]),
  ),
  /**
   * Sandboxed workers reach the network only through the controller's egress proxy: hosts in `allow`
   * (`*` for any on ports 80 and 443, `*.example.org` for subdomains) on public addresses other than the proxy host's own, and each `host:port` in `allowPrivate` on any.
   */
  egress: Schema.NullOr(
    Schema.Struct({
      allow: Schema.Array(Schema.String),
      allowPrivate: Schema.Array(Schema.String),
    }),
  ),
  /**
   * Agents on other hosts authenticate with their own token, which the controller derives from the key in
   * `keyFile` (Keys `agentToken`). Without it none may connect.
   */
  agents: Schema.NullOr(
    Schema.Struct({
      keyFile: Schema.optional(Schema.NullOr(Schema.String)),
      /**
       * Agents whose hosts sleep while idle. While a job waits for `platform` and no connected agent of it
       * has a free slot, the controller runs `command`, such as `systemctl start calder-wake@tower.service`,
       * for each one that is away, at most once per two minutes. The agent `name` connects once its host is up.
       */
      wake: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          platform: Schema.String,
          command: Schema.NonEmptyArray(Schema.String),
        }),
      ).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
      /**
       * The hosts agents deploy (`Deploy.host`), by the name pipelines give each: the agent that deploys
       * it and the projects whose default branch may. Another agent that says it deploys the host gets
       * none of its deploys, and a deploy of a host not listed, or from another project or branch, fails.
       */
      deploys: Schema.Record(
        Schema.String,
        Schema.Struct({ agent: Schema.String, projects: Schema.Array(Schema.String) }),
      ).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
    }),
  ),
  projects: Schema.Record(Schema.String, ProjectConfig),
  retention: Schema.Struct({
    /** Days a finished run keeps its steps, tests and results (see `Db.prune`). */
    days: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(30))),
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
});

export type ConfigShape = typeof ConfigSchema.Type;

export class Config extends Context.Service<
  Config,
  ConfigShape & {
    readonly giteaToken: string;
    readonly webhookSecret: string;
    readonly promotionToken: string;
    readonly operatorToken: string | null;
    readonly placementKey: string | null;
    readonly botPassword: string | null;
  }
>()("calder/controller/Config") {}

const readSecret = (path: string) => readFileSync(path, "utf8").trim();

const decodeConfig = Schema.decodeUnknownEffect(ConfigSchema);

export const fromFile = (path: string) =>
  Layer.effect(Config)(
    Effect.gen(function* () {
      const config = yield* decodeConfig(JSON.parse(readFileSync(path, "utf8")));

      return {
        ...config,
        giteaToken: config.gitea === null ? "" : readSecret(config.gitea.tokenFile),
        webhookSecret: config.gitea === null ? "" : readSecret(config.gitea.webhookSecretFile),
        promotionToken: readSecret(config.promotion.tokenFile),
        operatorToken: config.operator === null ? null : readSecret(config.operator.tokenFile),
        placementKey:
          config.placementKeyFile === null || config.placementKeyFile === undefined
            ? null
            : readSecret(config.placementKeyFile),
        botPassword: config.tangled?.bot ? readSecret(config.tangled.bot.passwordFile) : null,
      };
    }),
  );
