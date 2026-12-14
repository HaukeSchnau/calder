// PROTOTYPE, throwaway (P3: hosts pull their deploys). The per-host reconciler as a pure reducer, so the page
// and the random trace checker drive the same model. Not production code: the real one lives in the controller.
//
// One host's world: the controller's rows (desired generation, applies), what the controller holds in memory
// (agent connected, the apply it watches), and what really happens on the host (the switch in flight, the
// fence file, the system it runs). A controller restart wipes only the in-memory part.

export const initial = (host = "mbp", system = "sys-0") => ({
  host,
  counter: 0, // `fence:host:<host>`, which today's host leases already draw from
  // controller rows
  desired: null, // { gen, system, from }
  applies: [], // { id, kind: "apply" | "trial", gen, system, status: "applying" | "applied" | "failed" | "died", reason }
  trialWanted: null, // { system, run }
  // controller memory
  up: true,
  connected: false,
  watching: null, // id of the apply whose worker the controller follows
  diedThisConnection: false,
  // the host itself
  host_: { running: system, profile: system, fence: 0, switching: null }, // switching: { id, system, fence, kind }
  log: [],
});

const nextId = (s) => s.applies.length + 1;
const say = (s, text) => ({ ...s, log: [...s.log, text] });
const desiredApply = (s) =>
  s.desired && [...s.applies].reverse().find((a) => a.kind === "apply" && a.gen === s.desired.gen);
export const drift = (s) =>
  s.desired !== null && (s.host_.running !== s.desired.system || s.host_.profile !== s.desired.system);

/** What the controller does now, from its rows and what it knows. Push: called on every event. */
export const reconcile = (s0) => {
  let s = s0;
  if (!s.up || !s.connected || s.watching !== null) return s;
  if (s.trialWanted !== null) return start(s, "trial", s.trialWanted.system, s.desired?.gen ?? s.host_.fence);
  if (s.desired === null) return s;
  if (!drift(s)) return s;
  const last = desiredApply(s);
  if (last?.status === "failed")
    return s.log.at(-1)?.startsWith("stuck") ? s : say(s, `stuck: generation ${s.desired.gen} failed (${last.reason}); waits for a newer promotion`);
  if (last?.status === "died" && s.diedThisConnection) return s;
  return start(s, "apply", s.desired.system, s.desired.gen);
};

const start = (s, kind, system, fence) => {
  const id = nextId(s);
  const gen = kind === "apply" ? s.desired.gen : null;
  s = { ...s, applies: [...s.applies, { id, kind, gen, system, status: "applying", reason: "" }], watching: id };
  if (kind === "trial") s = { ...s, trialWanted: null };
  s = say(s, `controller starts ${kind} #${id} of ${system}${gen === null ? "" : ` (generation ${gen})`} on ${s.host}'s agent`);
  // The worker on the host: the fence file refuses an older generation, allows the same one again.
  if (s.host_.switching !== null) return say(s, `  BUG: host already switching #${s.host_.switching.id}`);
  if (fence < s.host_.fence) return finish(s, id, "died", `host deployed with fence ${s.host_.fence} already, newer than ${fence}`);
  return { ...s, host_: { ...s.host_, fence, switching: { id, system, kind, previous: s.host_.running } } };
};

const finish = (s, id, status, reason) => {
  const applies = s.applies.map((a) => (a.id === id ? { ...a, status, reason } : a));
  s = { ...s, applies, watching: s.watching === id ? null : s.watching };
  if (status === "died") s = { ...s, diedThisConnection: true };
  return say(s, `apply #${id} ${status}${reason ? `: ${reason}` : ""}`);
};

export const actions = {
  promote: (s, system) => {
    const gen = Math.max(s.counter + 1, s.host_.fence + 1);
    s = { ...s, counter: gen, desired: { gen, system } };
    return reconcile(say(s, `promotion writes generation ${gen} = ${system} and pins it (the run's step passes now)`));
  },
  trial: (s, system) => reconcile(say({ ...s, trialWanted: { system } }, `a drill asks for a trial of ${system}`)),
  connect: (s) => {
    if (s.connected) return s;
    s = say({ ...s, connected: true, diedThisConnection: false }, `agent connects and reports running ${s.host_.running}`);
    // The agent reports what it runs and which workers it still runs: a worker from before a restart is
    // adopted, not started again; an open row whose worker is gone is settled by what the host runs.
    for (const a of s.applies.filter((a) => a.status === "applying")) {
      if (s.host_.switching?.id === a.id) {
        if (s.watching === null) s = say({ ...s, watching: a.id }, `controller adopts the running apply #${a.id}`);
        continue;
      }
      const ran = s.host_.running === a.system && s.host_.profile === a.system;
      s = finish(s, a.id, ran ? "applied" : "died", ran ? "settled by the host's report" : "worker gone; settled by the host's report");
    }
    return reconcile(s);
  },
  disconnect: (s) => say({ ...s, connected: false }, `agent goes away (asleep, offline, or a switch cut it off); a running switch carries on`),
  // The host's switch ends. ok: probes passed. fail: probes failed, the host went back. lost: the worker died.
  switchEnds: (s, how) => {
    const sw = s.host_.switching;
    if (sw === null) return say(s, "nothing is switching");
    const host_ =
      how === "ok"
        ? { ...s.host_, running: sw.system, profile: sw.system, switching: null }
        : { ...s.host_, switching: null }; // went back, or never left
    s = { ...s, host_ };
    const status = how === "ok" ? "applied" : how === "fail" ? "failed" : "died";
    const reason = how === "ok" ? "" : how === "fail" ? "a probe failed; the host went back" : "the worker was lost";
    // Only a controller that is up and follows the worker hears the result; otherwise the next report tells.
    if (s.up && s.connected && s.watching === sw.id) return reconcile(finish(s, sw.id, status, reason));
    return say(s, `the host finished #${sw.id} (${status}) while the controller couldn't hear it; its next report will tell`);
  },
  // A died apply (infrastructure: lost worker, system not in the cache) is tried again after a backoff.
  backoff: (s) => reconcile(say({ ...s, diedThisConnection: false }, "the retry backoff passes")),
  restart: (s) => {
    s = say({ ...s, up: true, connected: false, watching: null }, "controller restarts: memory gone, rows kept");
    // An apply row still applying whose worker no agent reports gets settled by the host's next report.
    return s;
  },
};

/** Invariants a trace must keep. Returns the broken ones. */
export const broken = (prev, next) => {
  const out = [];
  if (next.applies.filter((a) => a.status === "applying").length > 1 && next.host_.switching === null) {
    // two open rows are fine only while one waits for a report; two live switches never
  }
  if (next.log.some((l) => l.includes("BUG"))) out.push("two switches on one host at once");
  if (next.host_.fence < prev.host_.fence) out.push("host fence went down");
  const started = next.applies.filter((a) => a.kind === "apply").map((a) => a.gen);
  for (let i = 1; i < started.length; i++) if (started[i] < started[i - 1]) out.push(`started generation ${started[i]} after ${started[i - 1]}`);
  if (prev.desired && next.desired && next.desired.gen < prev.desired.gen) out.push("desired went back");
  const applies = next.applies.filter((a) => a.kind === "apply");
  applies.forEach((a, i) => {
    if (a.status === "failed" && applies.slice(i + 1).some((b) => b.gen === a.gen))
      out.push(`generation ${a.gen} switched again after it failed, with no newer promotion`);
  });
  return out;
};
