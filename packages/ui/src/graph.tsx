import { Domain } from "@calder-ci/api";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { agentWaitsAtom } from "./data.ts";
import { article, dur, stepDuration } from "./format.ts";
import { layout, shapeKey, type Box, type Layout } from "./layout.ts";
import { StepMark, Swatch, hasBits, useNow } from "./ui.tsx";

interface Props {
  readonly steps: ReadonlyArray<Domain.StepRun>;
  readonly selected: string | null;
  readonly onSelect: (name: string) => void;
}

const done = (s: Domain.StepStatus | undefined) => s === "passed" || s === "reused";

/** Elapsed against the step's usual duration, 0 to 1; null when there is no history to compare with. */
export const progressOf = (step: Domain.StepRun, now: number) =>
  step.status === "running" && step.startedAt !== null && step.expectedMs
    ? Math.min(1, (now - step.startedAt) / step.expectedMs)
    : null;

/** The short line under a step: how long, or why not. */
export function Meta({
  step,
  steps,
  short = false,
}: {
  readonly step: Domain.StepRun;
  readonly steps: ReadonlyArray<Domain.StepRun>;
  readonly short?: boolean;
}) {
  const now = useNow();

  const wait = useAtomValue(agentWaitsAtom).find(
    (w) => w.run.id === step.runId && w.step.name === step.name,
  );

  const d = stepDuration(step, now);

  switch (step.status) {
    case "running":
      return (
        <span>
          <span className="heat">
            {short || step.expectedMs ? "" : "running "}
            {dur(d ?? 0)}
          </span>
          {!short && step.expectedMs ? (
            <span className="dim"> of ~{dur(step.expectedMs)}</span>
          ) : null}
        </span>
      );
    case "queued":
      if (wait && !short)
        return (
          <span className="dim">
            waits for {wait.agent ?? `${article(wait.platform)} ${wait.platform} agent`}{" "}
            {dur(now - (step.queuedAt ?? now))}
          </span>
        );

      return (
        <span className="dim">queued{short ? "" : ` ${dur(now - (step.queuedAt ?? now))}`}</span>
      );
    case "pending": {
      if (short) return <span className="dim">pending</span>;

      const wait = [...step.needs, ...step.after, ...step.exits].find(
        (n) => !done(steps.find((s) => s.name === n)?.status),
      );

      return <span className="dim">{wait ? `waits for ${wait}` : "pending"}</span>;
    }

    case "passed":
      return <span>{dur(d ?? 0)}</span>;
    case "reused":
      if (Domain.unneeded(step))
        return (
          <span className="dim">
            {short ? "not needed" : "not needed: no task that starts from it ran"}
          </span>
        );

      if (step.kind === "setup")
        return <span className="dim">{short ? "ready" : "already set up"}</span>;

      if (step.reusedFrom === null)
        return <span className="dim">{short ? "built" : "already built"}</span>;

      return (
        <span className="dim">{short ? "reused" : `reused from #${step.reusedFrom.number}`}</span>
      );
    case "failed":
      return (
        <span className="bad">
          {short ? "" : "failed after "}
          {dur(d ?? 0)}
        </span>
      );
    case "died":
      return <span className="bad">died{short ? "" : ` after ${dur(d ?? 0)}`}</span>;
    case "blocked": {
      if (short) return <span className="dim">blocked</span>;

      const by = [...step.needs, ...step.after].find((n) => {
        const s = steps.find((x) => x.name === n);

        return s && !done(s.status);
      });

      return <span className="dim">{by ? `blocked by ${by}` : "blocked"}</span>;
    }

    case "cancelled":
      return <span className="dim">cancelled</span>;
    case "skipped":
      return (
        <span className="dim">{short ? "skipped" : `skipped: ${step.error?.message ?? ""}`}</span>
      );
  }
}

export function Graph({ steps, selected, onSelect }: Props) {
  const key = shapeKey(steps);
  // Positions depend only on the graph's shape, not on statuses.
  const shape: Layout = useMemo(() => layout(steps), [key]);
  const byName = new Map(steps.map((s) => [s.name, s]));

  const frame = useRef<HTMLDivElement>(null);
  const [avail, setAvail] = useState(0);
  useLayoutEffect(() => {
    const el = frame.current;

    if (!el) return;
    const observer = new ResizeObserver(() => setAvail(el.clientWidth));
    observer.observe(el);
    setAvail(el.clientWidth);

    return () => observer.disconnect();
  }, []);
  const pad = 2;
  const W = shape.width + pad * 2;
  const H = shape.height + pad * 2;
  const scale = avail > 0 ? Math.max(0.72, Math.min(1, avail / W)) : 1;

  const now = useNow();

  return (
    <div ref={frame} className="graph-frame">
      <div
        className="graph"
        style={{
          width: W,
          height: H,
          transform: scale < 1 ? `scale(${scale})` : undefined,
          marginBottom: scale < 1 ? -(1 - scale) * H : undefined,
        }}
      >
        <svg className="edges" width={W} height={H} aria-hidden="true">
          <defs>
            <marker
              id="exit-end"
              viewBox="0 0 8 8"
              refX="7"
              refY="4"
              markerWidth="7"
              markerHeight="7"
            >
              <circle cx="4" cy="4" r="2.6" />
            </marker>
          </defs>
          <g transform={`translate(${pad} ${pad})`}>
            {[...shape.edges]
              .sort(
                (a, b) =>
                  Number(a.kind === "needs" || a.kind === "exit") -
                  Number(b.kind === "needs" || b.kind === "exit"),
              )
              .map((e) => {
                const from = byName.get(e.from)?.status;
                const to = byName.get(e.to)?.status;

                const state =
                  to === "blocked" || to === "cancelled" || to === "skipped"
                    ? "off"
                    : to === "running" && done(from)
                      ? "live"
                      : !done(from) && from !== "running"
                        ? "pending"
                        : "";

                const hot = selected !== null && (e.from === selected || e.to === selected);

                return (
                  <path
                    key={`${e.from}>${e.to}:${e.kind}`}
                    className={`${e.kind} ${state}${hot ? " hot" : ""}`}
                    d={e.d}
                    markerEnd={e.kind === "exit" ? "url(#exit-end)" : undefined}
                  />
                );
              })}
          </g>
        </svg>
        <div className="nodes" style={{ left: pad, top: pad }}>
          {steps.map((s) => {
            const box = shape.boxes.get(s.name);

            if (!box) return null;

            return (
              <button
                key={s.name}
                type="button"
                className={`gn s-${s.status} k-${s.kind}${selected === s.name ? " sel" : ""}`}
                style={boxStyle(box)}
                onClick={() => onSelect(s.name)}
                data-step={s.name}
              >
                <span className="head">
                  <Swatch k={s.key} solid={hasBits(s.status)} />
                  <span className="nm">
                    {s.name}
                    {s.shards ? <span className="shards">×{s.shards}</span> : null}
                    <Unstable step={s} />
                    <NotCached step={s} />
                  </span>
                  <StepMark status={s.status} />
                </span>
                <span className="sub">
                  <Meta step={s} steps={steps} />
                </span>
                <Progress step={s} now={now} />
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

const boxStyle = (b: Box) => ({ left: b.x, top: b.y, width: b.w, height: b.h });

/** A task whose key had the other outcome in an earlier run. */
const Unstable = ({ step }: { readonly step: Domain.StepRun }) =>
  step.contradicts === null ? null : (
    <span
      className="shards heat"
      data-tip={`${step.status === "passed" ? "Failed" : "Passed"} with the same key in #${step.contradicts.number}`}
    >
      unstable
    </span>
  );

/** A build whose output the binary cache didn't take. */
const NotCached = ({ step }: { readonly step: Domain.StepRun }) =>
  step.publishError === null ? null : (
    <span className="shards heat" data-tip={`Not in the binary cache: ${step.publishError}`}>
      not cached
    </span>
  );

function Progress({ step, now }: { readonly step: Domain.StepRun; readonly now: number }) {
  const p = progressOf(step, now);

  return p === null ? null : (
    <span className="prog" aria-hidden="true">
      <i style={{ width: `${(p * 100).toFixed(1)}%` }} />
    </span>
  );
}

/** Narrow screens: the same steps as a list in graph order. */
export function GraphList({ steps, selected, onSelect }: Props) {
  const shape = useMemo(() => layout(steps), [shapeKey(steps)]);

  const ordered = [...steps].sort((a, b) => {
    const pa = shape.boxes.get(a.name);
    const pb = shape.boxes.get(b.name);

    return (pa?.x ?? 0) - (pb?.x ?? 0) || (pa?.y ?? 0) - (pb?.y ?? 0);
  });

  return (
    <div className="graph-list">
      {ordered.map((s) => (
        <ListRow key={s.name} step={s} steps={steps} selected={selected} onSelect={onSelect} />
      ))}
    </div>
  );
}

function ListRow({ step, steps, selected, onSelect }: { readonly step: Domain.StepRun } & Props) {
  return (
    <button
      type="button"
      className={`gr s-${step.status}${selected === step.name ? " sel" : ""}`}
      onClick={() => onSelect(step.name)}
    >
      <Swatch k={step.key} solid={hasBits(step.status)} />
      <span className="nm">
        {step.name}
        {step.shards ? <span className="shards">×{step.shards}</span> : null}
      </span>
      <span className="mt">
        <Meta step={step} steps={steps} />
      </span>
      <span className="mk">
        <StepMark status={step.status} />
      </span>
    </button>
  );
}

export function Legend() {
  return (
    <p className="legend">
      <span>
        <svg width="22" height="6">
          <path d="M0 3H22" className="lg-needs" />
        </svg>
        needs a value
      </span>
      <span>
        <svg width="22" height="6">
          <path d="M0 3H22" className="lg-after" />
        </svg>
        runs after
      </span>
      <span>
        <svg width="22" height="6">
          <path d="M0 3H18" className="lg-exit" />
          <circle cx="19" cy="3" r="2.4" className="lg-exit-end" />
        </svg>
        reads the outcome
      </span>
      <span>
        <i className="sw" style={{ "--g": "#8fc1a9" }} />
        <i className="sw" style={{ "--g": "#86a8e7" }} />
        glaze: same colour, same inputs
      </span>
    </p>
  );
}
