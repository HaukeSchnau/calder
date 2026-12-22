// Layered layout for a run's step graph. Columns come from the longest path over needs, after and
// exits; steps without any edge wrap into a grid. Within a column, nodes follow the average height
// of what feeds them, so a chain of values runs on one straight row.

import type { Domain } from "@calder-ci/api";

export type EdgeKind = "needs" | "after" | "exit";

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface Edge {
  readonly from: string;
  readonly to: string;
  readonly kind: EdgeKind;
  readonly d: string;
}

export interface Layout {
  readonly width: number;
  readonly height: number;
  readonly boxes: ReadonlyMap<string, Box>;
  readonly edges: ReadonlyArray<Edge>;
}

export const NODE_H = 44;
const GAP_X = 44;
const GAP_Y = 14;
const R = 6;

/** A string that only changes when the graph's shape does, so positions survive status updates. */
export const shapeKey = (steps: ReadonlyArray<Domain.StepRun>) =>
  steps
    .map(
      (s) =>
        `${s.name}|${s.needs.join(",")}|${s.after.join(",")}|${s.exits.join(",")}|${s.shards ?? ""}`,
    )
    .join("\n");

const textWidth = (s: string) => s.length * 7 + 70;

export function layout(steps: ReadonlyArray<Domain.StepRun>): Layout {
  const names = new Set(steps.map((s) => s.name));
  const nodes = [...names];

  const links: Array<{ from: string; to: string; kind: EdgeKind }> = [];
  const seen = new Set<string>();

  for (const s of steps) {
    const groups: ReadonlyArray<readonly [EdgeKind, ReadonlyArray<string>]> = [
      ["needs", s.needs],
      ["exit", s.exits],
      ["after", s.after],
    ];

    for (const [kind, deps] of groups) {
      for (const dep of deps) {
        if (!names.has(dep)) continue;
        const id = `${dep}>${s.name}:${kind}`;

        if (dep === s.name || seen.has(id)) continue;
        seen.add(id);
        links.push({ from: dep, to: s.name, kind });
      }
    }
  }

  const preds = new Map<string, Array<string>>(nodes.map((n) => [n, []]));

  for (const l of links) preds.get(l.to)?.push(l.from);

  const column = new Map<string, number>();

  const columnOf = (n: string, trail: ReadonlySet<string> = new Set()): number => {
    const known = column.get(n);

    if (known !== undefined) return known;
    const ps = (preds.get(n) ?? []).filter((p) => !trail.has(p));
    const c = ps.length ? 1 + Math.max(...ps.map((p) => columnOf(p, new Set([...trail, n])))) : 0;
    column.set(n, c);

    return c;
  };

  // Steps nothing connects to (a pull request's checks) would make column 0 a long list, so they wrap
  // into a grid in plan order: the whole graph when it has no edges, otherwise below the layered part.
  const linked = new Set(links.flatMap((l) => [l.from, l.to]));
  const loose = nodes.filter((n) => !linked.has(n));
  const grid = loose.length > 3 ? loose : [];
  const columns: Array<Array<string>> = [];

  for (const n of nodes) if (!grid.includes(n)) (columns[columnOf(n)] ??= []).push(n);

  // A few barycenter sweeps against the previous columns reduce crossings.
  const index = new Map<string, number>();
  const reindex = () => columns.forEach((col) => col.forEach((n, i) => index.set(n, i)));
  reindex();

  for (let sweep = 0; sweep < 3; sweep++) {
    for (const col of columns.slice(1)) {
      const weight = new Map(
        col.map((n) => {
          const ps = preds.get(n) ?? [];

          return [
            n,
            ps.length
              ? ps.reduce((a, p) => a + (index.get(p) ?? 0), 0) / ps.length
              : (index.get(n) ?? 0),
          ] as const;
        }),
      );

      col.sort((a, b) => (weight.get(a) ?? 0) - (weight.get(b) ?? 0));
      reindex();
    }
  }

  const label = (n: string) => steps.find((s) => s.name === n);

  const widthOf = (n: string) => {
    const s = label(n);

    return Math.min(240, Math.max(140, textWidth(n) + (s?.shards ? 24 : 0)));
  };

  const boxes = new Map<string, Box>();
  let x = 0;

  for (const col of columns) {
    const w = Math.max(...col.map(widthOf));
    let bottom = -Infinity;
    let stack = 0;
    const placed: Array<{ n: string; y: number; desired: number | null }> = [];

    for (const n of col) {
      const ps = (preds.get(n) ?? [])
        .map((p) => boxes.get(p))
        .filter((b): b is Box => b !== undefined);

      const desired = ps.length
        ? ps.reduce((a, b) => a + b.y + b.h / 2, 0) / ps.length - NODE_H / 2
        : null;

      const y = Math.max(desired ?? stack, bottom + GAP_Y);
      placed.push({ n, y, desired });
      bottom = y + NODE_H;
      stack = bottom + GAP_Y;
    }

    for (const p of placed) boxes.set(p.n, { x, y: p.y, w, h: NODE_H });
    x += w + GAP_X;
  }

  const top = Math.min(0, ...[...boxes.values()].map((b) => b.y));

  for (const [n, b] of boxes) boxes.set(n, { ...b, y: b.y - top });

  if (grid.length > 0) {
    const perRow = Math.max(columns.length, Math.ceil(Math.sqrt(grid.length / 2)));
    const rows = Math.ceil(grid.length / perRow);

    const gridTop =
      boxes.size > 0 ? Math.max(...[...boxes.values()].map((b) => b.y + b.h)) + GAP_Y * 2 : 0;

    let gx = 0;

    for (let i = 0; i < grid.length; i += rows) {
      const col = grid.slice(i, i + rows);
      const w = Math.max(...col.map(widthOf));
      col.forEach((n, row) =>
        boxes.set(n, { x: gx, y: gridTop + row * (NODE_H + GAP_Y), w, h: NODE_H }),
      );
      gx += w + GAP_X;
    }
  }

  const solid = nodes.map((n) => boxes.get(n)).filter((b): b is Box => b !== undefined);
  // Each source in a column gets its own vertical lane, so trunks of different sources never merge.
  const lanes = new Map<string, number>();

  for (const col of columns)
    col.filter((n) => links.some((l) => l.from === n)).forEach((n, i) => lanes.set(n, i));

  const edges = links
    .map((l) => {
      const a = boxes.get(l.from);
      const b = boxes.get(l.to);

      return a && b ? { ...l, d: route(a, b, solid, lanes.get(l.from) ?? 0) } : null;
    })
    .filter((e): e is Edge => e !== null);

  const all = [...boxes.values()];

  return {
    width: Math.max(0, ...all.map((b) => b.x + b.w)),
    height: Math.max(0, ...all.map((b) => b.y + b.h)),
    boxes,
    edges,
  };
}

/** Right side of the source to left side of the target with one vertical, placed where it doesn't cut through a node. */
function route(a: Box, b: Box, obstacles: ReadonlyArray<Box>, lane: number): string {
  const x1 = a.x + a.w;
  const y1 = a.y + a.h / 2;
  const x2 = b.x;
  const y2 = b.y + b.h / 2;

  if (Math.abs(y1 - y2) < 1) return `M${x1} ${y1}H${x2}`;
  const between = obstacles.filter((o) => o !== a && o !== b && o.x > x1 && o.x + o.w < x2);

  const blocked = (y: number, from: number, to: number) =>
    between.some((o) => o.x < to && o.x + o.w > from && y > o.y - 4 && y < o.y + o.h + 4);

  const lead = 12 + (lane % 4) * 8;
  const nearSource = x1 + lead;
  const nearTarget = x2 - lead;
  const xm = !blocked(y2, nearSource, x2) ? nearSource : nearTarget;
  const dy = y2 > y1 ? 1 : -1;
  const r = Math.min(R, Math.abs(y2 - y1) / 2);

  return `M${x1} ${y1}H${xm - r}Q${xm} ${y1} ${xm} ${y1 + dy * r}V${y2 - dy * r}Q${xm} ${y2} ${xm + r} ${y2}H${x2}`;
}
