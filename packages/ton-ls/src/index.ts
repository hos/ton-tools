/**
 * Pick working TON liteservers: `filterLiteServers()` benchmarks every server of a
 * network config and returns the ones that answer (`good`) and the fastest of them
 * (`fast`). `LiteConnection` is a ton-lite-client engine for one server whose
 * `close()` leaves nothing running; a shared `RequestPacer` keeps several of them
 * under one requests-per-second limit.
 *
 * @module
 */
export * from "./filter.ts";
export * from "./ip.ts";
export {
  LiteConnection,
  type LiteConnectionOptions,
  LiteServerError,
} from "./lite-connection.ts";
export { RequestPacer } from "./pacer.ts";
