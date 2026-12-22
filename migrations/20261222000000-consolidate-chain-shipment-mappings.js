/**
 * Migration: consolidate-chain-shipment-mappings (#1199 / P18-04)
 *
 * Makes `chainshipmentmappings` the only on-chain shipment id collection by
 * merging `shipmentchainids` into it. The ids in `shipmentchainids` are the ones
 * the backend has been submitting to the contract, so they win every conflict and
 * are never renumbered. Indexed rows that conflict are unlinked, not deleted.
 *
 * `shipmentchainids` is left in place for rollback, and the allocator's counter
 * (`shipmentchainidsequences`) is untouched because it is still in use.
 *
 * Stop the API and workers first: ids allocated while this runs may be missed.
 */

const U64_PATTERN = /^(0|[1-9][0-9]*)$/;
const OLD_ID_INDEX = 'chainShipmentId_1';
const ID_INDEX = 'network_1_chainShipmentId_1';
const SHIPMENT_INDEX = 'network_1_shipmentId_1';

async function dropIndexIfExists(collection, name) {
  try {
    await collection.dropIndex(name);
  } catch (error) {
    // 26 NamespaceNotFound, 27 IndexNotFound
    if (error.code !== 26 && error.code !== 27) throw error;
  }
}

/** Quarantine an indexed row, remembering its shipment for rollback. */
function unlink(row) {
  return {
    $set: { shipmentId: null, status: 'QUARANTINED', _unlinkedShipmentId: row.shipmentId },
  };
}

export async function up(db) {
  const mappings = db.collection('chainshipmentmappings');
  const legacy = db.collection('shipmentchainids');
  const network = process.env.STELLAR_NETWORK || 'testnet';

  await dropIndexIfExists(mappings, OLD_ID_INDEX);
  await mappings.updateMany({ network: { $exists: false } }, { $set: { network } });

  // Symbol ids (e.g. a hex ObjectId) cannot be used as the contract's u64 id.
  const symbolRows = mappings.find({
    chainShipmentId: { $not: U64_PATTERN },
    shipmentId: { $type: 'objectId' },
  });
  for await (const row of symbolRows) {
    await mappings.updateOne({ _id: row._id }, unlink(row));
  }

  for await (const row of legacy.find({})) {
    const conflicting = mappings.find({
      network: row.network,
      shipmentId: row.shipmentId,
      chainShipmentId: { $ne: row.chainShipmentId },
    });
    for await (const other of conflicting) {
      await mappings.updateOne({ _id: other._id }, unlink(other));
    }

    const sameId = await mappings.findOne({
      network: row.network,
      chainShipmentId: row.chainShipmentId,
    });

    // Anchor metadata must be exactly the allocated row's, never another transaction's.
    const set = { shipmentId: row.shipmentId, status: 'MAPPED', createdAt: row.createdAt };
    if (sameId?.shipmentId && !sameId.shipmentId.equals(row.shipmentId)) {
      set._unlinkedShipmentId = sameId.shipmentId;
    }
    const unset = {};
    for (const field of ['contractId', 'txHash', 'ledger']) {
      if (row[field] === undefined || row[field] === null) unset[field] = '';
      else set[field] = row[field];
    }
    await mappings.updateOne(
      { network: row.network, chainShipmentId: row.chainShipmentId },
      {
        $set: set,
        ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
        $setOnInsert: { deletedAt: row.deletedAt ?? null, updatedAt: row.updatedAt },
      },
      { upsert: true }
    );
  }

  // Indexed rows could give one shipment several ids; keep the earliest.
  // Shipments with an allocated id were already reduced to one row above.
  const duplicates = mappings.aggregate([
    { $match: { shipmentId: { $type: 'objectId' } } },
    { $sort: { createdAt: 1, _id: 1 } },
    {
      $group: {
        _id: { network: '$network', shipmentId: '$shipmentId' },
        rows: { $push: { _id: '$_id', shipmentId: '$shipmentId' } },
      },
    },
    { $match: { 'rows.1': { $exists: true } } },
  ]);
  for await (const group of duplicates) {
    for (const row of group.rows.slice(1)) {
      await mappings.updateOne({ _id: row._id }, unlink(row));
    }
  }

  await mappings.createIndex({ network: 1, chainShipmentId: 1 }, { unique: true, name: ID_INDEX });
  await mappings.createIndex(
    { network: 1, shipmentId: 1 },
    {
      unique: true,
      partialFilterExpression: { shipmentId: { $type: 'objectId' } },
      name: SHIPMENT_INDEX,
    }
  );
}

export async function down(db) {
  const mappings = db.collection('chainshipmentmappings');
  const legacy = db.collection('shipmentchainids');

  // Copy ids allocated since `up` back, so the old code never allocates a second one.
  for await (const row of mappings.find({ shipmentId: { $type: 'objectId' } })) {
    const fields = {
      chainShipmentId: row.chainShipmentId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      deletedAt: row.deletedAt ?? null,
    };
    for (const field of ['contractId', 'txHash', 'ledger']) {
      if (row[field] !== undefined && row[field] !== null) fields[field] = row[field];
    }
    await legacy.updateOne(
      { network: row.network, shipmentId: row.shipmentId },
      { $set: fields },
      { upsert: true }
    );
  }

  await dropIndexIfExists(mappings, ID_INDEX);
  await dropIndexIfExists(mappings, SHIPMENT_INDEX);

  // Allocated-only rows have no event evidence and are invalid under the old schema.
  await mappings.deleteMany({ dataHash: { $exists: false } });
  for await (const row of mappings.find({ _unlinkedShipmentId: { $exists: true } })) {
    await mappings.updateOne(
      { _id: row._id },
      {
        $set: { shipmentId: row._unlinkedShipmentId, status: 'MAPPED' },
        $unset: { _unlinkedShipmentId: '' },
      }
    );
  }
  await mappings.updateMany({}, { $unset: { network: '' } });
  await mappings.createIndex({ chainShipmentId: 1 }, { unique: true, name: OLD_ID_INDEX });
}
