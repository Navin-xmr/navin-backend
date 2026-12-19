import { Telemetry } from './telemetry.model.js';
import { TelemetryAnchorStatus } from '../../shared/types/telemetry.js';

/** A record is VERIFIED once its anchoring ledger has at least this many ledgers on top of it (#818). */
export const MIN_CONFIRMATION_LEDGERS = 3;

/** Default bounded concurrency for per-hash RPC ledger lookups (#1156). */
export const DEFAULT_CONFIRMATION_CONCURRENCY = 8;

/** Read-only ledger queries needed for confirmation tracking. */
export interface LedgerLookup {
  getLatestLedger(): Promise<number>;
  getTransactionLedger(txHash: string): Promise<number | null>;
}

export interface TelemetryConfirmationSummary {
  /** Anchored records examined in this run. */
  checked: number;
  /** Records flipped to VERIFIED in this run. */
  verified: number;
  /** Records still awaiting depth (or whose transaction is not yet found). */
  pending: number;
  /** Records whose ledger lookup or update failed; they are retried next run. */
  errors: number;
}

/**
 * Number of ledgers including the transaction's own ledger.
 * A transaction in the latest ledger has depth 1. Returns 0 when the
 * transaction is ahead of the reported latest ledger.
 */
export function ledgerDepth(latestLedger: number, txLedger: number): number {
  return latestLedger >= txLedger ? latestLedger - txLedger + 1 : 0;
}

/**
 * Confirmation tracking for anchored telemetry (#818 / #1156).
 *
 * Finds a bounded batch of ANCHORED telemetry with a stellarTxHash, deduplicates
 * repeated txHash lookups within the batch, resolves ledger depth with bounded
 * concurrency, and bulk-writes VERIFIED updates idempotently.
 *
 * Per-hash lookup failures are isolated and counted so one bad hash cannot block
 * the rest of the batch. A failure to read the latest ledger throws.
 */
export async function confirmAnchoredTelemetry(
  lookup: LedgerLookup,
  options: { limit?: number; minDepth?: number; concurrency?: number } = {}
): Promise<TelemetryConfirmationSummary> {
  const limit = Math.max(1, options.limit ?? 200);
  const minDepth = options.minDepth ?? MIN_CONFIRMATION_LEDGERS;
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONFIRMATION_CONCURRENCY);
  const summary: TelemetryConfirmationSummary = { checked: 0, verified: 0, pending: 0, errors: 0 };

  const candidates = (await Telemetry.find({
    anchorStatus: TelemetryAnchorStatus.ANCHORED,
    stellarTxHash: { $nin: [null, ''] },
    deletedAt: null,
  })
    .sort({ updatedAt: 1 })
    .limit(limit)
    .select('_id stellarTxHash')
    .lean()) as unknown as Array<{ _id: unknown; stellarTxHash: string }>;

  if (candidates.length === 0) return summary;

  const latest = await lookup.getLatestLedger();

  // Deduplicate RPC lookups across records sharing the same transaction hash.
  const uniqueHashes = [...new Set(candidates.map(doc => doc.stellarTxHash))];
  const hashResults = new Map<string, { ok: true; ledger: number | null } | { ok: false }>();

  for (let i = 0; i < uniqueHashes.length; i += concurrency) {
    const chunk = uniqueHashes.slice(i, i + concurrency);
    const settled = await Promise.allSettled(
      chunk.map(async txHash => ({
        txHash,
        ledger: await lookup.getTransactionLedger(txHash),
      }))
    );

    for (let j = 0; j < settled.length; j += 1) {
      const outcome = settled[j];
      const txHash = chunk[j];
      if (outcome.status === 'fulfilled') {
        hashResults.set(txHash, { ok: true, ledger: outcome.value.ledger });
      } else {
        hashResults.set(txHash, { ok: false });
      }
    }
  }

  const nowIso = new Date().toISOString();
  const bulkOps: Array<{
    updateOne: {
      filter: { _id: unknown; anchorStatus: TelemetryAnchorStatus };
      update: {
        $set: {
          anchorStatus: TelemetryAnchorStatus;
          verified: boolean;
          confirmationMetadata: {
            ledger: number;
            confirmations: number;
            verified: boolean;
            indexedAt: string;
          };
        };
      };
    };
  }> = [];

  for (const doc of candidates) {
    summary.checked += 1;
    const outcome = hashResults.get(doc.stellarTxHash);
    if (!outcome || !outcome.ok) {
      summary.errors += 1;
      continue;
    }

    if (outcome.ledger === null) {
      summary.pending += 1;
      continue;
    }

    const depth = ledgerDepth(latest, outcome.ledger);
    if (depth < minDepth) {
      summary.pending += 1;
      continue;
    }

    bulkOps.push({
      updateOne: {
        filter: { _id: doc._id, anchorStatus: TelemetryAnchorStatus.ANCHORED },
        update: {
          $set: {
            anchorStatus: TelemetryAnchorStatus.VERIFIED,
            verified: true,
            confirmationMetadata: {
              ledger: outcome.ledger,
              confirmations: depth,
              verified: true,
              indexedAt: nowIso,
            },
          },
        },
      },
    });
  }

  if (bulkOps.length > 0) {
    try {
      const bulkResult = await Telemetry.bulkWrite(bulkOps, { ordered: false });
      summary.verified += bulkResult.modifiedCount ?? 0;
    } catch {
      summary.errors += bulkOps.length;
    }
  }

  return summary;
}
