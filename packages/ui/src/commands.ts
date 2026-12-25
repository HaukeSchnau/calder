import type { Domain } from "@calder-ci/api";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import type * as Exit from "effect/Exit";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Calder } from "./client.ts";
import { overviewAtom } from "./data.ts";
import { go, href, type Route } from "./route.ts";
import { toast } from "./toast.ts";
import { errorText } from "./ui.tsx";

const failureOf = <A, E>(exit: Exit.Exit<A, E>): unknown =>
  exit._tag === "Failure" ? Cause.squash(exit.cause) : undefined;

/** Whether a run has a step that failed or died, which a rerun runs again in the same run. */
export const hasFailed = (run: Domain.Run) => (run.counts.failed ?? 0) + (run.counts.died ?? 0) > 0;

/**
 * The signed-in app's address of a page, null in the app itself. On the private network the page only shows runs,
 * so what starts, repeats or stops one leads there.
 */
export function useAppLink() {
  const ov = useAtomValue(overviewAtom);
  const app = AsyncResult.isSuccess(ov) ? ov.value.app : null;

  return app === null || new URL(app).origin === location.origin
    ? null
    : (route: Route) => `${app.replace(/\/?$/, "/")}${href(route)}`;
}

/**
 * Trigger, cancel and rerun, reporting the outcome in the status bar and opening a new run; on the private
 * network each opens its page in the app instead.
 */
export function useRunCommands() {
  const inApp = useAppLink();
  const cancelRpc = useAtomSet(Calder.mutation("cancel"), { mode: "promiseExit" });
  const rerunRpc = useAtomSet(Calder.mutation("rerun"), { mode: "promiseExit" });
  const triggerRpc = useAtomSet(Calder.mutation("trigger"), { mode: "promiseExit" });

  const started = (exit: Exit.Exit<Domain.Run, unknown>) => {
    if (exit._tag === "Success") {
      toast(`Started ${exit.value.project} #${exit.value.number}`);
      go({ page: "run", id: exit.value.id, step: null });
    } else {
      toast(errorText(failureOf(exit)), "bad");
    }
  };

  if (inApp !== null) {
    const open = async (route: Route) => location.assign(inApp(route));

    return {
      cancel: (run: Domain.Run) => open({ page: "run", id: run.id, step: null }),
      rerun: (run: Domain.Run) => open({ page: "run", id: run.id, step: null }),
      trigger: (project: string) => open({ page: "project", name: project }),
    };
  }

  return {
    cancel: async (run: Domain.Run) => {
      const exit = await cancelRpc({ payload: { runId: run.id } });

      if (exit._tag === "Success") toast(`Cancelled ${run.project} #${run.number}`);
      else toast(errorText(failureOf(exit)), "bad");
    },
    /** Runs what failed in the run again, in the same run; or, with `force`, every step in a new run. */
    rerun: async (run: Domain.Run, force = false) => {
      const exit = await rerunRpc({ payload: { runId: run.id, ...(force ? { force } : {}) } });

      if (exit._tag === "Success" && exit.value.id === run.id)
        toast(`Running the failed steps of ${run.project} #${run.number} again`);
      else started(exit);
    },
    trigger: async (project: string) => started(await triggerRpc({ payload: { project } })),
  };
}
