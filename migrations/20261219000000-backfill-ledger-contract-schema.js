/**
 * Backfill legacy ledger metadata.
 *
 * Missing schemaVersion is unambiguously a v1 row. contractId is populated
 * only when this deployment has one configured ESCROW_CONTRACT_ID; otherwise
 * it remains null rather than attributing historical events to a guessed
 * deployment. Per-field markers make rollback remove only values this
 * migration added.
 */
export async function up(db) {
  const ledgerblocks = db.collection('ledgerblocks');
  const contractId = process.env.ESCROW_CONTRACT_ID;

  await ledgerblocks.updateMany(
    { $or: [{ schemaVersion: { $exists: false } }, { schemaVersion: null }] },
    {
      $set: {
        schemaVersion: 1,
        'metadata._backfillLedgerSchemaVersion': true,
      },
    }
  );

  if (contractId) {
    await ledgerblocks.updateMany(
      { $or: [{ contractId: { $exists: false } }, { contractId: null }, { contractId: '' }] },
      {
        $set: {
          contractId,
          'metadata._backfillLedgerContractId': true,
        },
      }
    );
  }
}

export async function down(db) {
  const ledgerblocks = db.collection('ledgerblocks');
  await ledgerblocks.updateMany(
    { 'metadata._backfillLedgerSchemaVersion': true },
    {
      $unset: {
        schemaVersion: '',
        'metadata._backfillLedgerSchemaVersion': '',
      },
    }
  );
  await ledgerblocks.updateMany(
    { 'metadata._backfillLedgerContractId': true },
    {
      $unset: {
        contractId: '',
        'metadata._backfillLedgerContractId': '',
      },
    }
  );
}
