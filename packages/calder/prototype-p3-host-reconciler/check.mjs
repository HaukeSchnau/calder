// PROTOTYPE, throwaway: random event traces against the reconciler model, checking its invariants and that a
// host that stays reachable converges. Run: node check.mjs [traces] [steps]
import { actions, broken, drift, initial } from "./reconciler.js";

const traces = Number(process.argv[2] ?? 20000);
const steps = Number(process.argv[3] ?? 40);
let seed = 7;
const rand = (n) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);

const events = [
  ["promote", (s) => actions.promote(s, `sys-${s.counter + 1}`)],
  ["trial", (s) => actions.trial(s, "drill")],
  ["connect", (s) => actions.connect(s)],
  ["disconnect", (s) => actions.disconnect(s)],
  ["switch ok", (s) => actions.switchEnds(s, "ok")],
  ["switch fail", (s) => actions.switchEnds(s, "fail")],
  ["switch lost", (s) => actions.switchEnds(s, "lost")],
  ["backoff", (s) => actions.backoff(s)],
  ["restart", (s) => actions.restart(s)],
];

let failures = 0;
const counts = { converged: 0, stuckFailed: 0, noDesired: 0 };

for (let t = 0; t < traces; t++) {
  let s = initial();
  const trace = [];
  for (let i = 0; i < steps; i++) {
    const [name, act] = events[rand(events.length)];
    const next = act(s);
    trace.push(name);
    const bad = broken(s, next);
    if (bad.length > 0 && failures++ < 5) console.log("BROKEN", bad, trace.join(" > "), "\n", next.log.slice(-6).join("\n "));
    s = next;
  }
  // Quiesce: the host comes back and stays, every switch passes, backoffs pass.
  for (let i = 0; i < 12; i++) {
    s = actions.connect(s);
    if (s.host_.switching !== null) s = actions.switchEnds(s, "ok");
    s = actions.backoff(s);
  }
  if (s.desired === null) counts.noDesired++;
  else if (!drift(s)) counts.converged++;
  else {
    const last = [...s.applies].reverse().find((a) => a.kind === "apply" && a.gen === s.desired.gen);
    if (last?.status === "failed") counts.stuckFailed++;
    else if (failures++ < 5) console.log("DID NOT CONVERGE", trace.join(" > "), "\n", s.log.slice(-8).join("\n "));
  }
}

console.log(JSON.stringify({ traces, steps, failures, ...counts }));
process.exit(failures === 0 ? 0 : 1);
