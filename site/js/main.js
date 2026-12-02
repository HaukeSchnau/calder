import { DIM, bitX, pinX } from "./geometry.js";
import { drawPart, face, installMaterials } from "./materials.js";
import { arrowHead, h, s } from "./svg.js";
import { setupHero } from "./hero.js";

/**
 * The mark: on a small tray, site's dovetail seated in deploy's socket, the joint that makes a
 * pipeline; site in aluminium, deploy in steel so the joint shows, the dovetail and the socket's edge
 * in the value's blue. The same shapes as favicon.svg and the 404 page, in 64 units.
 */
const MARK = {
  site: "M9 13.5Q9 11.5 11 11.5H29V25L39 20V44L29 39V48.5H11Q9 48.5 9 46.5Z",
  deploy: "M31 11.5H53Q55 11.5 55 13.5V46.5Q55 48.5 53 48.5H31V39.9L39.9 44.9V19.1L31 24.1Z",
  tenon: "M29 25L39 20V44L29 39Z",
  edges: "M29 25L39 20V44L29 39M31 39.9L39.9 44.9V19.1L31 24.1",
};

function drawMark() {
  const svg = document.querySelector("[data-mark]");
  const size = 24;
  const k = size / 64;
  svg.setAttribute("viewBox", "0 0 64 64");
  svg.setAttribute("width", size);
  svg.setAttribute("height", size);
  s("rect", { x: 1, y: 1, width: 62, height: 62, rx: 11, fill: "url(#m-tray)" }, svg);
  face(svg, MARK.site, { fill: "url(#m-alu)", k, grained: false });
  face(svg, MARK.deploy, { fill: "url(#m-steel)", k, shade: "#454c52", rim: 0.75, grained: false });
  face(svg, MARK.tenon, { fill: "url(#m-value)", k, shade: "#1e3c6b", rim: 0.6, grained: false });
  s("path", { d: MARK.edges, class: "value-ink", "vector-effect": "non-scaling-stroke" }, svg);
}

/**
 * The key: crops of real parts at 0.6, in their materials, each on a chip of tray as they appear on
 * the bench, so it can't drift from what it explains.
 */
function drawLegend() {
  const ul = document.querySelector("[data-legend]");
  const H = DIM.H;
  const W = 160;
  const k = 0.6;

  const item = (label, draw, [x, y, w, hgt], short) => {
    const li = h("li", {}, ul);

    const svg = s(
      "svg",
      {
        class: "dwg glyph",
        width: Math.round(w * k),
        height: Math.round(hgt * k),
        viewBox: `${x} ${y} ${w} ${hgt}`,
        "aria-hidden": "true",
      },
      li,
    );

    s("rect", { x, y, width: w, height: hgt, rx: 4 / k, fill: "url(#m-tray)" }, svg);
    draw(s("g", {}, svg));
    h("span", { class: "lg-long", html: label }, li);
    h("span", { class: "lg-short", "aria-hidden": "true", html: short }, li);
  };

  item(
    "a value, here <code>StorePath</code> (A)",
    (g) => drawPart(s("g", { class: "part" }, g), { tenon: true }, { W, H, k, ring: false }),
    [W - 14, H / 2 - 28, DIM.tenon.depth + 20, 56],
    "value (A)",
  );
  item(
    "a service it needs (R)",
    (g) =>
      drawPart(s("g", { class: "part" }, g), { pins: ["HttpClient"] }, { W, H, k, ring: false }),
    [pinX("HttpClient") - 14, H - 10, 34, DIM.pin.len + 16],
    "service (R)",
  );
  item(
    "a grant it declares (G)",
    (g) => drawPart(s("g", { class: "part" }, g), { bit: true }, { W, H, k, ring: false }),
    [bitX(W) - 8, H - 10, DIM.bit.w + 16, DIM.bit.depth + 16],
    "grant (G)",
  );
  item(
    "<code>after</code>: orders only",
    (g) => {
      const a = s("g", { class: "after" }, g);
      s("path", { d: "M8 17.5H46", class: "after-line", "vector-effect": "non-scaling-stroke" }, a);
      s("circle", { cx: 8, cy: 17.5, r: 2.5 / k, class: "after-dot" }, a);
      arrowHead(a, 58, 17.5, 1, 0, 10, "after-head");
    },
    [0, 0, 66, 35],
    "<code>after</code>",
  );
  item(
    "not in this plan",
    (g) => drawPart(s("g", { class: "part is-off" }, g), {}, { W: 80, H: 60, k, ring: false }),
    [-14, -12, 60, 40],
    "not in this plan",
  );
}

async function main() {
  installMaterials();
  drawMark();
  await document.fonts.ready;
  drawLegend();
  const hero = setupHero();
  window.__hero = hero;
  hero.derive();
  const { setupSections } = await import("./sections.js");
  setupSections();
}

void main();
