import type { Domain } from "@calder-ci/api";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { HostSystem } from "#/Protocol.ts";

/** What a host's deploying agent last reported: null `system` when it sent none. */
export interface Report {
  readonly host: string;
  readonly agent: string;
  readonly system: HostSystem | null;
  readonly reportedAt: number;
}

/** Records what `agent`, the one that deploys `host`, reported on connecting. */
export const report = (state: Report) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { host, agent, system, reportedAt } = state;

    yield* sql`insert into host_states (host, running, profile, agent, reported_at)
      values (${host}, ${system?.running ?? null}, ${system?.profile ?? null}, ${agent}, ${reportedAt})
      on conflict (host) do update set running = excluded.running, profile = excluded.profile,
        agent = excluded.agent, reported_at = excluded.reported_at`;
  });

/** Every host in `deploys` (Config `agents.deploys`), with its agent's connection as `agents` (Agents `usage`) says. */
export const view = (
  deploys: Readonly<Record<string, { readonly agent: string }>>,
  reports: ReadonlyArray<Report>,
  agents: ReadonlyArray<{
    readonly name: string;
    readonly connected: boolean;
    readonly leftAt: number | null;
  }>,
): ReadonlyArray<Domain.HostState> => {
  const reported = new Map(reports.map((r) => [r.host, r]));

  return Object.entries(deploys)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([host, { agent }]) => {
      // A report from the agent that deployed the host before the config named another says nothing of now.
      const state = reported.get(host)?.agent === agent ? reported.get(host) : undefined;
      const usage = agents.find((a) => a.name === agent);

      return {
        host,
        agent,
        connected: usage?.connected ?? false,
        leftAt: usage?.leftAt ?? null,
        running: state?.system?.running ?? null,
        profile: state?.system?.profile ?? null,
        reportedAt: state?.reportedAt ?? null,
      };
    });
};

/** Every host's last report, by host. */
export const list = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<{
    host: string;
    running: string | null;
    profile: string | null;
    agent: string;
    reported_at: number;
  }>`select host, running, profile, agent, reported_at from host_states order by host`;

  return rows.map((r): Report => ({
    host: r.host,
    agent: r.agent,
    system:
      r.running === null || r.profile === null ? null : { running: r.running, profile: r.profile },
    reportedAt: r.reported_at,
  }));
});
