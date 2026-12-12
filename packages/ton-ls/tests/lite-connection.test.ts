import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import net from "node:net";
import { LiteClient } from "ton-lite-client";
import { Functions } from "ton-lite-client/dist/schema.js";
import { LiteConnection, LiteServerError } from "../src/lite-connection.ts";
import { RequestPacer } from "../src/pacer.ts";
import { startFakeLiteserver, TIP } from "./fixtures/fake-liteserver.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  mock.restore();
});

async function fakeServer(options?: Parameters<typeof startFakeLiteserver>[0]) {
  const server = await startFakeLiteserver(options);
  cleanup.push(() => server.close());
  return server;
}

function connectTo(
  server: { port: number; publicKey: string },
  reconnectMs?: number,
  pacer?: RequestPacer,
) {
  const engine = new LiteConnection({
    host: `tcp://127.0.0.1:${server.port}`,
    publicKey: Buffer.from(server.publicKey, "base64"),
    reconnectMs,
    pacer,
  });
  cleanup.push(() => engine.close());
  return engine;
}

async function until(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await Bun.sleep(5);
  }
}

const getTime = (engine: LiteConnection, timeout?: number) =>
  engine.query(Functions.liteServer_getTime, { kind: "liteServer.getTime" }, { timeout });

/** Accepts connections and drops them at once, counting them. */
async function droppingServer(): Promise<{ port: number; accepted: () => number }> {
  let accepted = 0;
  const server = net.createServer((socket) => {
    accepted++;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise((resolve) => server.close(resolve)));
  return { port: (server.address() as net.AddressInfo).port, accepted: () => accepted };
}

describe("LiteConnection", () => {
  test("handshakes and decodes answers", async () => {
    const engine = connectTo(await fakeServer());
    await until(() => engine.isReady());
    const info = await new LiteClient({ engine }).getMasterchainInfoExt();
    expect(info.last.seqno).toBe(TIP.seqno);
  });

  test("a liteServer.error rejects with its message and code", async () => {
    const engine = connectTo(
      await fakeServer({ errorMessage: "cannot load block", errorCode: 228 }),
    );
    await until(() => engine.isReady());
    const error = await getTime(engine).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LiteServerError);
    expect(error).toMatchObject({ message: "cannot load block", code: 228 });
  });

  test("a shared pacer spaces the queries of every connection using it", async () => {
    const pacer = new RequestPacer(20); // one query per 50 ms
    const server = await fakeServer();
    const engines = [connectTo(server, undefined, pacer), connectTo(server, undefined, pacer)];
    await until(() => engines.every((engine) => engine.isReady()));
    const answeredAt: number[] = [];
    const startedAt = Date.now();
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        new LiteClient({ engine: engines[i % 2]! })
          .getMasterchainInfo()
          .then(() => answeredAt.push(Date.now() - startedAt)),
      ),
    );
    answeredAt.sort((a, b) => a - b);
    // Six queries over two connections: the last starts 5 intervals after the first.
    expect(answeredAt.at(-1)!).toBeGreaterThanOrEqual(5 * 50 - 5);
    for (let i = 1; i < answeredAt.length; i++) {
      expect(answeredAt[i]! - answeredAt[i - 1]!).toBeGreaterThan(30);
    }
  });

  test("queries made before the connection is ready are sent once it is", async () => {
    const engine = connectTo(await fakeServer());
    expect(engine.isReady()).toBe(false);
    const info = await new LiteClient({ engine }).getMasterchainInfoExt();
    expect(info.last.seqno).toBe(TIP.seqno);
  });

  test("an unanswered query times out", async () => {
    const engine = connectTo(await fakeServer());
    await until(() => engine.isReady());
    await expect(getTime(engine, 50)).rejects.toThrow("Timeout");
  });

  test("close() rejects pending queries, and later ones", async () => {
    const server = await fakeServer();
    const engine = connectTo(server);
    await until(() => engine.isReady());
    const pending = getTime(engine, 60_000);
    engine.close();
    await expect(pending).rejects.toThrow("Engine is closed");
    await expect(getTime(engine)).rejects.toThrow("Engine is closed");
    expect(engine.isClosed()).toBe(true);
    expect(engine.isReady()).toBe(false);
    await until(() => server.connections === 0);
  });

  test("close() destroys a socket stuck in the handshake", async () => {
    const server = await fakeServer({ silent: true });
    const engine = connectTo(server);
    await until(() => server.connections === 1);
    engine.close();
    await until(() => server.connections === 0);
  });

  test("a corrupted packet drops the connection instead of throwing out of the socket", async () => {
    // Node reports an error thrown by a socket's `data` listener as an uncaught
    // exception (Bun turns it into a socket `error`), so record what escapes it.
    const escaped: unknown[] = [];
    const emit = net.Socket.prototype.emit;
    spyOn(net.Socket.prototype, "emit").mockImplementation(function (
      this: net.Socket,
      event: string | symbol,
      ...args: unknown[]
    ) {
      try {
        return emit.call(this, event, ...args);
      } catch (error) {
        if (event === "data") escaped.push(error);
        throw error;
      }
    });
    const server = await fakeServer({ corruptAnswers: 1 });
    const engine = connectTo(server, 10);
    let closes = 0;
    engine.on("close", () => closes++);
    await until(() => engine.isReady());
    // The first answer has a bad hash: the connection is dropped, the query is sent
    // again on the next connection and answered there.
    const info = await new LiteClient({ engine }).getMasterchainInfoExt();
    expect(info.last.seqno).toBe(TIP.seqno);
    expect(closes).toBe(1);
    expect(engine.isReady()).toBe(true);
    expect(escaped).toEqual([]);
  });

  test("reconnects after the connection drops, never after close()", async () => {
    const server = await droppingServer();
    // Any valid Ed25519 key: the connection is dropped before the handshake matters.
    const { publicKey } = await fakeServer();
    const engine = connectTo({ port: server.port, publicKey }, 10);
    await until(() => server.accepted() >= 3);
    engine.close();
    const accepted = server.accepted();
    await Bun.sleep(100);
    expect(server.accepted()).toBe(accepted);
  });
});
