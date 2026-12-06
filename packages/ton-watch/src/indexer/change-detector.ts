import { abbreviateAddress, workchainOf } from "../core/address";
import { classifyError, errorMessage } from "../core/errors";
import { endsInDeletion } from "../core/transaction";
import { type TxId, txIdEquals } from "../core/types";
import type { Metrics } from "../metrics/metrics";
import type { ChainTip, TxSource } from "../source/source";
import type { Store } from "../stores/store";
import { abortable, mapConcurrent } from "../util/async";
import type { Logger } from "../util/logger";
import type { IndexerSettings } from "./options";
import { Run } from "./run";
import type { AddressTable, TrackedAddress } from "./tracked-address";

/** Longest wait between searches for a deleted account's last transaction. */
const MAX_DELETED_RETRY_MS = 5 * 60_000;

type DetectorSettings = Pick<
  IndexerSettings,
  "concurrency" | "tickMs" | "detect" | "autoBlocksThreshold" | "maxIdlePollMs" | "reconcileMs"
>;

/**
 * Finds out which addresses have new transactions, updating each tracked address's
 * `observed` last transaction. Polls account state per address, or lists the
 * transactions of every new block once (see `DetectMode`), with periodic direct
 * reconciliation so a missed listing cannot hide a transaction for long.
 */
export class ChangeDetector {
  private lastDetectedTip: ChainTip | null = null;
  /** Block listing is only trusted once every address has a verified starting point. */
  private blocksVerified = false;
  /**
   * Deleted accounts have no state to poll, so their new transactions (a bounce,
   * say) are only seen in block listings: the tip up to which blocks were listed
   * for them. Null while no tracked account is deleted.
   */
  private deletedListedTip: ChainTip | null = null;

  constructor(
    private readonly source: TxSource,
    private readonly store: Store,
    private readonly addresses: AddressTable,
    private readonly settings: DetectorSettings,
    private readonly metrics: Metrics,
    private readonly logger: Logger,
  ) {}

  /**
   * Runs detection for a new tip; on the same tip only first-time addresses are
   * read. Once a stop of `run` is requested it reads nothing more; once `run` is
   * abandoned it rejects, leaving the tip to be detected again.
   */
  async detect(tip: ChainTip, run: Run = new Run()): Promise<void> {
    if (this.lastDetectedTip && tip.seqno === this.lastDetectedTip.seqno) {
      await this.poll(
        this.addresses.all().filter((tracked) => !tracked.observed),
        tip,
        run,
      );
      return;
    }
    await this.detectNewBlocks(tip, run);
    run.signal.throwIfAborted();
    // Interrupted: not every address was read at this tip.
    if (run.stopRequested) return;
    this.lastDetectedTip = tip;
  }

  private useBlocks(): boolean {
    if (!this.source.getTouchedAccounts) return false;
    if (this.settings.detect === "blocks") return true;
    if (this.settings.detect === "poll") return false;
    return this.addresses.size >= this.settings.autoBlocksThreshold;
  }

  private async detectNewBlocks(tip: ChainTip, run: Run): Promise<void> {
    const now = Date.now();
    let toPoll: TrackedAddress[];
    let listedFrom: ChainTip | null = null;
    if (this.useBlocks() && this.lastDetectedTip && this.blocksVerified) {
      const listed = await this.matchBlockListing(this.lastDetectedTip, tip, now, run);
      toPoll = listed.toPoll;
      if (listed.ok) listedFrom = this.lastDetectedTip;
    } else {
      const blocks = this.useBlocks();
      toPoll = this.addresses
        .all()
        .filter((tracked) => blocks || !tracked.observed || tracked.nextPollAt <= now);
    }
    await this.listDeleted(tip, listedFrom, run);
    const allPolled = await this.poll(toPoll, tip, run);
    if (this.useBlocks()) this.blocksVerified = allPolled;
    // Accounts found deleted in this poll: their last transaction was looked up
    // as of this tip, so listing for them starts here.
    if (!this.deletedListedTip && this.anyDeleted()) this.deletedListedTip = tip;
  }

  private anyDeleted(): boolean {
    return this.addresses.all().some((tracked) => tracked.deletedLastTx);
  }

  /**
   * Brings deleted accounts up to `tip` from block listings: by the listing this
   * tick already made (`listedFrom`), or by listing the blocks since
   * `deletedListedTip` for them alone. A failed listing is retried over the
   * longer range at the next tick.
   */
  private async listDeleted(tip: ChainTip, listedFrom: ChainTip | null, run: Run): Promise<void> {
    if (!this.anyDeleted()) {
      this.deletedListedTip = null;
      return;
    }
    const from = this.deletedListedTip;
    if (!from || from.seqno >= tip.seqno || !this.source.getTouchedAccounts) return;
    if (listedFrom && listedFrom.seqno <= from.seqno) {
      this.deletedListedTip = tip;
      return;
    }
    const deleted = this.addresses.all().filter((tracked) => tracked.deletedLastTx);
    const touched = await this.listTouched(
      from,
      tip,
      deleted.map((tracked) => tracked.state.address),
      run,
    );
    if (touched === undefined) return;
    if (touched === null) {
      // Too far behind (or a split/merge): what happened in between is unknown.
      this.logger.warn(
        `cannot list blocks ${from.seqno}..${tip.seqno} for deleted accounts; ` +
          "transactions of deleted accounts in that range may be missing",
      );
    } else {
      for (const tracked of deleted) this.applyListed(tracked, touched);
    }
    this.deletedListedTip = tip;
  }

  /**
   * `getTouchedAccounts` for `addresses`' workchains: undefined when the call
   * failed, null when the source cannot tell.
   */
  private async listTouched(
    prev: ChainTip,
    tip: ChainTip,
    addresses: string[],
    run: Run,
  ): Promise<Map<string, TxId> | null | undefined> {
    const { signal } = run;
    try {
      return await abortable(
        this.source.getTouchedAccounts!(prev, tip, new Set(addresses.map(workchainOf)), {
          signal,
        }),
        signal,
      );
    } catch (error) {
      signal.throwIfAborted();
      this.metrics.error(classifyError(error), "getTouchedAccounts");
      this.logger.warn("block listing failed:", errorMessage(error));
      return undefined;
    }
  }

  /** Applies a block listing's newest transaction of `tracked`, if newer. */
  private applyListed(tracked: TrackedAddress, touched: Map<string, TxId>): void {
    // Raw addresses may be stored in either hex case; block listings are lowercase.
    const hit = touched.get(tracked.state.address.toLowerCase());
    if (!hit) return;
    const deleted = tracked.deletedLastTx;
    if (deleted && hit.lt > deleted.lt) tracked.deletedLastTx = hit;
    const observed = tracked.observed;
    if (observed && (!observed.lastTx || hit.lt > observed.lastTx.lt)) observed.lastTx = hit;
  }

  /**
   * Applies the transactions listed in blocks after `prev` up to `tip`. Returns the
   * addresses that still need a direct read: new ones, ones due for
   * reconciliation, or every address when listing failed.
   */
  private async matchBlockListing(
    prev: ChainTip,
    tip: ChainTip,
    now: number,
    run: Run,
  ): Promise<{ toPoll: TrackedAddress[]; ok: boolean }> {
    const touched = await this.listTouched(prev, tip, this.addresses.addresses(), run);
    if (!touched) {
      this.metrics.inc("ton_watch_detect_fallbacks_total");
      return { toPoll: this.addresses.all(), ok: false };
    }

    const toPoll: TrackedAddress[] = [];
    for (const tracked of this.addresses.all()) {
      const observed = tracked.observed;
      if (!observed) {
        toPoll.push(tracked);
        continue;
      }
      this.applyListed(tracked, touched);
      observed.syncLt = tip.syncLt;
      observed.utime = tip.utime;
    }
    for (const tracked of this.dueForReconciliation(now)) {
      tracked.reconcilingFrom = tracked.observed!.lastTx;
      toPoll.push(tracked);
    }
    return { toPoll, ok: true };
  }

  /**
   * Addresses to re-verify directly this tick: every address at least once per
   * `reconcileMs`, spread over ticks, so a transaction block listing missed (for
   * whatever reason) is found within that bound instead of never.
   */
  private dueForReconciliation(now: number): TrackedAddress[] {
    const { reconcileMs, tickMs } = this.settings;
    const due = this.addresses
      .all()
      .filter((tracked) => tracked.observed && now - tracked.verifiedAt >= reconcileMs)
      .sort((a, b) => a.verifiedAt - b.verifiedAt);
    const perTick = Math.ceil((this.addresses.size * tickMs) / reconcileMs) + 1;
    return due.slice(0, perTick);
  }

  /**
   * Reads the last transaction of each address. Resolves to whether all reads
   * succeeded; reads not started because a stop was requested count as failed.
   */
  private async poll(targets: TrackedAddress[], tip: ChainTip, run: Run): Promise<boolean> {
    const now = Date.now();
    const { signal } = run;
    const results = await mapConcurrent(targets, this.settings.concurrency, async (tracked) => {
      if (run.stopRequested) return false;
      try {
        let lastTx = await abortable(
          this.source.getLastTx(tracked.state.address, tip, { signal }),
          signal,
        );
        if (lastTx) {
          tracked.deletedLastTx = undefined;
          tracked.deletedRetry = undefined;
        } else lastTx = await this.lastTxOfDeleted(tracked, tip, signal);
        this.finishReconciliation(tracked, lastTx);
        tracked.verifiedAt = now;
        const changed = !tracked.observed || !txIdEquals(tracked.observed.lastTx, lastTx);
        tracked.observed = { lastTx, syncLt: tip.syncLt, utime: tip.utime };
        tracked.idleStreak = changed ? 0 : tracked.idleStreak + 1;
        tracked.nextPollAt = now + this.idlePollDelay(tracked.idleStreak);
        return true;
      } catch (error) {
        if (!signal.aborted) this.metrics.error(classifyError(error), "getLastTx");
        return false;
      }
    });
    return results.every(Boolean);
  }

  /**
   * An account that is not in the state may have deleted itself (a transfer of the
   * whole balance with mode 128+32): that last transaction is then missing from
   * the state, and `getLastTx` reports none. When transactions of the address
   * are known, finds the last one, once per deletion; later transactions of the
   * still-deleted account come from block listings (`listDeleted`). Best effort:
   * a failed search is retried with backoff, `known` standing in meanwhile.
   */
  private async lastTxOfDeleted(
    tracked: TrackedAddress,
    tip: ChainTip,
    signal: AbortSignal,
  ): Promise<TxId | null> {
    if (tracked.deletedLastTx !== undefined) return tracked.deletedLastTx;
    const { address, head } = tracked.state;
    const seen = tracked.observed?.lastTx ?? null;
    const known = seen && (!head || seen.lt > head.lt) ? seen : head;
    if (!known) return null;
    const retry = tracked.deletedRetry;
    if (retry && Date.now() < retry.at) return known;
    const label = `[${abbreviateAddress(address)}]`;
    try {
      let lastTx = known;
      if (!(await this.endsInDeletion(address, known, signal))) {
        const newestLt = tip.shards.reduce((max, top) => (top.endLt > max ? top.endLt : max), 0n);
        const found = await this.source.findTxNear?.(address, newestLt, { signal });
        if (found && found.lt > known.lt) {
          lastTx = found;
          this.logger.info(
            `${label} account deleted; found its last transaction at lt ${found.lt}`,
          );
        } else {
          this.logger.warn(
            `${label} account no longer exists and its last transaction was not found near the tip; ` +
              `transactions after lt ${known.lt} may be missing`,
          );
        }
      }
      tracked.deletedLastTx = lastTx;
      tracked.deletedRetry = undefined;
      return lastTx;
    } catch (error) {
      signal.throwIfAborted();
      this.metrics.error(classifyError(error), "findDeletedLastTx");
      const failures = (tracked.deletedRetry?.failures ?? 0) + 1;
      const delayMs = Math.min(MAX_DELETED_RETRY_MS, this.settings.tickMs * 2 ** failures);
      tracked.deletedRetry = { failures, at: Date.now() + delayMs };
      this.logger.warn(
        `${label} looking for a deleted account's last transaction failed (retry in ${delayMs} ms):`,
        errorMessage(error),
      );
      return known;
    }
  }

  /** Whether `tx` left the account deleted. Read from the store when stored. */
  private async endsInDeletion(address: string, tx: TxId, signal: AbortSignal): Promise<boolean> {
    let [record] = await this.store.read(address, tx.lt - 1n, tx.lt, 1);
    if (!record?.hash.equals(tx.hash)) {
      [record] = await abortable(this.source.getTransactions(address, tx, 1, { signal }), signal);
    }
    return record !== undefined && endsInDeletion(record);
  }

  /** Poll mode: 0 while active, then 1, 3, 7… ticks while idle, capped at `maxIdlePollMs`. */
  private idlePollDelay(idleStreak: number): number {
    return Math.min(this.settings.maxIdlePollMs, this.settings.tickMs * (2 ** idleStreak - 1));
  }

  private finishReconciliation(tracked: TrackedAddress, lastTx: TxId | null): void {
    if (tracked.reconcilingFrom === undefined) return;
    const listed = tracked.reconcilingFrom;
    if (!txIdEquals(listed, lastTx) && (lastTx?.lt ?? 0n) > (listed?.lt ?? 0n)) {
      this.metrics.inc("ton_watch_reconcile_misses_total");
      this.logger.warn(
        `[${abbreviateAddress(tracked.state.address)}] block listing missed a transaction; reconciled`,
      );
    }
    tracked.reconcilingFrom = undefined;
  }
}
