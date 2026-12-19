// Run by proxy-idle.test.ts under Bun, whose server the agent's proxy is and vitest's Node lacks: asks a
// job's proxy (ControllerProxy.ts `serve`) for `/store` from a controller that answers after 16 s, and for a
// push that ends after 16 s, both past Bun's 10 s idle timeout, and prints what the worker got.
import * as Effect from "effect/Effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "#/ControllerProxy.ts";

const controller = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  fetch: async () => {
    await Bun.sleep(16_000);

    return new Response("late");
  },
});

const dir = mkdtempSync(join(tmpdir(), "proxy-idle-"));
const socket = join(dir, "proxy.sock");

const ask = (path: string, init: RequestInit = {}) =>
  fetch(`http://localhost${path}`, { ...init, unix: socket }).then(
    async (response) => ({ status: response.status, body: await response.text() }),
    (error: { code?: string }) => ({ error: error.code ?? String(error) }),
  );

try {
  const got = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* serve(socket, `http://127.0.0.1:${controller.port}`, {
          push: () => Bun.sleep(16_000).then(() => ({ ok: true, message: "pushed" })),
        });

        return yield* Effect.promise(async () => {
          const [store, push] = await Promise.all([
            ask("/store"),
            ask("/push", { method: "POST", body: JSON.stringify({ drvs: [] }) }),
          ]);

          return { store, push };
        });
      }),
    ),
  );

  console.log(JSON.stringify(got));
} finally {
  await controller.stop(true);
  rmSync(dir, { recursive: true, force: true });
}
