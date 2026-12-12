# Changelog

All notable changes to `@ton/ls` are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.0.7] - 2026-12-12

### Added

- `RequestPacer`: spaces queries evenly under a requests-per-second limit. Pass one
  shared instance as `LiteConnectionOptions.pacer` to every connection that counts
  against the same limit (a paid plan's servers). No pacing unless given.
- `LiteServerError`: a `liteServer.error` answer now rejects with this `Error`
  subclass, which keeps the server's numeric `code` (e.g. 228 over TON Console's
  rate limit) next to the message. Existing `message` checks keep working.

## [0.0.6] - 2026-12-10

### Fixed

- `LiteConnection`: a corrupted ADNL stream (seen after a network drop) made adnl
  throw `ADNLPacket: Bad packet hash.` inside the socket's `data` listener, where
  nothing can catch it; under Node the process exited with an uncaught exception.
  The connection is now dropped instead and reconnects after `reconnectMs`;
  queries still pending are sent again on the new connection.

## [0.0.5] - 2026-10-07

### Changed

- Documentation only: the README is rewritten (how servers are picked, what each
  result field means, `LiteConnection`), the package has a module doc, and the
  doc comment of `good` now matches the code (answered at least once).

## [0.0.4] - 2026-10-07

### Added

- `LiteConnection` (and `LiteConnectionOptions`): a ton-lite-client `LiteEngine`
  for one liteserver whose `close()` is final and leaves nothing running — it
  cancels reconnecting and query timeouts, destroys the socket (also mid-handshake)
  and rejects pending queries. Moved here from `@ton/watch`.

### Fixed

- `benchmark()`, and so `filterLiteServers()`, never closed its connections:
  ton-lite-client's `LiteSingleEngine` kept the process alive after the benchmark
  (an unreachable server forever, through a reconnect every 30s). It now uses
  `LiteConnection` and closes every connection before resolving, on timeout and on
  errors too.

### Changed

- The published package contains only `src`, the README, this changelog and the
  license (no tests or tsconfig).

[0.0.7]: https://github.com/hos/ton-tools/releases/tag/ton-ls-v0.0.7
[0.0.6]: https://github.com/hos/ton-tools/releases/tag/ton-ls-v0.0.6
[0.0.5]: https://github.com/hos/ton-tools/releases/tag/ton-ls-v0.0.5
[0.0.4]: https://github.com/hos/ton-tools/releases/tag/ton-ls-v0.0.4
