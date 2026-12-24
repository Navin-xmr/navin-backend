import crypto from 'crypto';
import bcrypt from 'bcrypt';
import { ApiKeyModel } from './apiKey.model.js';
import type { IApiKey } from '../../shared/types/apiKey.js';
import { AppError } from '../../shared/http/errors.js';
import { auditLog } from '../../shared/utils/auditLog.js';

interface CreateApiKeyParams {
  name: string;
  organizationId: string;
  shipmentId?: string;
  createdBy?: string;
}

interface CreateApiKeyResult {
  apiKey: string;
  id: string;
  name: string;
  organizationId: string;
  shipmentId?: string;
  createdAt: Date;
}

const KEY_PREFIX_LENGTH = 12;

export function computeApiKeyDigest(rawApiKey: string): string {
  const pepper = process.env.API_KEY_PEPPER;
  if (pepper) {
    return crypto.createHmac('sha256', pepper).update(rawApiKey).digest('hex');
  }
  return crypto.createHash('sha256').update(rawApiKey).digest('hex');
}

export function extractApiKeyPrefix(rawApiKey: string): string {
  return rawApiKey.slice(0, KEY_PREFIX_LENGTH);
}

/**
 * Generates and persists a new API key for an organization or shipment.
 * @param {CreateApiKeyParams} params - API key creation parameters.
 * @returns {Promise<CreateApiKeyResult>} The generated raw API key and stored record metadata.
 */
export async function generateApiKey(params: CreateApiKeyParams): Promise<CreateApiKeyResult> {
  // Generate a secure random API key (32 bytes = 64 hex characters)
  const rawApiKey = crypto.randomBytes(32).toString('hex');

  // Hash and compute O(1) lookup digest + prefix before storing
  const salt = await bcrypt.genSalt(10);
  const keyHash = await bcrypt.hash(rawApiKey, salt);
  const keyDigest = computeApiKeyDigest(rawApiKey);
  const keyPrefix = extractApiKeyPrefix(rawApiKey);

  const apiKeyDoc = await ApiKeyModel.create({
    name: params.name,
    keyHash,
    keyDigest,
    keyPrefix,
    organizationId: params.organizationId,
    shipmentId: params.shipmentId,
    isActive: true,
  });

  if (params.createdBy) {
    auditLog({
      userId: params.createdBy,
      action: 'API_KEY_GENERATED',
      resourceId: apiKeyDoc._id.toString(),
      timestamp: apiKeyDoc.createdAt,
      metadata: { organizationId: params.organizationId, name: params.name },
    });
  }

  // Return the raw API key only once - it will never be shown again
  return {
    apiKey: rawApiKey,
    id: apiKeyDoc._id.toString(),
    name: apiKeyDoc.name,
    organizationId: apiKeyDoc.organizationId.toString(),
    shipmentId: apiKeyDoc.shipmentId?.toString(),
    createdAt: apiKeyDoc.createdAt,
  };
}

/**
 * Validates a raw API key against active stored keys.
 * @param {string} rawApiKey - The inbound raw API key value.
 * @returns {Promise<{isValid: boolean; apiKeyDoc?: IApiKey}>} Validation result and matched document if valid.
 */
export async function validateApiKey(rawApiKey: string): Promise<{
  isValid: boolean;
  apiKeyDoc?: IApiKey;
}> {
  if (!rawApiKey) {
    return { isValid: false };
  }

  const keyDigest = computeApiKeyDigest(rawApiKey);
  const candidate = await ApiKeyModel.findOne({ keyDigest, isActive: true }).lean<IApiKey>();

  if (candidate) {
    const storedBuf = Buffer.from(candidate.keyDigest ?? '', 'hex');
    const queryBuf = Buffer.from(keyDigest, 'hex');
    const digestMatches =
      storedBuf.length === queryBuf.length && crypto.timingSafeEqual(storedBuf, queryBuf);

    if (digestMatches && (await bcrypt.compare(rawApiKey, candidate.keyHash))) {
      await ApiKeyModel.updateOne({ _id: candidate._id }, { lastUsedAt: new Date() });
      return { isValid: true, apiKeyDoc: candidate };
    }
    return { isValid: false };
  }

  // Backwards-compatible fallback strictly for legacy keys without keyDigest
  const legacyKeys = await ApiKeyModel.find({
    isActive: true,
    $or: [{ keyDigest: { $exists: false } }, { keyDigest: null }],
  }).lean<IApiKey[]>();

  for (const legacyDoc of legacyKeys) {
    if (await bcrypt.compare(rawApiKey, legacyDoc.keyHash)) {
      const keyPrefix = extractApiKeyPrefix(rawApiKey);
      await ApiKeyModel.updateOne(
        { _id: legacyDoc._id },
        { lastUsedAt: new Date(), keyDigest, keyPrefix }
      );
      return { isValid: true, apiKeyDoc: { ...legacyDoc, keyDigest, keyPrefix } };
    }
  }

  return { isValid: false };
}

/**
 * Revokes an API key by marking it inactive.
 * @param {string} apiKeyId - ObjectId of the API key to revoke.
 * @throws {AppError} When the API key cannot be found.
 */
export async function revokeApiKey(apiKeyId: string): Promise<void> {
  const result = await ApiKeyModel.updateOne({ _id: apiKeyId }, { isActive: false });

  if (result.matchedCount === 0) {
    throw new AppError(404, 'API key not found', 'NOT_FOUND');
  }
}

/**
 * Lists active API keys for a given organization.
 * @param {string} organizationId - Organization ObjectId to list keys for.
 * @returns {Promise<unknown[]>} Active API keys filtered by organization.
 */
export async function listApiKeys(organizationId: string) {
  return ApiKeyModel.find({ organizationId, isActive: true })
    .select('-keyHash -keyDigest -__v')
    .sort({ createdAt: -1 })
    .lean();
}
