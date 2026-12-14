# PROTOTYPE, throwaway: P3 host reconciler

Question: with the decisions in the controller and the switches on the host, does a host always end on its
newest generation, one switch at a time, through sleeping laptops, controller restarts during srv-2's own
switch, newer pushes mid-switch, failed generations and drills?

- `reconciler.js`: the model, a pure reducer.
- `node check.mjs [traces] [steps]`: random traces against its rules. 14 Dec 2026: 20,000 traces of 40
  events, 0 broken rules. Mutations caught: no adoption on reconnect (two switches at once), trials drawing a
  new fence (the host never converges), retrying a failed generation.
- `./build.sh` writes `index.html`: the model with walkthroughs, the evidence and the PR plan.

Verdict: the controller decides and pushes (Start orders on the agent's existing `work` stream); a trial runs
under the desired generation's fence; an agent's connect reports its system and running workers, which a
restarted controller adopts or settles. Lives on bookmark `prototype/p3-host-reconciler`, never on main.
