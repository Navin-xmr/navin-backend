import { Telemetry, TelemetryAnchorStatus } from './telemetry.model.js';
import { Shipment } from '../shipments/shipments.model.js';
import { ShipmentStatus } from '../../shared/types/shipment.js';
import type { FilterQuery } from 'mongoose';
import { generateDataHash } from '../../shared/utils/crypto.js';
import { detectAnomaly } from '../anomaly/anomaly.service.js';
import { emitAnomalyDetected, emitTelemetryUpdate } from '../../infra/socket/io.js';
import type {
  AnomalyAlertPayload,
  TelemetryUpdatePayload,
} from '../../shared/types/socketEvents.js';
import { invalidateShipmentEtaCache } from '../shipments/shipmentsEta.cache.js';
import type { BulkTelemetryItem } from './telemetry.validation.js';
import { AppError, ErrorCodes } from '../../shared/http/errors.js';
import { pushStellarAnchorJob, pushAlertJob } from '../../infra/redis/queue.js';
import { logger } from '../../shared/logger/logger.js';
import { offsetSkip, paginateCursor } from '../../shared/utils/pagination.js';
import { auditLog } from '../../shared/utils/auditLog.js';

/**
 * Finds the active shipment associated with a sensor ID.
 *
 * Only shipments in {@link ShipmentStatus.IN_TRANSIT} are considered, so a
 * shipment that has already been delivered or cancelled is never matched.
 * The sensorId is stored in `offChainMetadata.sensorId` on the Shipment
 * document.
 *
 * @param {string} sensorId - Sensor identifier from IoT telemetry.
 * @returns {Promise<object | null>} The lean shipment document, or `null`
 *   when no in-transit shipment carries this sensorId.
 */
export async function findActiveShipmentBySensorId(sensorId: string) {
  return Shipment.findOne({
    'offChainMetadata.sensorId': sensorId,
    status: ShipmentStatus.IN_TRANSIT,
  }).lean();
}

/**
 * Persists a telemetry record to the database.
 * @param {object} input - Telemetry record payload.
 * @param {string=} input.sensorId - Optional sensor identifier.
 * @param {string} input.shipmentId - Shipment associated with the telemetry.
 * @param {number} input.temperature - Temperature reading.
 * @param {number} input.humidity - Humidity reading.
 * @param {number} input.latitude - GPS latitude.
 * @param {number} input.longitude - GPS longitude.
 * @param {number} input.batteryLevel - Battery level percentage.
 * @param {Date} input.timestamp - Reading timestamp.
 * @param {string} input.dataHash - Hash of the telemetry payload.
 * @param {string=} input.stellarTxHash - Optional Stellar transaction hash.
 * @param {string=} input.anchorStatus - Telemetry anchor status.
 * @param {unknown} input.rawPayload - Original payload from the source.
 * @returns {Promise<unknown>} Persisted telemetry document.
 */
export async function createTelemetryRecord(input: {
  sensorId?: string;
  shipmentId: string;
  temperature: number;
  humidity: number;
  latitude: number;
  longitude: number;
  batteryLevel: number;
  timestamp: Date;
  dataHash: string;
  stellarTxHash?: string;
  anchorStatus?: TelemetryAnchorStatus;
  shockMagnitude?: number;
  rawPayload: unknown;
}) {
  return Telemetry.create({
    sensorId: input.sensorId ?? input.shipmentId,
    shipmentId: input.shipmentId,
    temperature: input.temperature,
    humidity: input.humidity,
    latitude: input.latitude,
    longitude: input.longitude,
    batteryLevel: input.batteryLevel,
    timestamp: input.timestamp,
    dataHash: input.dataHash,
    stellarTxHash: input.stellarTxHash,
    anchorStatus: input.anchorStatus ?? TelemetryAnchorStatus.PENDING_ANCHOR,
    shockMagnitude: input.shockMagnitude,
    rawPayload: input.rawPayload,
  });
}

/**
 * Marks a telemetry record as anchored on Stellar.
 * @param {string} telemetryId - Telemetry document ObjectId.
 * @param {string} stellarTxHash - Stellar transaction hash.
 * @returns {Promise<unknown>} Updated telemetry document.
 */
export async function updateTelemetryAnchor(telemetryId: string, stellarTxHash: string) {
  const updated = await Telemetry.findByIdAndUpdate(
    telemetryId,
    { stellarTxHash, anchorStatus: TelemetryAnchorStatus.ANCHORED },
    { new: true }
  );

  if (updated) {
    auditLog({
      userId: 'system',
      action: 'TELEMETRY_ANCHORED',
      resourceId: telemetryId,
      timestamp: new Date(),
      metadata: {
        shipmentId: updated.shipmentId?.toString(),
        stellarTxHash,
        dataHash: updated.dataHash,
      },
    });
  }

  return updated;
}

/**
 * Marks a telemetry record as failed to anchor.
 * @param {string} telemetryId - Telemetry document ObjectId.
 * @param {string} error - Failure reason.
 * @returns {Promise<unknown>} Updated telemetry document.
 */
export async function markTelemetryAnchorFailed(telemetryId: string, error: string) {
  return Telemetry.findByIdAndUpdate(
    telemetryId,
    { anchorStatus: TelemetryAnchorStatus.ANCHOR_FAILED, anchorError: error },
    { new: true }
  );
}

/**
 * Retrieves telemetry records with cursor-based pagination.
 * @param {object} params - Pagination and filter parameters.
 * @param {string=} params.cursor - Optional cursor for paging.
 * @param {number} params.limit - Maximum number of records to return.
 * @param {string=} params.shipmentId - Optional shipment filter.
 * @returns {Promise<{data: unknown[]; nextCursor: string | null; hasMore: boolean}>} Paginated telemetry results.
 */
export async function getTelemetryService(params: {
  cursor?: string;
  page?: number;
  limit: number;
  shipmentId?: string;
  organizationId?: string;
  from?: Date;
  to?: Date;
}) {
  const { cursor, page, limit, shipmentId, organizationId, from, to } = params;
  const query: FilterQuery<unknown> = {};

  if (shipmentId) query.shipmentId = shipmentId;

  const timestampFilter: { $gte?: Date; $lte?: Date } = {};
  if (from) timestampFilter.$gte = from;
  if (to) timestampFilter.$lte = to;
  if (from || to) query.timestamp = timestampFilter;

  if (cursor) query._id = { $lt: cursor };
  if (organizationId) {
    // Find shipments belonging to the user's organization and filter telemetry by those shipment IDs
    const shipments = await Shipment.find({
      $or: [{ enterpriseId: organizationId }, { logisticsId: organizationId }],
    })
      .select('_id')
      .lean();
    const shipmentIds = shipments.map((s: { _id: string }) => s._id);
    if (shipmentIds.length > 0) {
      query.shipmentId = { $in: shipmentIds };
    } else {
      // No shipments for this organization, return empty result early
      return { data: [], nextCursor: null, hasMore: false };
    }
  }

  const telemetryQuery = Telemetry.find(query)
    .select('-__v -rawPayload')
    .sort({ timestamp: -1, _id: -1 });

  // Cursor mode is preferred; page is legacy offset-only (never combined — see Zod refine).
  if (!cursor && page) {
    telemetryQuery.skip(offsetSkip(page, limit)).limit(limit + 1);
  } else {
    telemetryQuery.limit(limit + 1);
  }

  const telemetry = await telemetryQuery.lean();
  return paginateCursor(telemetry, limit);
}

/**
 * Ingests multiple telemetry items in bulk and schedules downstream processing.
 *
 * Performance: items without an explicit shipmentId are resolved via a single
 * `$in` query keyed by unique sensorIds; records are persisted in one
 * `insertMany` call; ETA cache invalidation is deduplicated by shipmentId;
 * anchor jobs and anomaly detection are dispatched safely with `.catch()`.
 *
 * @param {BulkTelemetryItem[]} items - List of telemetry payloads to ingest.
 * @returns {Promise<{insertedCount: number; insertedIds: string[]}>} Summary of inserted telemetry documents.
 * @throws {AppError} 400 when the shipmentId cannot be resolved.
 * @throws {AppError} 404 when a matching active shipment cannot be resolved.
 */
export async function bulkIngestTelemetry(items: BulkTelemetryItem[]) {
  // ── 1. Resolve shipmentIds for sensor-only items via a single $in query ──────
  const unresolvedSensorIds = [
    ...new Set(
      items
        .filter(item => !item.shipmentId && item.sensorId)
        .map(item => item.sensorId as string)
    ),
  ];

  const sensorToShipmentId = new Map<string, string>();
  if (unresolvedSensorIds.length > 0) {
    const shipments = await Shipment.find({
      'offChainMetadata.sensorId': { $in: unresolvedSensorIds },
      status: ShipmentStatus.IN_TRANSIT,
    })
      .select('_id offChainMetadata')
      .lean();

    for (const shipment of shipments) {
      const sid = (shipment.offChainMetadata as Record<string, unknown>)?.sensorId as
        | string
        | undefined;
      if (sid) sensorToShipmentId.set(sid, shipment._id.toString());
    }
  }

  // ── 2. Build the docs array, throwing for any unresolvable item ──────────────
  type TelemetryDoc = {
    sensorId: string;
    shipmentId: string;
    temperature: number;
    humidity: number;
    latitude: number;
    longitude: number;
    batteryLevel: number;
    timestamp: Date;
    dataHash: string;
    anchorStatus: TelemetryAnchorStatus;
    rawPayload: unknown;
  };

  const docs: TelemetryDoc[] = [];
  const resolvedShipmentIds: string[] = [];

  for (const item of items) {
    let shipmentId = item.shipmentId;

    if (!shipmentId && item.sensorId) {
      const resolved = sensorToShipmentId.get(item.sensorId);
      if (!resolved) {
        throw new AppError(
          404,
          `No active shipment found for sensor ${item.sensorId}`,
          ErrorCodes.NOT_FOUND
        );
      }
      shipmentId = resolved;
    }

    if (!shipmentId) {
      throw new AppError(400, 'shipmentId could not be resolved', ErrorCodes.BAD_REQUEST);
    }

    resolvedShipmentIds.push(shipmentId);
    docs.push({
      sensorId: item.sensorId ?? shipmentId,
      shipmentId,
      temperature: item.temperature,
      humidity: item.humidity,
      latitude: item.latitude,
      longitude: item.longitude,
      batteryLevel: item.batteryLevel ?? 100,
      timestamp: item.timestamp,
      dataHash: generateDataHash(item as unknown),
      anchorStatus: TelemetryAnchorStatus.PENDING_ANCHOR,
      rawPayload: item,
    });
  }

  // ── 3. Persist all records in a single insertMany call ───────────────────────
  const inserted = await Telemetry.insertMany(docs);

  // ── 4. Deduplicate ETA cache invalidation by unique shipmentId ───────────────
  const uniqueShipmentIds = [...new Set(resolvedShipmentIds)];
  await Promise.all(uniqueShipmentIds.map(id => invalidateShipmentEtaCache(id)));

  // ── 5. Dispatch anchor jobs and anomaly detection per record ─────────────────
  const createdIds: string[] = [];

  for (let i = 0; i < inserted.length; i++) {
    const telemetry = inserted[i];
    const shipmentId = resolvedShipmentIds[i];
    const doc = docs[i];

    createdIds.push(telemetry._id.toString());

    // Anchor job — safe fire-and-forget with catch
    pushStellarAnchorJob({
      telemetryId: telemetry._id.toString(),
      shipmentId,
      dataHash: doc.dataHash,
    }).catch(err => logger.error({ err, shipmentId }, 'pushStellarAnchorJob failed'));

    const telemetryPayload: TelemetryUpdatePayload = {
      telemetryId: telemetry._id.toString(),
      shipmentId: telemetry.shipmentId.toString(),
      sensorId: telemetry.sensorId ?? doc.sensorId ?? shipmentId,
      temperature: telemetry.temperature,
      humidity: telemetry.humidity,
      latitude: telemetry.latitude,
      longitude: telemetry.longitude,
      batteryLevel: telemetry.batteryLevel,
      timestamp: telemetry.timestamp.toISOString(),
      dataHash: telemetry.dataHash,
      anchorStatus: telemetry.anchorStatus as 'PENDING_ANCHOR' | 'ANCHORED' | 'ANCHOR_FAILED',
      ...(telemetry.stellarTxHash && { stellarTxHash: telemetry.stellarTxHash }),
    };

    emitTelemetryUpdate(shipmentId, telemetryPayload);

    // Anomaly detection — background, isolated per record
    setImmediate(async () => {
      try {
        const result = await detectAnomaly({
          _id: telemetry._id.toString(),
          shipmentId: telemetry.shipmentId.toString(),
          temperature: telemetry.temperature,
          humidity: telemetry.humidity,
          batteryLevel: telemetry.batteryLevel,
          timestamp: telemetry.timestamp,
        });

        if (result.detected) {
          await Promise.all(
            result.anomalies.map(async anomaly => {
              const anomalyPayload: AnomalyAlertPayload = {
                anomalyId: anomaly._id,
                shipmentId: anomaly.shipmentId,
                type: anomaly.type as
                  | 'TEMPERATURE_EXCEEDED'
                  | 'TEMPERATURE_BELOW_MIN'
                  | 'HUMIDITY_EXCEEDED'
                  | 'HUMIDITY_BELOW_MIN'
                  | 'BATTERY_LOW',
                severity: anomaly.severity as 'LOW' | 'MEDIUM' | 'HIGH',
                message: anomaly.message,
                timestamp: anomaly.timestamp,
                resolved: anomaly.resolved,
              };

              emitAnomalyDetected(anomaly.shipmentId, anomalyPayload);
              await pushAlertJob({
                shipmentId: anomaly.shipmentId,
                type: anomaly.type,
                severity: anomaly.severity,
                message: anomaly.message,
              });
            })
          );
        }
      } catch (err) {
        logger.error({ err, shipmentId }, 'Background anomaly detection failed');
      }
    });
  }

  return { insertedCount: createdIds.length, insertedIds: createdIds };
}
