/**
 * Migration: add-apikey-digest-indexes (P17-01 / #1153)
 *
 * Adds lookup indexes on `apikeys` to replace O(N) active-key bcrypt scans
 * with O(1) indexed `keyDigest` / `keyPrefix` resolution while keeping legacy
 * pre-digest documents compatible via a partial unique index.
 */

export async function up(db) {
  const apikeys = db.collection('apikeys');
  await apikeys.createIndex({ isActive: 1 }, { name: 'isActive_1' });
  await apikeys.createIndex({ keyPrefix: 1, isActive: 1 }, { name: 'keyPrefix_1_isActive_1' });
  await apikeys.createIndex({ keyDigest: 1, isActive: 1 }, { name: 'keyDigest_1_isActive_1' });
  await apikeys.createIndex(
    { keyDigest: 1 },
    {
      unique: true,
      partialFilterExpression: { keyDigest: { $type: 'string' } },
      name: 'keyDigest_1_unique',
    }
  );
}

export async function down(db) {
  const apikeys = db.collection('apikeys');
  await apikeys.dropIndex('keyDigest_1_unique');
  await apikeys.dropIndex('keyDigest_1_isActive_1');
  await apikeys.dropIndex('keyPrefix_1_isActive_1');
  await apikeys.dropIndex('isActive_1');
}
