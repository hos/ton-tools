# Changelog

All notable changes to ton-watch are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow the
[stability policy](docs/stability.md) (semver, where a 0.x minor release
may break and a patch release never does).

## [0.2.3] - 2026-12-12

### Added

- `LiteSource` option `maxRequestsPerSecond`: caps liteserver queries per second
  across all of the source's servers together (paid plans such as TON Console
  limit the account, not each server), spacing them evenly. No cap unless set.
  See [liteservers](docs/liteservers.md#staying-under-a-rate-limit).

### Fixed

- Liteserver error code 228 (TON Console's answer over its rate limit) is now
  classified as `rate_limit`, so that server cools down instead of the refusal
  counting as an ordinary failure. Requires `@ton/ls` 0.0.7.

## [0.2.2] - 2026-12-10

### Fixed

- A corrupted liteserver stream (seen after the network dropped and came back)
  crashed the host process under Node with an uncaught `ADNLPacket: Bad packet
  hash.` thrown from adnl's socket listener. The connection to that server is now
  dropped and reconnected, and its pending queries retried, like any other
  disconnect. Requires `@ton/ls` 0.0.6.

## [0.2.1] - 2026-12-06

### Fixed

- A new transaction on an account that stays deleted (a bounced message to a
  deleted wallet) was missed in `poll` mode, and in `blocks` mode its listed
  transaction was overwritten by the older deletion at the next reconciliation.
  While any watched account is deleted, its transactions now come from block
  listings (in `poll` mode this costs one listing per block). Not covered:
  transactions of an already deleted account made while ton-watch was not
  running.
- A failed search for a deleted account's last transaction was retried on every
  block; it now backs off (doubling from `tickMs`, up to 5 minutes).
- Docs: the 0.2.0 latency claim ("within about one block, ~0.4 s") counted from
  the masterchain block. From the transaction's time it is ~1.7 s median on
  mainnet, most of it the chain's own confirmation (see
  [performance](docs/performance.md)).

## [0.2.0] - 2026-12-06

### Changed

- New transactions are seen within about one block. With `LiteSource` each
  tick now waits on the liteserver for the next masterchain block instead of
  sleeping `tickMs`; `tickMs` (default 1000) is only the longest time between
  looks. `TxSource.getTip()` accepts `{ after, maxWaitMs }` for this; sources
  that cannot wait ignore it.
- Defaults: `maxIdlePollMs` is 0 (poll every address on every tick, no idle
  backoff), and `detect: "auto"` switches to `blocks` from 4 addresses instead
  of 50, which keeps the call cost bounded. Set them back explicitly
  (`maxIdlePollMs: 30_000`, `autoBlocksThreshold: 50`) for the old behaviour.

### Fixed

- An account whose last transaction deleted it (end status nonexist, e.g. a
  wallet emptied with send mode 128+32) no longer leaves that transaction
  unindexed: the liteserver reports no state for it, so the indexer now finds
  the last transaction near the newest block instead.

## [0.1.3] - 2026-10-07

### Changed

- Documentation only: the reference is one page per topic under `docs/`
  (consumers, API, decoding, service, webhooks, metrics, liteservers, storage,
  performance, stability, development), listed by feature in the README.

## [0.1.2] - 2026-10-07

### Changed

- Documentation only: the README is now a short introduction (quickstart and
  recipes for TON payments, jettons and webhooks); the full reference moved,
  unchanged, to `docs/library.md`, `docs/service.md` and `docs/operations.md`.

## [0.1.1] - 2026-10-07

### Changed

- Documentation only: `@ton/watch/parse` has a module doc, and README links to
  files that are not part of the published package (examples, benchmarks, test
  fixtures, release steps) point to GitHub instead of breaking on jsr.io.

## [0.1.0] - 2026-10-07

First release, published on JSR as [`@ton/watch`](https://jsr.io/@ton/watch)
(Bun only; not on npm). Requires [`@ton/ls`](https://jsr.io/@ton/ls) 0.0.4, which
must be published first (it provides `LiteConnection`).

### Added

- `TonWatch`: indexes every transaction of an explicit set of addresses from TON
  liteservers — fetched in any order and in parallel, delivered strictly in chain
  order and never past a gap. Outages of days or weeks are a backlog, not a jam.
- Consumers (`watch.process()`): per-address or global (`order: "global"`,
  watermark-based) delivery; persisted cursors; exactly-once handler writes through
  `ctx.db` with the transactional `PgStore`, at-least-once otherwise; retry, skip
  and dead-letter failure policies with replay and discard; single-instance locks
  with hot standby (`lock: "wait"`); rewind, delete and lag across processes.
  `TonWatch<Db>` types `ctx.db` from the store.
- Addresses as `Address` or friendly/raw strings; every output uses lowercase raw.
  `addAddress(address, { from: "now" | "earliest" | lt })` at runtime.
- Change detection by polling or by listing new shard blocks (`detect: "auto"`
  switches by address count); long missing ranges split into parallel walks.
- `LiteSource`: liteserver pool with rotation, rate-limit cooldown, timeouts,
  archival fallback and per-page chain validation.
- Stores: `PgStore` (`pg` or PGlite; schema `ton_watch`) and `MemoryStore`.
  Never-destructive, checksummed, concurrent-safe migrations with a compatibility
  guard for rolling deploys ([docs/migrations.md](docs/migrations.md)).
- `TonWatchError` with stable codes and the `isTonWatchError` guard;
  `ConsumerLockedError`, `CursorConflictError`, `MigrationError`, `SourceError`.
- `health({ maxLagSeconds })`, `status()`, `watermark()`; `stop()` (pause) vs
  `close()` (final, closes store and source).
- Prompt `stop()`/`close()`: nothing new starts and nothing is retried once
  stopping; requests in flight get `stopTimeoutMs` (default 5s, `0` abandons at
  once), then are abandoned through an `AbortSignal` and refetched after the next
  start as gaps. Both always resolve; a consumer handler in progress is never
  interrupted and is waited for. `close()` rejects only if closing the source or
  store fails. `TxSource` and `HistorySource` methods take an optional
  `{ signal }` (`SourceCallOptions`; `findTxNear` takes `FindTxNearOptions`).
- `@ton/watch/parse`: transaction decoding — outcome and bounce flags, comments,
  TEP-74 jettons, TEP-62 NFTs, `incomingPayment` and `incomingJettonTransfer`.
- `@ton/watch/webhook`: receiver side of the service webhooks — `verifySignature`
  (several secrets, for rotation), header names, `WebhookPayload` types.
- `@ton/watch/toncenter` (experimental): toncenter as a history plug-in, in
  `fallback` or `boost` mode.
- `@ton/watch/advanced` (experimental): standalone `Indexer` and `Consumer`, the
  `Store` and `TxSource` contracts, chain helpers.
- Service and CLI (`ton-watch`): `run`, `deliver`, `add`, `remove`, `list`, and
  consumer management (`consumers`, `rewind`, `dead-letters`, `replay`, `discard`,
  `delete-consumer`); configuration through `TON_WATCH_*` environment variables.
  Run from the installed package through `run()` in `@ton/watch/cli`.
- Webhook delivery (payload `version: 1`): signed with HMAC-SHA256
  (`TON-Watch-Signature`, rotation via `TON_WATCH_WEBHOOK_SECRET_PREVIOUS`),
  `Idempotency-Key`, per-target ordering, retry, skip or dead-letter.
- HTTP endpoints: `/health` and `/consumers` (stable JSON, `version: 1`),
  `/metrics` (Prometheus, with `ton_watch_build_info` and opt-in per-address
  series), `/status` (unstable).

[0.2.3]: https://github.com/hos/ton-tools/releases/tag/ton-watch-v0.2.3
[0.2.2]: https://github.com/hos/ton-tools/releases/tag/ton-watch-v0.2.2
[0.2.1]: https://github.com/hos/ton-tools/releases/tag/ton-watch-v0.2.1
[0.2.0]: https://github.com/hos/ton-tools/releases/tag/ton-watch-v0.2.0
[0.1.3]: https://github.com/hos/ton-tools/releases/tag/ton-watch-v0.1.3
[0.1.2]: https://github.com/hos/ton-tools/releases/tag/ton-watch-v0.1.2
[0.1.1]: https://github.com/hos/ton-tools/releases/tag/ton-watch-v0.1.1
[0.1.0]: https://github.com/hos/ton-tools/releases/tag/ton-watch-v0.1.0
