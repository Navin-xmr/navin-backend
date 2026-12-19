import { Types } from 'mongoose';
import type { FilterQuery, PipelineStage } from 'mongoose';
import { Anomaly } from './anomaly.model.js';
import { AppError, ErrorCodes } from '../../shared/http/errors.js';
import { evaluateTelemetry } from '../../services/anomaly.service.js';
import { paginateCursor } from '../../shared/utils/pagination.js';
import { resolveTelemetryThresholdsForShipment } from '../telemetry/telemetryThreshold.service.js';
import { auditLog } from '../../shared/utils/auditLog.js';

interface TelemetryData {
  _id: string;
  shipmentId: string;
  temperature: number;
  humidity: number;
  batteryLevel: number;
  timestamp?: Date;
}

interface AnomalyResult {
  detected: boolean;
  anomalies: Array<{
    _id: string;
    shipmentId: string;
    type: string;
    severity: string;
    message: string;
    timestamp: string;
    resolved: boolean;
  }>;
}

/**
 * Detects anomalies from telemetry data and persists any findings.
 * @param {TelemetryData} data - Telemetry values used for anomaly evaluation.
 * @returns {Promise<AnomalyResult>} Detection result and created anomaly records.
 */
export async function detectAnomaly(data: TelemetryData): Promise<AnomalyResult> {
  const timestamp = data.timestamp ?? new Date();
  const thresholds = await resolveTelemetryThresholdsForShipment(data.shipmentId);

  const evaluated = evaluateTelemetry(
    {
      shipmentId: data.shipmentId,
      timestamp,
      temperature: data.temperature,
      humidity: data.humidity,
      batteryLevel: data.batteryLevel,
    },
    thresholds
  );

  if (evaluated.length === 0) return { detected: false, anomalies: [] };

  const created = await Anomaly.create(
    evaluated.map(a => ({
      shipmentId: a.shipmentId,
      type: a.type,
      severity: a.severity,
      message: a.message,
      timestamp: a.timestamp,
      resolved: a.resolved,
    }))
  );

  const docs = Array.isArray(created) ? created : [created];
  const anomalies = docs.map(doc => {
    const obj = doc.toObject();
    return {
      _id: obj._id.toString(),
      shipmentId: obj.shipmentId.toString(),
      type: obj.type,
      severity: obj.severity,
      message: obj.message,
      timestamp: new Date(obj.timestamp).toISOString(),
      resolved: obj.resolved,
    };
  });

  for (const anomaly of anomalies) {
    auditLog({
      userId: 'system',
      action: 'ANOMALY_DETECTED',
      resourceId: anomaly._id,
      timestamp: new Date(anomaly.timestamp),
      metadata: {
        shipmentId: anomaly.shipmentId,
        type: anomaly.type,
        severity: anomaly.severity,
        message: anomaly.message,
      },
    });
  }

  return { detected: true, anomalies };
}

/**
 * Retrieves anomalies with cursor-based pagination and optional filters.
 * @param {object} params - Query options for anomalies.
 * @param {string=} params.cursor - Optional cursor for pagination.
 * @param {number} params.limit - Maximum number of records to return.
 * @param {string=} params.shipmentId - Optional shipment filter.
 * @param {string=} params.severity - Optional severity filter.
 * @returns {Promise<{data: unknown[]; nextCursor: string | null; hasMore: boolean}>} Paginated anomalies.
 */
export async function getAnomaliesService(params: {
  cursor?: string;
  limit: number;
  shipmentId?: string;
  severity?: string;
  type?: string;
  resolved?: boolean;
}) {
  const { cursor, limit, shipmentId, severity, type, resolved } = params;
  const query: FilterQuery<unknown> = {};

  if (shipmentId) query.shipmentId = shipmentId;
  if (severity) query.severity = severity;
  if (type) query.type = type;
  if (resolved !== undefined) query.resolved = resolved;
  if (cursor) query._id = { $lt: cursor };

  const anomalies = await Anomaly.find(query)
    .select('-__v')
    .sort({ timestamp: -1, _id: -1 })
    .limit(limit + 1)
    .lean();

  return paginateCursor(anomalies, limit);
}

export async function resolveAnomalyService(id: string, resolvedBy: string, note?: string) {
  const update: Record<string, unknown> = {
    resolved: true,
    resolvedAt: new Date(),
    resolvedBy,
  };
  if (note !== undefined) {
    update.resolutionNote = note;
  }

  const anomaly = await Anomaly.findByIdAndUpdate(id, update, {
    new: true,
    runValidators: true,
  }).lean();

  if (!anomaly) {
    throw new AppError(404, 'Anomaly not found', ErrorCodes.NOT_FOUND);
  }

  return anomaly;
}

/**
 * Returns aggregated anomaly statistics for dashboard widgets.
 * Organization-scoped results include shipments where the organization is the enterprise or logistics party.
 * Results are cached in Redis for 5 minutes.
 */
export async function getAnomalyStatsService(organizationId?: string) {
  const { getRedisClient } = await import('../../infra/redis/connection.js');
  const STATS_CACHE_KEY = `anomaly:stats:${organizationId ?? 'global'}`;
  const STATS_CACHE_TTL = 300;

  let client: import('ioredis').Redis | null = null;
  try {
    client = getRedisClient() as import('ioredis').Redis;
    const cached = await client.get(STATS_CACHE_KEY);
    if (cached) {
      return JSON.parse(cached);
    }
  } catch {
    // cache read failure is non-fatal; proceed without cache
  }

  const pipeline: PipelineStage[] = [{ $match: { deletedAt: null } }];
  if (organizationId) {
    const organizationObjectId = new Types.ObjectId(organizationId);
    pipeline.push(
      {
        $lookup: {
          from: 'shipments',
          let: { shipmentId: '$shipmentId' },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ['$_id', '$$shipmentId'] },
                    { $eq: ['$deletedAt', null] },
                    {
                      $or: [
                        { $eq: ['$enterpriseId', organizationObjectId] },
                        { $eq: ['$logisticsId', organizationObjectId] },
                      ],
                    },
                  ],
                },
              },
            },
            { $project: { _id: 1 } },
          ],
          as: '_ownedShipment',
        },
      },
      { $match: { _ownedShipment: { $ne: [] } } },
      { $project: { _ownedShipment: 0 } }
    );
  }

  pipeline.push({
    $facet: {
      totalActive: [{ $match: { resolved: false } }, { $count: 'count' }],
      totalAll: [{ $count: 'count' }],
      resolved: [{ $match: { resolved: true } }, { $count: 'count' }],
      bySeverity: [
        { $match: { resolved: false } },
        { $group: { _id: '$severity', count: { $sum: 1 } } },
      ],
      byType: [{ $match: { resolved: false } }, { $group: { _id: '$type', count: { $sum: 1 } } }],
    },
  });

  const [result] = await Anomaly.aggregate(pipeline);

  const totalActive: number = result.totalActive[0]?.count ?? 0;
  const totalAll: number = result.totalAll[0]?.count ?? 0;
  const resolvedCount: number = result.resolved[0]?.count ?? 0;

  const bySeverity: Record<string, number> = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 };
  for (const entry of result.bySeverity) {
    bySeverity[entry._id] = entry.count;
  }

  const byType: Record<string, number> = {};
  for (const entry of result.byType) {
    byType[entry._id] = entry.count;
  }

  const resolutionRate = totalAll > 0 ? Math.round((resolvedCount / totalAll) * 100) / 100 : 0;

  const stats = { totalActive, bySeverity, byType, resolutionRate };

  try {
    if (client) {
      await client.set(STATS_CACHE_KEY, JSON.stringify(stats), 'EX', STATS_CACHE_TTL);
    }
  } catch {
    // cache write failure is non-fatal
  }

  return stats;
}
