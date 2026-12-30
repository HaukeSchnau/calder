import { Domain } from "@calder-ci/api";
import { Event } from "@calder-ci/core";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as RpcClientError from "effect/rpc/RpcClientError";

/** Manual inputs as a JSON object, such as `{"release":"testflight"}`. */
const manualInputs = Schema.decodeUnknownOption(Schema.fromJsonString(Event.Manual.fields.inputs));

const readEvent = (
  kind: string,
  arg: string | undefined,
  base: string,
): Event.Event | undefined => {
  switch (kind) {
    case "push":
      return arg === "" ? undefined : Event.push(arg ?? "main");
    case "pr":
    case "closed": {
      const number = Number(arg ?? 1);

      if (!Number.isSafeInteger(number) || number <= 0) return undefined;

      return kind === "pr"
        ? Event.pullRequest({ number, base })
        : Event.pullRequestClosed({ number, base });
    }

    case "check":
      return arg === "" ? undefined : Event.check({ ref: arg ?? "calder/check/local", base });
    case "schedule":
      return arg === undefined || arg === "" ? undefined : Event.schedule(arg);
    case "manual":
      return arg === undefined
        ? Event.manual()
        : Option.getOrUndefined(Option.map(manualInputs(arg), Event.manual));
    default:
      return undefined;
  }
};

/** Reads `calder plan --event`, and `--base` for a pull request or check. */
export const parseEvent = (text: string, base = "main"): Effect.Effect<Event.Event, Error> => {
  const colon = text.indexOf(":");

  const event =
    colon === -1
      ? readEvent(text, undefined, base)
      : readEvent(text.slice(0, colon), text.slice(colon + 1), base);

  return event === undefined
    ? Effect.fail(
        new Error(
          `--event ${text} is not an event; use push[:<branch>], pr[:<number>], closed[:<number>], check[:<ref>], schedule:<cron> or manual[:<json object>]`,
        ),
      )
    : Effect.succeed(event);
};

const distance = (a: string, b: string) => {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);

  for (let i = 1; i <= a.length; i++) {
    const row = [i];

    for (let j = 1; j <= b.length; j++) {
      row.push(
        Math.min(
          previous[j]! + 1,
          row[j - 1]! + 1,
          previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
        ),
      );
    }

    previous = row;
  }

  return previous[b.length]!;
};

/** `names` ordered by how close they are to what was typed, closest first. */
export const closest = (typed: string, names: ReadonlyArray<string>) =>
  names
    .map((name) => ({ name, d: distance(typed, name) }))
    .toSorted((x, y) => x.d - y.d)
    .map((x) => x.name);

/** A coarse span of time: `40s`, `12m`, `5h`, `3d`. */
export const span = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));

  return s < 60
    ? `${s}s`
    : s < 3600
      ? `${Math.floor(s / 60)}m`
      : s < 48 * 3600
        ? `${Math.floor(s / 3600)}h`
        : `${Math.floor(s / 86400)}d`;
};

export const ago = (ms: number) => `${span(ms)} ago`;

/** A time of day for people, in the local zone, with its date unless it is today: `21:30`, `11 Dec 21:30`. */
export const clock = (at: number, now: number) => {
  const date = new Date(at);
  const time = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

  return date.toDateString() === new Date(now).toDateString()
    ? time
    : `${date.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} ${time}`;
};

/**
 * A run's status for people, with the steps that failed (`failedSteps`), and for a run that only waits for
 * deploys of hosts whose agents are away, which hosts since when, and whether anything else failed:
 * `running: waits for mbp (offline since 21:30); nothing else failed`. Steps after those deploys wait too.
 */
export const runStatus = (run: Domain.Run, failed: ReadonlyArray<string>, now: number) => {
  const away = run.away ?? [];

  if (away.length === 0)
    return failed.length > 0 ? `${run.status}: ${failed.join(", ")}` : run.status;

  const hosts = [...new Map(away.map((a) => [a.host, a])).values()]
    .map((a) => `${a.host} (offline since ${a.left ? "" : "at least "}${clock(a.since, now)})`)
    .join(", ");

  return `${run.status}: waits for ${hosts}; ${failed.length === 0 ? "nothing else failed" : `${failed.join(", ")} failed`}`;
};

/** Where a project's deploys stand, for people: `deployed`, or how far behind and when Calder retries. */
export const delivery = (d: Domain.Delivery | null | undefined, now: number) => {
  if (d === null || d === undefined) return "";

  if (d.revision === d.head) return "deployed";

  const from =
    d.revision === null ? "nothing deployed in retention" : `deployed ${d.revision.slice(0, 12)}`;

  const behind =
    d.behind === null
      ? from
      : `${from}: ${d.behind.commits} commit${d.behind.commits === 1 ? "" : "s"} / ${span(now - d.behind.since)} behind`;

  if (!d.stalled) return `${behind}, deploying`;

  return d.retry === null
    ? `${behind}, stalled`
    : `${behind}, retry ${d.retry.attempt} in ${span(d.retry.at - now)}`;
};

/** A host's last switch its reconciler started, for people: `trial fleet-12 drill-tower failed 3m ago`. */
export const lastSwitch = (a: Domain.HostApply | null | undefined, now: number) =>
  a === null || a === undefined
    ? ""
    : `${a.kind}${a.run === null ? "" : ` ${a.run} ${a.step}`} ${a.status} ${
        a.endedAt === null ? `for ${span(now - a.startedAt)}` : ago(now - a.endedAt)
      }`;

/**
 * Where a host stands against what it should run, the run that promoted its newest generation: `runs
 * fleet-12`, or `behind fleet-12 for 3m` while it doesn't run it, or `wants fleet-12` from a controller that
 * doesn't say. Empty before any promotion.
 */
export const wanted = (h: Domain.HostState, now: number) =>
  h.desired === null || h.desired === undefined
    ? ""
    : h.driftSince === undefined
      ? `wants ${h.desired.run}`
      : h.driftSince === null
        ? `runs ${h.desired.run}`
        : `behind ${h.desired.run} for ${span(now - h.driftSince)}`;

/**
 * A host's row for people: its agent's connection, what it runs and boots, when its agent said so, where
 * it stands against its newest promotion, and the last switch its reconciler started. `unknown` when its
 * agent sent no system, as one from before agents reported it.
 */
export const hostRow = (h: Domain.HostState, now: number) => [
  h.host,
  h.agent,
  h.connected ? "connected" : h.leftAt === null ? "away" : `away ${span(now - h.leftAt)}`,
  ...(h.reportedAt === null
    ? ["never reported", "", ""]
    : h.running === null
      ? ["unknown", "", `reported ${ago(now - h.reportedAt)}`]
      : [
          h.running,
          h.profile === h.running ? "boots it" : `boots ${h.profile}`,
          `reported ${ago(now - h.reportedAt)}`,
        ]),
  wanted(h, now),
  lastSwitch(h.apply, now),
];

const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

/** What keeps an agent's memory from its next job, in one line. */
export const reservationLine = (r: NonNullable<Domain.Overview["reservations"]>[number]) => {
  const list = (some: typeof r.by) => some.map((s) => `${s.what} ${gib(s.bytes)}`).join(", ");
  const total = r.by.reduce((sum, s) => sum + s.bytes, 0);

  const memory =
    r.free === null
      ? "its host's free memory unknown"
      : r.live
        ? `${gib(r.free)} free on its host past its headroom`
        : `may hold ${gib(r.free)}`;

  const next =
    typeof r.room !== "number"
      ? ""
      : r.room > 0
        ? `, ${gib(r.room)} of it for the next job`
        : ", none of it for the next job";

  return [
    `${r.agent}'s jobs: `,
    ...(r.slots === undefined ? [] : [`${r.slots.taken} of ${r.slots.of} slots taken, `]),
    ...(typeof r.evaluations !== "object" || r.evaluations === null
      ? []
      : [`${r.evaluations.taken} of ${r.evaluations.of} evaluations, `]),
    ...(typeof r.builds !== "object" || r.builds === null
      ? []
      : [
          `${r.builds.taken} of ${r.builds.of} builds${r.builds.needs > 0 ? `, and the next needs ${gib(r.builds.needs)}` : ""}, `,
        ]),
    `${memory}${next}, ${gib(total)} reserved`,
    ...(r.by.length === 0 ? [] : [` by ${list(r.by)}`]),
    ...(r.waiting.length === 0 ? [] : [`; keeps room for ${list(r.waiting)}`]),
    ...(r.stalls === true ? ["; starts no job beside others while its host stalls on memory"] : []),
  ].join("");
};

/** The connected agents on another Calder build than the controller's, a line each. */
export const behindLines = ({ build, agents }: Pick<Domain.Overview, "build" | "agents">) =>
  agents
    .filter((a) => a.connected && build !== undefined && build !== "dev" && a.build !== build)
    .map(
      (a) =>
        `${a.name} runs Calder build ${a.build}, the controller ${build}; it ${a.switching ? "takes no new jobs and switches once its own have ended" : "switches once it runs no job"}`,
    );

/** The agents a step waits for, as its reason names them (Agents `reason`), or none. */
const namedIn = (why: string) =>
  /^a slot of (.+?)(?: with room for |; |$)/.exec(why)?.[1]?.split(" or ") ?? [];

/** Whether it waits for agents without a name: an evaluation, or a task that waits here for one elsewhere (Slots). */
const waitsForAny = (why: string) =>
  why.startsWith("an agent with room to evaluate it") ||
  why.includes(": none for it while an agent");

export const waitsForAgent = (why: string) => namedIn(why).length > 0 || waitsForAny(why);

/** The reservations of the agents that steps with these reasons wait for. */
export const awaited = (
  waits: ReadonlyArray<string>,
  all: NonNullable<Domain.Overview["reservations"]>,
) => {
  const names = new Set(waits.flatMap(namedIn));

  return waits.some(waitsForAny) ? all : all.filter((r) => names.has(r.agent));
};

/** A duration for people: `12 s`, `1m 52s`. */
export const took = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));

  return s < 60 ? `${s} s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
};

/**
 * Where a running step's workers run and how long ago each wrote its latest log line, such as
 * `on srv-2 in calder-job-pr@dd11110ebd63d712.service, last line 41 s ago`.
 */
export const whereRuns = (workers: ReadonlyArray<Domain.Worker>, now: number) =>
  workers
    .map((w) =>
      [
        w.shard === null ? null : `#${w.shard}`,
        w.agent
          ? `on agent ${w.on} as job ${w.job},`
          : `on ${w.on} in ${w.unit ?? `job ${w.job}`},`,
        w.said === null ? "no line yet" : `last line ${took(now - w.said)} ago`,
      ]
        .filter((part) => part !== null)
        .join(" "),
    )
    .join("; ");

/**
 * A run's steps as rows of a table: status, name, how long it waited for a slot and how long it ran, and
 * what it waits for, where it runs, why it failed or how often it ran. `·` marks steps on a deploy's or a preview's critical path.
 */
export const timings = (steps: ReadonlyArray<Domain.StepRun>, now: number) =>
  steps
    .filter((s) => s.kind !== "output")
    .map((s) => [
      s.status,
      `${s.name}${s.critical === true ? " ·" : ""}`,
      s.queuedAt !== null && s.startedAt !== null ? `waited ${took(s.startedAt - s.queuedAt)}` : "",
      s.startedAt === null
        ? ""
        : s.finishedAt === null
          ? `running ${took(now - s.startedAt)}`
          : `took ${took(s.finishedAt - s.startedAt)}`,
      s.status === "pending" || s.status === "queued"
        ? s.waiting === null || s.waiting === undefined
          ? ""
          : `waits for ${s.waiting}`
        : s.status === "running" && (s.workers?.length ?? 0) > 0
          ? whereRuns(s.workers!, now)
          : s.error !== null && s.status !== "passed"
            ? s.error.message.split("\n")[0]!
            : typeof s.publishError === "string"
              ? `not in the binary cache: ${s.publishError.split("\n")[0]}`
              : s.attempts > 1
                ? `${s.attempts} attempts; \`calder logs\` says why`
                : "",
    ]);

/** The steps that made a run fail: those that failed or died, not those blocked behind them. */
export const failedSteps = (steps: ReadonlyArray<Domain.StepRun>): ReadonlyArray<string> =>
  steps
    .filter((s) => s.kind !== "output" && (s.status === "failed" || s.status === "died"))
    .map((s) => s.name);

/** Rows as lines with their columns padded to line up. */
export const table = (rows: ReadonlyArray<ReadonlyArray<string>>) => {
  const widths = rows.reduce<Array<number>>(
    (w, row) => row.map((cell, i) => Math.max(w[i] ?? 0, cell.length)),
    [],
  );

  return rows.map((row) =>
    row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!))).join("  "),
  );
};

export const stepLine = (step: Domain.StepRun) =>
  `  ${step.status.padEnd(9)} ${step.name}${step.error ? `: ${step.error.message.split("\n")[0]}` : ""}${
    Domain.unneeded(step) ? " (not needed: no task that starts from it ran)" : ""
  }${
    step.contradicts === null
      ? ""
      : ` (${step.status === "passed" ? "failed" : "passed"} with the same key in ${step.contradicts.id}: the key misses an input, or the step is flaky)`
  }`;

/** How many times the connection to the controller opened (Remote.ts counts them). */
export class Connections extends Context.Service<Connections, { readonly opened: () => number }>()(
  "calder/Cli/Connections",
) {}

/**
 * Runs `attempt` again whenever the connection to the controller drops, as each reload of the proxy in
 * front of it does, until it ends by itself; gives up once the controller stayed away for five minutes,
 * counted from the drop after the connection last opened.
 */
export const reconnecting = <A, E, R>(
  attempt: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | Connections> =>
  Effect.gen(function* () {
    const connections = yield* Connections;
    /** When the controller went away, while it is. */
    let away: number | null = null;
    let opened = connections.opened();

    while (true) {
      const exit = yield* Effect.exit(attempt);

      if (Exit.isSuccess(exit)) return exit.value;
      const error = Cause.findErrorOption(exit.cause);
      const now = yield* Clock.currentTimeMillis;

      if (Option.isNone(error) || !(error.value instanceof RpcClientError.RpcClientError))
        return yield* Effect.failCause(exit.cause);

      if (away === null || connections.opened() !== opened) {
        away = now;
        opened = connections.opened();
        yield* Console.error(`calder: lost the controller (${error.value.message}), reconnecting`);
      } else if (now - away > 5 * 60_000) return yield* Effect.failCause(exit.cause);

      yield* Effect.sleep("2 seconds");
    }
  });

/**
 * Prints a run's or a step's lines, and with `follow` those that come until it ends. When the connection
 * drops while it follows, the controller sends its last lines again, and those printed already are left
 * out. Lines have no identity of their own, so one that says the same as one before it in the same
 * millisecond and comes back after that one left the replayed page is left out too.
 */
export const logs = <E>(
  client: {
    readonly logs: (input: {
      readonly runId: string;
      readonly step?: string;
      readonly follow?: boolean;
      readonly limit?: number;
    }) => Stream.Stream<Domain.LogEntry, E>;
  },
  input: {
    readonly runId: string;
    readonly step?: string;
    readonly follow?: boolean;
    readonly limit?: number;
  },
  print: (line: Domain.LogEntry) => Effect.Effect<void>,
) => {
  if (input.follow !== true) return client.logs(input).pipe(Stream.runForEach(print));
  /** How often each line was printed, by what it says and when. */
  const printed = new Map<string, number>();

  return reconnecting(
    Effect.suspend(() => {
      const again = new Map(printed);

      return client.logs(input).pipe(
        Stream.runForEach((line) => {
          const key = JSON.stringify([
            line.step,
            line.shard,
            line.stream,
            line.timestamp,
            line.text,
          ]);

          const left = again.get(key) ?? 0;

          if (left > 0) {
            again.set(key, left - 1);

            return Effect.void;
          }

          printed.set(key, (printed.get(key) ?? 0) + 1);

          return print(line);
        }),
      );
    }),
  );
};

/** Prints a run's status and steps as they change until it ends; returns the run as it ended. */
export const follow = <E>(
  client: {
    readonly changes: () => Stream.Stream<Domain.Change, E>;
    readonly run: (input: { readonly id: string }) => Effect.Effect<Domain.RunDetail, E>;
  },
  run: Domain.Run,
) =>
  Effect.gen(function* () {
    let last = run;

    const report = (r: Domain.Run) =>
      Effect.sync(() => (last = r)).pipe(
        Effect.andThen(Console.log(`${r.status}${r.error ? `: ${r.error}` : ""}`)),
      );

    yield* Console.log(
      `${run.project} #${run.number} ${run.commit.sha.slice(0, 12)} ${run.commit.title}`,
    );
    yield* report(run);

    // The run may end before the change feed starts, so its current state joins the feed, also after a
    // dropped connection.
    const current = Stream.fromEffect(client.run({ id: run.id })).pipe(
      Stream.map((detail): Domain.Change => ({
        _tag: "RunChanged",
        seq: detail.seq,
        run: detail.run,
      })),
    );

    yield* reconnecting(
      Stream.suspend(() => client.changes()).pipe(
        Stream.merge(current),
        Stream.filter((c) =>
          c._tag === "StepChanged"
            ? c.step.runId === run.id
            : c._tag === "RunChanged" && c.run.id === run.id,
        ),
        Stream.tap((c) =>
          c._tag === "StepChanged"
            ? Console.log(stepLine(c.step))
            : c._tag === "RunChanged" && c.run.status !== last.status
              ? report(c.run)
              : Effect.void,
        ),
        Stream.takeUntil((c) => c._tag === "RunChanged" && Domain.ended.has(c.run.status)),
        Stream.runDrain,
      ),
    );

    return last;
  });

const unfinished: ReadonlySet<Domain.StepStatus> = new Set(["pending", "queued", "running"]);

/**
 * Waits until a run, or one step of it, ends, and says in one line how. Asks the controller for the run
 * once per connection and hears the rest from the change feed. A plan that gets ready is on the feed
 * without its steps, so a wait for a step that started before asks once more then.
 */
export const wait = <E>(
  client: {
    readonly changes: () => Stream.Stream<Domain.Change, E>;
    readonly run: (input: { readonly id: string }) => Effect.Effect<Domain.RunDetail, E>;
  },
  input: { readonly run: string; readonly step?: string },
) =>
  // A restarted controller counts its changes from the start again, so each connection starts anew.
  reconnecting(
    Effect.suspend(() => {
      let run: { readonly seq: number; readonly run: Domain.Run } | undefined;
      const steps = new Map<string, { readonly seq: number; readonly step: Domain.StepRun }>();
      /** The plan's steps, once a detail brought them; the feed may name some before. */
      let planned: ReadonlyArray<string> = [];
      /** The run's detail is in. */
      let loaded = false;

      const planMissing = () =>
        input.step !== undefined && planned.length === 0 && run?.run.status === "running";

      const ask = client.run({ id: input.run }).pipe(
        Effect.tap((detail) =>
          Effect.sync(() => {
            // Of a change and a detail with the same number, the detail may have been read first.
            if (run === undefined || detail.seq > run.seq)
              run = { seq: detail.seq, run: detail.run };

            if (detail.steps.length > 0) planned = detail.steps.map((s) => s.name);

            for (const step of detail.steps)
              if (detail.seq > (steps.get(step.name)?.seq ?? -1))
                steps.set(step.name, { seq: detail.seq, step });
          }),
        ),
      );

      const load = Effect.gen(function* () {
        loaded = false;
        yield* ask;

        if (planMissing()) yield* ask;
        loaded = true;

        if (input.step !== undefined && planned.length > 0 && !planned.includes(input.step))
          return yield* Effect.fail(
            new Error(
              `${input.run} has no step ${input.step}; try ${closest(input.step, planned)
                .slice(0, 3)
                .join(", ")}`,
            ),
          );
      });

      const end = (): { readonly passed: boolean; readonly line: string } | null => {
        const step = input.step === undefined ? undefined : steps.get(input.step)?.step;

        if (step !== undefined && !unfinished.has(step.status)) {
          const why = step.status === "passed" ? undefined : step.error?.message.split("\n")[0];

          return {
            passed: step.status === "passed" || step.status === "reused",
            line: `${input.run} ${step.name} ${step.status}${why === undefined ? "" : `: ${why}`}`,
          };
        }

        if (!loaded || run === undefined || !Domain.ended.has(run.run.status)) return null;
        const { status, error } = run.run;
        const why = error ?? failedSteps([...steps.values()].map((s) => s.step)).join(", ");

        return {
          passed: status === "passed" && input.step === undefined,
          line: `${input.run} ${status}${why === "" ? "" : `: ${why}`}${
            input.step === undefined ? "" : `, before ${input.step} ended`
          }`,
        };
      };

      return client.changes().pipe(
        Stream.mapEffect((c) => {
          if (c._tag === "StepChanged" && c.step.runId === input.run)
            steps.set(c.step.name, { seq: c.seq, step: c.step });
          else if (c._tag === "RunChanged" && c.run.id === input.run) {
            run = { seq: c.seq, run: c.run };

            if (loaded && planMissing()) return load;
          }

          return Effect.void;
        }),
        Stream.merge(Stream.fromEffect(load)),
        Stream.takeUntil(() => end() !== null),
        Stream.runDrain,
        Effect.flatMap(() => {
          const ended = end();

          return ended === null
            ? Effect.fail(new Error(`lost sight of ${input.run} before it ended`))
            : Effect.succeed(ended);
        }),
      );
    }),
  );

/** A run of the merge queue for people: `run fleet-2838 running, check waits for a task slot`. */
export const queueRun = (run: Domain.QueueRun) =>
  `run ${run.id} ${run.status}${run.waiting === null ? "" : `, ${run.waiting.step} waits for ${run.waiting.reason}`}`;

/** What Calder makes for a base, for people: `Calder making a train of #7, #8 for 3m 10s, building a.b`. */
const making = (h: Extract<Domain.MergeHold, { readonly _tag: "Making" }>, now: number) => {
  const prs = (h.prs ?? []).map((pr) => `#${pr}`).join(", ");

  const what =
    prs === ""
      ? "a train or an update"
      : h.update === true
        ? `an update of ${prs}`
        : `a train of ${prs}`;

  return `Calder making ${what}${h.since === undefined ? "" : ` for ${took(now - h.since)}`}${h.step === undefined ? "" : `, ${h.step}`}`;
};

/** What keeps a base's other requests waiting, for people. */
export const hold = (h: Domain.MergeHold, now: number) =>
  h._tag === "Making"
    ? making(h, now)
    : h._tag === "Train"
      ? `the train of ${h.prs.map((pr) => `#${pr}`).join(", ")} (${h.run === null ? "its run is gone" : queueRun(h.run)})`
      : `#${h.pr} (updating: ${h.run === null ? "no run yet" : queueRun(h.run)})`;

/** A project's merge queue as lines: each base, what holds it, and its requests in order. */
export const mergeQueue = (queue: Domain.MergeQueue, now: number) =>
  queue.length === 0
    ? ["no pull request waits to merge"]
    : queue.flatMap((b) => [
        `${b.base}${b.hold === null ? "" : `: waits for ${hold(b.hold, now)}`}`,
        ...table(
          b.requests.map((r, i) => [
            `  ${i + 1}`,
            `#${r.pr}`,
            r.status,
            [
              r.status === "dropped" ? null : r.run === null ? "no run yet" : queueRun(r.run),
              r.message,
            ]
              .filter((part) => part !== null)
              .join("; "),
          ]),
        ),
      ]);

/**
 * Where one pull request stands in the merge queue, such as `#198 waiting, 2 of 3 for main, behind #200
 * (updating: run studienbuch-2028 running, check waits for a task slot); its run studienbuch-2020 passed`.
 * A dropped one says why: `#198 dropped: merging main conflicts in a.ts; …`. Null when it doesn't wait.
 */
export const position = (queue: Domain.MergeQueue, pr: number, now: number) => {
  const base = queue.find((b) => b.requests.some((r) => r.pr === pr));

  if (base === undefined) return null;
  const at = base.requests.findIndex((r) => r.pr === pr);
  const request = base.requests[at]!;

  if (request.status === "dropped") return `#${pr} dropped: ${request.message}`;
  // Dropped requests wait for nothing, so they take no place in line.
  const line = base.requests.filter((r) => r.status !== "dropped");
  const h = base.hold;
  const holds = h?._tag === "Update" && h.pr === pr;
  // A holder's own run is its update's, which the newest run of the pull request only becomes once it starts.
  const run = holds ? h.run : request.run;

  const where =
    h === null
      ? null
      : h._tag !== "Update" && h.prs?.includes(pr) === true
        ? h._tag === "Train"
          ? `in ${hold(h, now)}`
          : hold(h, now)
        : holds
          ? `it holds ${base.base} while its update runs`
          : `behind ${hold(h, now)}`;

  return [
    `#${pr} ${request.status}, ${line.indexOf(request) + 1} of ${line.length} for ${base.base}${where === null ? "" : `, ${where}`}`,
    run === null ? "no run yet" : `its ${queueRun(run)}`,
    request.message,
  ]
    .filter((part) => part !== null)
    .join("; ");
};

/**
 * What `calder merge <project> <pr>` says: why a dropped request stays out, or where it waits (`position`,
 * undefined when the controller couldn't say), after what Calder last refused when asking again queued it, and
 * how its caller hears what happens next.
 */
export const requested = (
  project: string,
  request: Domain.MergeRequested,
  position: string | null | undefined,
) =>
  request.status === "dropped"
    ? [`${project} #${request.pr} dropped: ${request.message}`]
    : [
        ...(request.refused === undefined
          ? []
          : [`${project} #${request.pr} was out of the queue: ${request.refused}`]),
        `${project} ${position ?? `#${request.pr} ${request.status}`}; Calder merges it once it is green and up to date${position === undefined ? " (the controller didn't say where it waits)" : ""}`,
        `Calder comments on #${request.pr} whenever it holds, drops or refuses it, and #${request.pr} reads merged once it lands: watch the pull request instead of running calder merge again`,
      ];
