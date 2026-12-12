/**
 * `maxRequestsPerSecond` and liteserver rate-limit codes, over real ADNL
 * connections to fake liteservers.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { LsConfig } from "@ton/ls";
import { SourceError } from "../../src/core/errors";
import { LiteSource } from "../../src/source/liteserver/lite-source";
import { startFakeLiteserver } from "../fixtures/liteserver/fake-liteserver";
import mainnet from "../fixtures/liteserver/mainnet.json";

const LOCALHOST = 0x7f000001;
const ADDRESS = "0:abb4d08f5def060d412fa2b62e8ddf90a8ebe02d67ff6aebf409ead2fa48b3af";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function server(options?: Parameters<typeof startFakeLiteserver>[0]): Promise<LsConfig> {
  const fake = await startFakeLiteserver(options);
  cleanup.push(() => fake.close());
  return { ip: LOCALHOST, port: fake.port, id: { key: fake.publicKey } };
}

async function connect(...args: Parameters<typeof LiteSource.connect>) {
  const source = await LiteSource.connect(...args);
  cleanup.push(() => source.close());
  return source;
}

describe("LiteSource rate cap", () => {
  test("maxRequestsPerSecond spaces queries across all servers", async () => {
    const servers = [await server(), await server()];
    const source = await connect({ servers, maxRequestsPerSecond: 20 }); // 50 ms apart
    const startedAt = Date.now();
    // Each getTip is two queries (masterchain info, shards): 8 queries in all.
    await Promise.all(Array.from({ length: 4 }, () => source.getTip()));
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(7 * 50 - 5);
    const calls = source.stats().reduce((sum, s) => sum + s.calls, 0);
    expect(calls).toBe(4);
  });

  test("without it, queries are not delayed", async () => {
    const source = await connect({ servers: [await server(), await server()] });
    const startedAt = Date.now();
    await Promise.all(Array.from({ length: 4 }, () => source.getTip()));
    expect(Date.now() - startedAt).toBeLessThan(200);
  });

  test("a bad maxRequestsPerSecond fails before connecting", async () => {
    const servers = [await server()];
    for (const maxRequestsPerSecond of [0, -1, Number.NaN]) {
      const error = await connect({ servers, maxRequestsPerSecond }).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "INVALID_OPTION" });
    }
  });

  test("liteserver error 228 counts as a rate limit", async () => {
    const servers = [await server({ errorMessage: "quota", errorCode: 228 })];
    const source = await connect({ servers, maxAttempts: 1 });
    const tip = await source.getTip();
    expect(tip.seqno).toBe(mainnet.tip.last.seqno);
    const error = await source.getLastTx(ADDRESS, tip).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SourceError);
    expect((error as SourceError).kind).toBe("rate_limit");
    expect(source.stats()[0]!.errors).toEqual({ rate_limit: 1 });
    expect(source.stats()[0]!.coolingDownMs).toBeGreaterThan(0);
  });
});
