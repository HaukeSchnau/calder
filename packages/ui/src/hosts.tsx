import type { Domain } from "@calder-ci/api";
import { useAtomValue } from "@effect/atom-react";
import { agentWaitsAtom } from "./data.ts";
import { ago, article, storeName } from "./format.ts";
import { href } from "./route.ts";
import { useNow } from "./ui.tsx";

const Meter = ({ used, max }: { readonly used: number; readonly max: number }) => (
  <span className="slots" aria-hidden="true">
    {Array.from({ length: max }, (_, i) => (
      <i key={i} className={i < used ? "on" : ""} />
    ))}
  </span>
);

/**
 * Slot use per host: the controller's host with tasks and builds, then each agent. A gone agent shows
 * as offline, in red while a step waits for it, and an agent of another compatibility version in red;
 * a platform no agent ever served shows when awaited.
 */
export function HostSlots({
  ov,
  compact = false,
}: {
  readonly ov: Domain.Overview;
  readonly compact?: boolean;
}) {
  const waits = useAtomValue(agentWaitsAtom);
  const unknown = [...new Set(waits.filter((w) => w.agent === null).map((w) => w.platform))];
  const { slots } = ov;

  return (
    <span className={compact ? "hslots compact" : "hslots"}>
      <span className="hsl">
        <b>{ov.host}</b>
        <span>tasks</span>
        {compact ? null : <Meter used={slots.tasks} max={slots.tasksMax} />}
        <span className="n">
          {slots.tasks}/{slots.tasksMax}
        </span>
        <span>builds</span>
        {compact ? null : <Meter used={slots.builds} max={slots.buildsMax} />}
        <span className="n">
          {slots.builds}/{slots.buildsMax}
        </span>
      </span>
      {ov.agents.map((a) => {
        const awaited = waits.filter((w) => w.agent === a.name);

        if (a.connected && !a.current) {
          return (
            <span
              key={a.name}
              className="hsl gone"
              data-tip={`${a.name} has compatibility version ${a.compatibility} (Calder build ${a.build}), not the controller's, and gets no jobs`}
            >
              <b>{a.name}</b>
              <span className="bad">incompatible</span>
            </span>
          );
        }

        if (a.connected && a.refusing !== null) {
          return (
            <span
              key={a.name}
              className="hsl gone"
              data-tip={`${a.name}'s host admits no jobs: ${a.refusing}`}
            >
              <b>{a.name}</b>
              <span className={awaited.length ? "bad" : "dim"}>admits no jobs</span>
            </span>
          );
        }

        return a.connected ? (
          <span
            key={a.name}
            className="hsl"
            data-tip={`${a.name}, ${a.evaluator ? "evaluator" : a.platform} agent${a.portableOnly ? " for other systems' tasks only" : ""}${a.evaluates ? " that evaluates too" : ""}, compatibility version ${a.compatibility} (Calder build ${a.build})${a.switching ? "; takes no new jobs until it runs the controller's build" : ""}${a.refusingBuilds === null ? "" : `; takes no builds: ${a.refusingBuilds}`}`}
          >
            <b>{a.name}</b>
            {compact ? null : <Meter used={a.running} max={a.slots} />}
            <span className="n">
              {a.running}/{a.slots}
            </span>
          </span>
        ) : (
          <span
            key={a.name}
            className="hsl gone"
            data-tip={
              awaited.length
                ? `${awaited.map((w) => w.step.name).join(", ")} waits for ${a.name}`
                : `${a.name}, ${a.platform} agent, disconnected`
            }
          >
            <b>{a.name}</b>
            <span className={awaited.length ? "bad" : "dim"}>offline</span>
          </span>
        );
      })}
      {unknown.map((platform) => (
        <span
          key={platform}
          className="hsl gone"
          data-tip={`waits for ${article(platform)} ${platform} agent`}
        >
          <b>{platform}</b>
          <span className="bad">no agent</span>
        </span>
      ))}
    </span>
  );
}

/**
 * The hosts agents deploy: whether each one's agent is connected, the system it runs, the one it boots
 * when that differs, when its agent reported them, whether it runs its newest promotion or since when it
 * hasn't, and the last switch its reconciler started, linked to its log. Absent from older controllers.
 */
export function Hosts({ hosts }: { readonly hosts: ReadonlyArray<Domain.HostState> }) {
  const now = useNow();

  return (
    <section className="recent" aria-label="Hosts">
      <header className="osec-h">
        <h2>Hosts</h2>
        <span className="dim">what each host runs, as its agent last reported</span>
      </header>
      {hosts.map((h) => (
        <div key={h.host} className="hrow">
          <span className="h-host">{h.host}</span>
          <span className={h.connected ? "h-agent" : "h-agent dim"}>
            {h.connected
              ? h.agent
              : `${h.agent} away${h.leftAt === null ? "" : ` ${ago(h.leftAt, now)}`}`}
          </span>
          {h.reportedAt === null ? (
            <span className="h-sys dim">never reported</span>
          ) : h.running === null ? (
            <span
              className="h-sys dim"
              data-tip={`${h.agent} sent no system: it is too old, or can't read its host's`}
            >
              unknown
            </span>
          ) : (
            <span className="h-sys" data-tip={h.running}>
              {storeName(h.running)}
            </span>
          )}
          <span className="h-boot">
            {h.profile !== null && h.profile !== h.running ? (
              <span className="heat" data-tip={h.profile}>
                boots {storeName(h.profile)}
              </span>
            ) : null}
          </span>
          <span className="h-at dim tnum">
            {h.reportedAt === null ? "" : ago(h.reportedAt, now)}
          </span>
          {h.desired === null || h.desired === undefined ? (
            <span className="h-want" />
          ) : (
            <span
              className={
                h.driftSince === null || h.driftSince === undefined ? "h-want dim" : "h-want heat"
              }
              data-tip={`generation ${h.desired.generation} of ${h.desired.run} ${h.desired.step}: ${h.desired.system}`}
            >
              {h.driftSince === undefined
                ? `wants ${h.desired.run}`
                : h.driftSince === null
                  ? `runs ${h.desired.run}`
                  : `behind ${ago(h.driftSince, now)}`}
            </span>
          )}
          {h.apply === null || h.apply === undefined ? (
            <span className="h-apply" />
          ) : (
            <a
              className={
                h.apply.status === "died" || h.apply.status === "failed"
                  ? "h-apply heat"
                  : "h-apply dim"
              }
              href={
                h.apply.run === null
                  ? undefined
                  : href({ page: "run", id: h.apply.run, step: h.apply.step })
              }
              data-tip={h.apply.reason === "" ? undefined : h.apply.reason}
            >
              {`${h.apply.kind}${h.apply.step === null ? "" : ` ${h.apply.step}`} ${h.apply.status} ${ago(h.apply.endedAt ?? h.apply.startedAt, now)}`}
            </a>
          )}
        </div>
      ))}
    </section>
  );
}
