import {
  DIM,
  bitOutline,
  bodyOutline,
  eyelet,
  offsetOutline,
  pinOutline,
  plateOutline,
  socketEdge,
  tenonEdge,
  tenonOutline,
  toPath,
} from "./geometry.js";
import { nextId, s } from "./svg.js";

// The parts as made objects, under one light above the bench and in front of it: every gradient
// darkens downward, every top edge catches a 1 px highlight and every bottom edge is 1 px darker,
// recesses are shadowed along their upper edge, pins are lit cylinders. Steps are bead-blasted
// aluminium, pins and plates steel, the grant bit brass, rules anodised trays with a steel rail.
// Geometry stays in drawing units; `k` is the drawing's scale, so 1 px lines stay 1 px on screen.

const GRADIENTS = [
  [
    "m-alu",
    [
      [0, "#dfe3e6"],
      [0.18, "#d6dade"],
      [0.7, "#c8cdd1"],
      [0.92, "#bcc2c7"],
      [1, "#aab1b7"],
    ],
  ],
  [
    "m-steel",
    [
      [0, "#a9b0b6"],
      [0.5, "#959da4"],
      [1, "#7f878e"],
    ],
  ],
  [
    "m-pin",
    [
      [0, "#8c949b"],
      [0.35, "#dde1e4"],
      [0.7, "#a3abb1"],
      [1, "#6d757c"],
    ],
    true,
  ],
  // A service pin, green anodised: lit along its axis like the steel it replaces.
  [
    "m-pin-service",
    [
      [0, "#0f4c41"],
      [0.35, "#4fa08b"],
      [0.7, "#1d7865"],
      [1, "#0b3e34"],
    ],
    true,
  ],
  // The value's profile, blue anodised.
  [
    "m-value",
    [
      [0, "#b4c9ea"],
      [0.5, "#93add9"],
      [1, "#7593c6"],
    ],
  ],
  [
    "m-brass",
    [
      [0, "#e6c674"],
      [0.4, "#d2a94f"],
      [1, "#a47d2c"],
    ],
  ],
  [
    "m-tray",
    [
      [0, "#41474c"],
      [0.85, "#363b40"],
      [1, "#2f3337"],
    ],
  ],
  [
    "m-rail",
    [
      [0, "#7a8288"],
      [0.3, "#6e767d"],
      [1, "#5f676d"],
    ],
  ],
  // A seat: the pocket's back wall, in shadow under its upper edge, lighter toward the floor.
  [
    "m-seat",
    [
      [0, "#26292d"],
      [0.25, "#2e3236"],
      [1, "#383d42"],
    ],
  ],
  [
    "m-hole",
    [
      [0, "#202427"],
      [0.65, "#30363a"],
      [1, "#454c51"],
    ],
  ],
  [
    "m-chamfer",
    [
      [0, "#fbfcfc"],
      [0.05, "#eef1f3"],
      [0.5, "#c3c8cc"],
      [0.95, "#8a9197"],
      [1, "#737b82"],
    ],
  ],
  [
    "m-chamfer-steel",
    [
      [0, "#e4e8ea"],
      [0.15, "#c3c9cd"],
      [0.85, "#6f777e"],
      [1, "#5b636a"],
    ],
  ],
  [
    "m-chamfer-tray",
    [
      [0, "#6c747a"],
      [0.03, "#4d5359"],
      [0.97, "#2b2f33"],
      [1, "#222629"],
    ],
  ],
];

const NS = "http://www.w3.org/2000/svg";
let defs = null;

/** The gradients every material drawing on the page fills from. Call once, before drawing. */
export function installMaterials() {
  if (defs) return;
  const root = document.createElementNS(NS, "svg");
  root.setAttribute("aria-hidden", "true");
  root.setAttribute("style", "position:absolute;width:0;height:0;overflow:hidden");
  document.body.prepend(root);
  defs = s("defs", {}, root);

  for (const [id, stops, across] of GRADIENTS) {
    const g = s(
      "linearGradient",
      { id, x1: 0, y1: 0, x2: across ? 1 : 0, y2: across ? 0 : 1 },
      defs,
    );

    for (const [o, c] of stops) s("stop", { offset: o, "stop-color": c }, g);
  }
}

/**
 * Bead-blasted grain: fine noise a few percent strong. The noise is generated in the drawing's
 * units, so each scale gets its own filter and the grain stays one screen pixel fine.
 */
function grain(k) {
  const key = Math.max(0.25, Math.round(k * 20) / 20);
  const id = `grain-${String(key).replace(".", "_")}`;

  if (!document.getElementById(id)) {
    const f = s(
      "filter",
      { id, x: 0, y: 0, width: 1, height: 1, "color-interpolation-filters": "sRGB" },
      defs,
    );

    s(
      "feTurbulence",
      { type: "fractalNoise", baseFrequency: 1.1 * key, numOctaves: 2, seed: 7, result: "n" },
      f,
    );
    s(
      "feColorMatrix",
      {
        in: "n",
        values: "0.33 0.33 0.33 0 0  0.33 0.33 0.33 0 0  0.33 0.33 0.33 0 0  0 0 0 0 1",
        result: "g",
      },
      f,
    );
    s("feComposite", { in: "g", in2: "SourceGraphic", operator: "in" }, f);
  }

  return `url(#${id})`;
}

const HAIR = { "vector-effect": "non-scaling-stroke" };

/**
 * A face in a material. With `inner` (the outline inset by the chamfer), the ring between the two is
 * the chamfer, bright where it faces up and dark where it faces down. Then grain, a rim of light
 * along every upward edge and shade along every downward one, each 1 px on screen.
 */
export function face(
  parent,
  d,
  {
    fill,
    inner = null,
    chamfer = "url(#m-chamfer)",
    k = 1,
    rim = 0.9,
    shade = "#5d656c",
    shadeOpacity = 0.85,
    grained = true,
    cls = "",
    attrs = {},
  },
) {
  const g = s("g", { class: cls || null, ...attrs }, parent);

  if (inner) {
    s("path", { d, fill: chamfer, class: "f-base" }, g);
    s("path", { d: inner, fill, class: "f-fill" }, g);
  } else s("path", { d, fill, class: "f-base" }, g);

  if (grained)
    s(
      "path",
      {
        d,
        fill: "#808080",
        filter: grain(k),
        opacity: 0.08,
        style: "mix-blend-mode:overlay",
        class: "f-grain",
      },
      g,
    );

  const clip = nextId("fc");
  s("path", { d }, s("clipPath", { id: clip }, g));
  const lit = s("g", { "clip-path": `url(#${clip})`, class: "f-edges" }, g);
  const o = 0.5 / k;
  s(
    "path",
    {
      d,
      fill: "none",
      stroke: "#fff",
      "stroke-opacity": rim,
      "stroke-width": 1,
      transform: `translate(0 ${o})`,
      ...HAIR,
    },
    lit,
  );
  s(
    "path",
    {
      d,
      fill: "none",
      stroke: shade,
      "stroke-opacity": shadeOpacity,
      "stroke-width": 1,
      transform: `translate(0 ${-o})`,
      ...HAIR,
    },
    lit,
  );

  return g;
}

/** The chamfer of a part: 2.5 units, never more than 6 px on screen. */
const chamferOf = (k) => Math.min(2.5, 6 / k);

/**
 * A step as a machined part, in part coordinates (x along the rail from the input edge, y down, the
 * rail side at y = H): pins and the bit pressed into its underside, the eyelet on its top edge, the
 * body with its chamfer. A phantom layer holds the same outlines as lines, for parts outside the
 * plan, reused ones and the place a dragged part came from. `owner` links features to their part.
 */
export function drawPart(g, spec, { W, H, k = 1, contacts = [], owner = null, ring = true }) {
  const outline = bodyOutline({ W, H, tenon: spec.tenon, socket: spec.socket });
  const d = toPath(outline);

  if (ring) s("path", { d: toPath(offsetOutline(outline, 4)), class: "ring", ...HAIR }, g);
  const solid = s("g", { class: "solid" }, g);

  const pins = (spec.pins ?? []).map((sv) => ({ sv, d: toPath(pinOutline(sv, H)) }));

  for (const p of pins)
    s(
      "path",
      {
        d: p.d,
        class: `pin${p.sv.startsWith("Secret") ? " is-secret" : ""}`,
        fill: "url(#m-pin-service)",
        "data-link": "f:pin",
        "data-owner": owner,
      },
      solid,
    );

  const bitD = spec.bit ? toPath(bitOutline(W, H)) : null;

  if (bitD)
    face(solid, bitD, {
      fill: "url(#m-brass)",
      shade: "#5e4512",
      rim: 0.7,
      k,
      cls: "bit",
      grained: false,
      attrs: { "data-link": "f:bit", "data-owner": owner },
    });

  if (spec.after) {
    // A steel ring on the top edge, half of it standing proud; the after link ends in its hole.
    const e = eyelet(W);
    const eg = s("g", { class: "eyelet", "data-link": "f:after", "data-owner": owner }, solid);
    s("circle", { cx: e.x, cy: e.y, r: e.r, fill: "url(#m-steel)", class: "eyelet-body" }, eg);
    s("circle", { cx: e.x, cy: e.y - 2.5, r: e.hole, class: "eyelet-hole" }, eg);
  }

  face(solid, d, {
    fill: "url(#m-alu)",
    inner: toPath(offsetOutline(outline, -chamferOf(k))),
    k,
    cls: "body",
  });

  // The value joint in the value's colour: the tenon blue anodised, its edge and the socket's inked.
  if (spec.tenon) {
    face(solid, toPath(tenonOutline({ W, H })), {
      fill: "url(#m-value)",
      shade: "#1e3c6b",
      rim: 0.6,
      k,
      cls: "tenon-wash",
      grained: false,
    });
    s("path", { d: toPath(tenonEdge({ W, H }), false), class: "value-ink", ...HAIR }, solid);
  }

  if (spec.socket)
    s("path", { d: toPath(socketEdge({ H }), false), class: "value-ink", ...HAIR }, solid);

  const ph = s("g", { class: "phantom" }, g);
  s("path", { d, class: "outline", ...HAIR }, ph);

  for (const p of pins) s("path", { d: p.d, class: "outline is-feature", ...HAIR }, ph);

  if (bitD) s("path", { d: bitD, class: "outline is-feature", ...HAIR }, ph);

  // Where pointing at the joint lands, and the edges that light while it does.
  if (spec.tenon) {
    s(
      "path",
      {
        d: toPath(tenonOutline({ W, H })),
        class: "tenon-hit",
        "data-link": "f:tenon",
        "data-owner": owner,
      },
      g,
    );
    s(
      "path",
      {
        d: toPath(tenonEdge({ W, H }), false),
        class: "value-edge",
        "data-link": "f:tenon",
        "data-owner": owner,
        ...HAIR,
      },
      g,
    );
  }

  if (spec.socket)
    s(
      "path",
      {
        d: toPath(socketEdge({ H }), false),
        class: "value-edge",
        "data-link": "f:socket",
        "data-owner": owner,
        ...HAIR,
      },
      g,
    );

  for (const m of contacts)
    s("path", { d: `M${m.x0} ${m.y + 1}H${m.x1}`, class: "contact", ...HAIR }, g);

  return g;
}

/** The steel plate tasks stand on, from x0 to x1 with its top at -t: a setup. */
export function drawPlate(g, x0, x1, { k = 1 } = {}) {
  const outline = plateOutline(x0, x1);
  const d = toPath(outline);
  const solid = s("g", { class: "solid" }, g);

  face(solid, d, {
    fill: "url(#m-steel)",
    inner: toPath(offsetOutline(outline, -Math.min(2, 5 / k))),
    chamfer: "url(#m-chamfer-steel)",
    shade: "#454c52",
    rim: 0.75,
    k,
    cls: "plate-body",
  });
  s("path", { d, class: "outline", ...HAIR }, s("g", { class: "phantom" }, g));

  return g;
}

/**
 * A tray's outline from x0 to x1, top to bottom: corners round where the tray ends, square where it
 * meets the next tray, and a break where it goes on in the next row.
 */
export function trayOutline(
  x0,
  x1,
  top,
  bottom,
  { roundL = true, roundR = true, cutL = false, cutR = false, R = 6 } = {},
) {
  const zig = (x, from, to, dir) => {
    const n = Math.max(2, Math.round(Math.abs(to - from) / 22));
    const pts = [];

    for (let i = 1; i < n; i++)
      pts.push({ x: x + (i % 2 ? 3 : -3) * dir, y: from + ((to - from) * i) / n, r: 0 });

    return pts;
  };

  return [
    { x: x0, y: top, r: roundL && !cutL ? R : 0 },
    { x: x1, y: top, r: roundR && !cutR ? R : 0 },
    ...(cutR ? zig(x1, top, bottom, 1) : []),
    { x: x1, y: bottom, r: roundR && !cutR ? R : 0 },
    { x: x0, y: bottom, r: roundL && !cutL ? R : 0 },
    ...(cutL ? zig(x0, bottom, top, -1) : []),
  ];
}

/** A tray: anodised, its chamfer catching the light, with a clip for what it holds and a lit ring. */
export function drawTray(parent, poly, { k = 1, cls = "tray" } = {}) {
  const g = s("g", { class: cls }, parent);
  const d = toPath(poly);
  s("path", { d, fill: "url(#m-chamfer-tray)", class: "tray-chamfer" }, g);
  s(
    "path",
    { d: toPath(offsetOutline(poly, -2 / k)), fill: "url(#m-tray)", class: "tray-fill" },
    g,
  );
  const clip = nextId("tc");
  s("path", { d }, s("clipPath", { id: clip }, g));
  const ring = toPath(offsetOutline(poly, -3 / k));

  return { g, clip, ring };
}

/** A seat: the pocket machined into the tray where a part stands, its upper wall in shadow. */
export function drawSeat(parent, x, top, bottom, w, { k = 1, clip = null } = {}) {
  const m = 4;
  const R = 6;

  const v = [
    { x: x - m, y: top - m, r: R },
    { x: x + w + m, y: top - m, r: R },
    { x: x + w + m, y: bottom, r: 0 },
    { x: x - m, y: bottom, r: 0 },
  ];

  const d = toPath(v);
  const g = s("g", { class: "seat", "clip-path": clip ? `url(#${clip})` : null }, parent);
  s("path", { d, fill: "url(#m-seat)" }, g);
  const own = nextId("sc");
  s("path", { d }, s("clipPath", { id: own }, g));
  const e = s("g", { "clip-path": `url(#${own})` }, g);
  s(
    "path",
    {
      d,
      fill: "none",
      stroke: "#1d2023",
      "stroke-width": 2,
      transform: `translate(0 ${1 / k})`,
      ...HAIR,
    },
    e,
  );
  s(
    "path",
    {
      d,
      fill: "none",
      stroke: "#565e64",
      "stroke-width": 1,
      transform: `translate(0 ${-0.5 / k})`,
      ...HAIR,
    },
    e,
  );

  return g;
}

/**
 * The steel rail along a tray, from x0 to x1 with its top at 0 and `t` deep, drilled where the rule
 * supplies a service (`holes`, from railSection) and cut through under every open seat (`slots`).
 * `below` is how far the channel of an open floor runs on through the tray under the rail.
 */
export function drawRailSteel(parent, { x0, x1, holes, slots, k = 1, below = 0, clip = null }) {
  const { t, socket: sd } = DIM.rail;
  const g = s("g", { class: "steel", "clip-path": clip ? `url(#${clip})` : null }, parent);
  s("rect", { x: x0, y: 0, width: x1 - x0, height: t, fill: "url(#m-rail)" }, g);
  s("rect", { x: x0, y: 0, width: x1 - x0, height: 1 / k, fill: "#c3c9cd" }, g);
  s("rect", { x: x0, y: t - 1 / k, width: x1 - x0, height: 1 / k, fill: "#4f575d" }, g);

  for (const h of holes) {
    const w = h.x1 - h.x0;
    const cone = w * 0.3;
    const cx = (h.x0 + h.x1) / 2;

    s(
      "path",
      {
        d: `M${h.x0} 0H${h.x1}V${sd - cone}L${cx} ${sd}L${h.x0} ${sd - cone}Z`,
        fill: "url(#m-hole)",
        class: "hole",
      },
      g,
    );
  }

  for (const sl of slots) {
    s(
      "rect",
      {
        x: sl.x0,
        y: 0,
        width: sl.x1 - sl.x0,
        height: t + below,
        fill: "url(#m-hole)",
        class: "channel",
      },
      g,
    );
    s(
      "rect",
      { x: sl.x0, y: 0, width: 1 / k, height: t + below, fill: "#1d2023", class: "channel" },
      g,
    );
  }

  return g;
}
