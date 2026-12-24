import { describe, expect, beforeEach, it, jest, afterEach } from '@jest/globals';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import bcrypt from 'bcrypt';
import crypto from 'crypto';
import {
  generateApiKey,
  validateApiKey,
  revokeApiKey,
  listApiKeys,
  computeApiKeyDigest,
} from '../src/modules/auth/apiKey.service.js';
import { ApiKeyModel } from '../src/modules/auth/apiKey.model.js';
import {
  up as applyApiKeyDigestIndexes,
  down as rollbackApiKeyDigestIndexes,
} from '../migrations/20261224000000-add-apikey-digest-indexes.js';

describe('API Key Service', () => {
  let mongoServer: MongoMemoryServer;

  beforeEach(async () => {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
    mongoServer = await MongoMemoryServer.create();
    const uri = mongoServer.getUri();
    await mongoose.connect(uri);
    await ApiKeyModel.deleteMany({});
  });

  afterEach(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  describe('generateApiKey', () => {
    it('generates a secure API key and stores hashed version', async () => {
      const result = await generateApiKey({
        name: 'Test API Key',
        organizationId: '507f1f77bcf86cd799439011',
      });

      expect(result.apiKey).toBeDefined();
      expect(result.apiKey).toHaveLength(64); // 32 bytes = 64 hex chars
      expect(result.id).toBeDefined();
      expect(result.name).toBe('Test API Key');
      expect(result.organizationId).toBe('507f1f77bcf86cd799439011');
      expect(result.createdAt).toBeInstanceOf(Date);

      // Verify the raw key is not stored in database
      const storedKey = await ApiKeyModel.findById(result.id);
      expect(storedKey).toBeDefined();
      expect(storedKey!.keyHash).not.toBe(result.apiKey);
      expect(storedKey!.keyHash).toHaveLength(60); // bcrypt hash length
    });

    it('generates API key with shipmentId', async () => {
      const result = await generateApiKey({
        name: 'Shipment API Key',
        organizationId: '507f1f77bcf86cd799439011',
        shipmentId: '507f1f77bcf86cd799439012',
      });

      expect(result.shipmentId).toBe('507f1f77bcf86cd799439012');

      const storedKey = await ApiKeyModel.findById(result.id);
      expect(storedKey!.shipmentId?.toString()).toBe('507f1f77bcf86cd799439012');
    });

    it('generates unique API keys', async () => {
      const result1 = await generateApiKey({
        name: 'Key 1',
        organizationId: '507f1f77bcf86cd799439011',
      });

      const result2 = await generateApiKey({
        name: 'Key 2',
        organizationId: '507f1f77bcf86cd799439011',
      });

      expect(result1.apiKey).not.toBe(result2.apiKey);
      expect(result1.id).not.toBe(result2.id);
    });
  });

  describe('validateApiKey', () => {
    it('validates correct API key', async () => {
      const { apiKey } = await generateApiKey({
        name: 'Valid Key',
        organizationId: '507f1f77bcf86cd799439011',
      });

      const result = await validateApiKey(apiKey);

      expect(result.isValid).toBe(true);
      expect(result.apiKeyDoc).toBeDefined();
      expect(result.apiKeyDoc!.name).toBe('Valid Key');
    });

    it('rejects invalid API key', async () => {
      await generateApiKey({
        name: 'Valid Key',
        organizationId: '507f1f77bcf86cd799439011',
      });

      const result = await validateApiKey('invalid-key-12345');

      expect(result.isValid).toBe(false);
      expect(result.apiKeyDoc).toBeUndefined();
    });

    it('rejects empty API key', async () => {
      const result = await validateApiKey('');

      expect(result.isValid).toBe(false);
      expect(result.apiKeyDoc).toBeUndefined();
    });

    it('updates lastUsedAt timestamp on successful validation', async () => {
      const { apiKey, id } = await generateApiKey({
        name: 'Test Key',
        organizationId: '507f1f77bcf86cd799439011',
      });

      const beforeValidation = await ApiKeyModel.findById(id);
      expect(beforeValidation!.lastUsedAt).toBeUndefined();

      await validateApiKey(apiKey);

      const afterValidation = await ApiKeyModel.findById(id);
      expect(afterValidation!.lastUsedAt).toBeInstanceOf(Date);
    });

    it('rejects inactive API key', async () => {
      const { apiKey, id } = await generateApiKey({
        name: 'Inactive Key',
        organizationId: '507f1f77bcf86cd799439011',
      });

      await ApiKeyModel.updateOne({ _id: id }, { isActive: false });

      const result = await validateApiKey(apiKey);

      expect(result.isValid).toBe(false);
    });
  });

  describe('revokeApiKey', () => {
    it('revokes an active API key', async () => {
      const { id, apiKey } = await generateApiKey({
        name: 'To Revoke',
        organizationId: '507f1f77bcf86cd799439011',
      });

      await revokeApiKey(id);

      const revokedKey = await ApiKeyModel.findById(id);
      expect(revokedKey!.isActive).toBe(false);

      // Verify it can no longer be used
      const result = await validateApiKey(apiKey);
      expect(result.isValid).toBe(false);
    });

    it('throws error when API key not found', async () => {
      await expect(revokeApiKey('507f1f77bcf86cd799439099')).rejects.toThrow('API key not found');
    });
  });

  describe('listApiKeys', () => {
    it('lists active API keys for organization', async () => {
      const orgId = '507f1f77bcf86cd799439011';

      await generateApiKey({ name: 'Key 1', organizationId: orgId });
      await generateApiKey({ name: 'Key 2', organizationId: orgId });
      await generateApiKey({ name: 'Other Org Key', organizationId: '507f1f77bcf86cd799439012' });

      const keys = await listApiKeys(orgId);

      expect(keys).toHaveLength(2);
      expect(keys[0].name).toBe('Key 2'); // Most recent first
      expect(keys[1].name).toBe('Key 1');
    });

    it('does not include revoked keys', async () => {
      const orgId = '507f1f77bcf86cd799439011';

      const { id } = await generateApiKey({ name: 'Active Key', organizationId: orgId });
      const { id: revokedId } = await generateApiKey({
        name: 'Revoked Key',
        organizationId: orgId,
      });

      await revokeApiKey(revokedId);

      const keys = await listApiKeys(orgId);

      expect(keys).toHaveLength(1);
      expect(keys[0].name).toBe('Active Key');
    });

    it('does not expose keyHash or keyDigest', async () => {
      const orgId = '507f1f77bcf86cd799439011';
      await generateApiKey({ name: 'Key 1', organizationId: orgId });

      const keys = await listApiKeys(orgId);

      expect(keys[0]).not.toHaveProperty('keyHash');
      expect(keys[0]).not.toHaveProperty('keyDigest');
    });
  });

  describe('O(1) indexed digest lookup & backwards compatibility (#1153)', () => {
    it('resolves a valid key in exactly 1 bcrypt verification among many active keys', async () => {
      const orgId = '507f1f77bcf86cd799439011';
      const generated: string[] = [];
      for (let i = 0; i < 15; i++) {
        const raw = crypto.randomBytes(32).toString('hex');
        generated.push(raw);
        await ApiKeyModel.create({
          name: `Bulk Key ${i}`,
          keyHash: await bcrypt.hash(raw, 4),
          keyDigest: computeApiKeyDigest(raw),
          keyPrefix: raw.slice(0, 12),
          organizationId: orgId,
          isActive: true,
        });
      }

      const compareSpy = jest.spyOn(bcrypt, 'compare');
      const targetKey = generated[14];
      const result = await validateApiKey(targetKey);

      expect(result.isValid).toBe(true);
      expect(result.apiKeyDoc?.name).toBe('Bulk Key 14');
      expect(compareSpy).toHaveBeenCalledTimes(1);
      compareSpy.mockRestore();
    });

    it('performs 0 bcrypt comparisons when an invalid key is presented against indexed keys', async () => {
      const orgId = '507f1f77bcf86cd799439011';
      for (let i = 0; i < 10; i++) {
        const raw = crypto.randomBytes(32).toString('hex');
        await ApiKeyModel.create({
          name: `Indexed Key ${i}`,
          keyHash: await bcrypt.hash(raw, 4),
          keyDigest: computeApiKeyDigest(raw),
          keyPrefix: raw.slice(0, 12),
          organizationId: orgId,
          isActive: true,
        });
      }

      const compareSpy = jest.spyOn(bcrypt, 'compare');
      const findSpy = jest.spyOn(ApiKeyModel, 'find');
      const result = await validateApiKey('nonexistent-webhook-api-key');

      expect(result.isValid).toBe(false);
      expect(compareSpy).toHaveBeenCalledTimes(0);
      expect(findSpy).toHaveBeenCalledTimes(1);
      compareSpy.mockRestore();
      findSpy.mockRestore();
    });

    it('validates and lazily backfills legacy pre-digest keys for subsequent O(1) lookups', async () => {
      const legacyRaw = crypto.randomBytes(32).toString('hex');
      const legacyDoc = await ApiKeyModel.create({
        name: 'Legacy IoT Key',
        keyHash: await bcrypt.hash(legacyRaw, 4),
        organizationId: '507f1f77bcf86cd799439011',
        isActive: true,
      });

      const first = await validateApiKey(legacyRaw);
      expect(first.isValid).toBe(true);

      const refreshed = await ApiKeyModel.findById(legacyDoc._id).lean();
      expect(refreshed?.keyDigest).toBe(computeApiKeyDigest(legacyRaw));
      expect(refreshed?.keyPrefix).toBe(legacyRaw.slice(0, 12));

      const findSpy = jest.spyOn(ApiKeyModel, 'find');
      const second = await validateApiKey(legacyRaw);
      expect(second.isValid).toBe(true);
      expect(findSpy).not.toHaveBeenCalled();
      findSpy.mockRestore();
    });

    it('applies and rolls back apikey digest indexes cleanly via migration', async () => {
      const db = mongoose.connection.db!;
      await applyApiKeyDigestIndexes(db);
      const indexes = await db.collection('apikeys').indexes();
      const names = indexes.map(idx => idx.name);
      expect(names).toEqual(
        expect.arrayContaining([
          'isActive_1',
          'keyPrefix_1_isActive_1',
          'keyDigest_1_isActive_1',
          'keyDigest_1_unique',
        ])
      );
      await rollbackApiKeyDigestIndexes(db);
    });
  });
});
