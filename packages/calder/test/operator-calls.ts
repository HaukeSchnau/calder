import { type Domain, UiRpcs } from "@calder-ci/api";
import * as Effect from "effect/Effect";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcGroup from "effect/rpc/RpcGroup";

/** The calls that carry the operator token. */
export const calls = [
  "merge",
  "cancelMerge",
  "check",
  "trigger",
  "rerun",
  "cancel",
  "audit",
] as const;

type Client = RpcClient.RpcClient<RpcGroup.Rpcs<typeof UiRpcs>, unknown>;

/** Makes the call with what it takes. */
export const use = (
  client: Client,
  call: (typeof calls)[number],
): Effect.Effect<unknown, unknown> => {
  switch (call) {
    case "merge":
      return client.merge({ project: "app", pr: 1 });
    case "cancelMerge":
      return client.cancelMerge({ project: "app", pr: 1 });
    case "check":
      return client.check({ repo: "o/app", ref: "calder/check/x", sha: "a".repeat(40) });
    case "trigger":
      return client.trigger({ project: "app" });
    case "rerun":
      return client.rerun({ runId: "app-1" });
    case "cancel":
      return client.cancel({ runId: "app-1" });
    case "audit":
      return client.audit({ project: "app" });
  }
};

const run: Domain.Run = {
  id: "app-1",
  project: "app",
  number: 1,
  event: { _tag: "Push", branch: "main" },
  commit: { sha: "a".repeat(40), title: "", author: "", timestamp: 0, changeId: null },
  title: null,
  trust: "trusted",
  status: "queued",
  createdAt: 0,
  startedAt: null,
  finishedAt: null,
  error: null,
  traceId: null,
  counts: {},
};

/** A controller whose operator calls only say that they were reached. */
export const handlers = (reached: (call: string) => void) => {
  const answers: Readonly<Record<(typeof calls)[number], unknown>> = {
    merge: { project: "app", pr: 1, status: "waiting", message: null, requestedAt: 0 },
    cancelMerge: { project: "app", pr: 1, status: "cancelled", message: null, requestedAt: 0 },
    check: run,
    trigger: run,
    rerun: run,
    cancel: undefined,
    audit: [],
  };

  const unused = () => Effect.die(new Error("not used by these tests"));

  return UiRpcs.toLayer({
    ...Object.fromEntries([...UiRpcs.requests.keys()].map((tag) => [tag, unused])),
    ...Object.fromEntries(
      calls.map((call) => [call, () => Effect.sync(() => (reached(call), answers[call]))]),
    ),
  } as never);
};
