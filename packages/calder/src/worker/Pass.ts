import { BunSocketServer } from "@effect/platform-bun";
import * as Effect from "effect/Effect";
import type * as NetAddress from "effect/net/NetAddress";
import * as Socket from "effect/socket/Socket";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { type Job, reconnecting } from "./Client.ts";

/**
 * A task's point of no return (Task `pointOfNoReturn`) on the worker's side. As the task starts, its
 * worker tells the controller that it asks before passing it (`announce`). While the command runs, a
 * loopback port answers `calder-pass`, which the command runs just before its point of no return, with
 * the controller's answer (`serve`).
 */

/** The directory of `calder-pass`, which a task with a point of no return gets on its PATH. */
export const bin = resolve(import.meta.dirname, "../../bin");

/** How Effect's RPC server refuses a call it doesn't know, as a controller from before `stoppable` does. */
const unknownCall = (defect: unknown) => String(defect).startsWith("Unknown request tag");

/**
 * Tells the controller that the task asks before its point of no return. False when the controller
 * doesn't know the call: an older one lets every deploy finish, so the task may always pass.
 */
export const announce = (self: Job["Service"]) =>
  reconnecting(self.client.stoppable({ job: self.id, token: self.token })).pipe(
    Effect.as(true),
    Effect.catchDefect((defect) =>
      unknownCall(defect)
        ? self
            .log("calder", "the controller doesn't stop deploys at their point of no return")
            .pipe(Effect.as(false))
        : Effect.die(defect),
    ),
    Effect.orDie,
  );

/** The longest line `calder-pass` sends: its token. */
const lineLimit = 256;

/**
 * Answers `calder-pass` on a loopback port while the scope lasts, and returns the command's environment
 * that leads to it. Each connection that sends the port's token gets the controller's answer, `yes` or
 * `no`. It waits as long as the worker waits for the controller, through reconnects, and is no once the
 * controller withdrew the job or no longer knows it. Other processes of the host reach the port too, so
 * a connection without the token gets no.
 */
export const serve = (self: Job["Service"]) =>
  Effect.gen(function* () {
    const token = randomBytes(16).toString("hex");

    const ask = reconnecting(self.client.pass({ job: self.id, token: self.token })).pipe(
      Effect.catchCause(() => Effect.succeed(false)),
    );

    const answer = (socket: Socket.Socket) =>
      Effect.gen(function* () {
        const reader = yield* socket.reader;
        const writer = yield* socket.writer;
        const decoder = new TextDecoder();
        let said = "";

        while (!said.includes("\n") && said.length <= lineLimit) {
          for (const chunk of yield* reader.pull)
            said += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
        }

        const yes = said.split("\n")[0] === token && (yield* ask);
        yield* writer.write(yes ? "yes\n" : "no\n");
        yield* writer.write(new Socket.CloseEvent());

        // Only after the answer: a log that waits for the controller mustn't hold up the command.
        yield* self.log(
          "calder",
          yes
            ? "passing the point of no return"
            : "stopping before the point of no return: the run was superseded, or the controller no longer knows this job",
        );
      }).pipe(Effect.scoped, Effect.ignore);

    const server = yield* Effect.orDie(BunSocketServer.make({ host: "127.0.0.1", port: 0 }));
    yield* Effect.forkScoped(server.run(answer));
    const { port } = server.address as NetAddress.InetAddress;

    return { CALDER_PASS: `${port} ${token}` };
  });
