/**
 * The most evaluators an evaluation of `attrs` attributes runs at once, each with a shard of them (Resolve.ts
 * `shardPlan`): a few attributes share too much to be worth a second one.
 */
export const most = (attrs: number) => (attrs < 4 ? 1 : 4);

/** What one evaluator may hold before a new one goes on: enough for the largest host configuration. */
export const budget = 4 * 1024 ** 3;

/**
 * The job memory one evaluator needs to get its `budget`: a worker keeps 20% of its job's memory free,
 * beside the 0.25 GiB it holds itself at most (Resolve.ts `jobMemory`).
 */
export const memory = budget / 0.8 + 0.25 * 1024 ** 3;
