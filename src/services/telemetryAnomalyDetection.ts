/**
 * Telemetry-based anomaly detection entrypoint for the IoT webhook path.
 *
 * Delegates rule evaluation, Anomaly persistence, Telemetry flags, socket
 * emission and alert queueing to the shared `detectAnomaly` service so both
 * ingestion paths behave identically.
 */

import type { TelemetryAnomalyType } from '../shared/types/telemetry.js';
import { toTelemetryAnomalyType } from '../shared/types/anomaly.js';
import { detectAnomaly } from '../modules/anomaly/anomaly.service.js';
import { logger } from '../shared/logger/logger.js';

export interface TelemetryAnomalyDetectionResult {
  isAnomaly: boolean;
  anomalyType?: TelemetryAnomalyType;
  details: string[];
}

/**
 * Detect anomalies from telemetry data using the shared detection pipeline.
 *
 * @param telemetryId - ID of the telemetry record
 * @param shipmentId - Associated shipment
 * @param temperature - Temperature reading
 * @param humidity - Humidity reading
 * @param batteryLevel - Battery percentage
 * @param shockMagnitude - Optional shock acceleration (G-force)
 * @param latitude - GPS latitude
 * @param longitude - GPS longitude
 * @returns Detection result with anomaly type and details
 */
export async function detectTelemetryAnomalies(
  telemetryId: string,
  shipmentId: string,
  temperature: number,
  humidity: number,
  batteryLevel: number,
  shockMagnitude: number | undefined,
  latitude: number,
  longitude: number
): Promise<TelemetryAnomalyDetectionResult> {
  try {
    const result = await detectAnomaly({
      _id: telemetryId,
      shipmentId,
      temperature,
      humidity,
      batteryLevel,
      shockMagnitude,
      latitude,
      longitude,
    });

    const primary = result.anomalies[0];
    if (!result.detected || !primary) {
      return { isAnomaly: false, details: [] };
    }

    return {
      isAnomaly: true,
      anomalyType: toTelemetryAnomalyType(primary.type),
      details: result.anomalies.map(anomaly => anomaly.message),
    };
  } catch (error) {
    logger.error({ err: error, telemetryId, shipmentId }, 'Error detecting telemetry anomalies');

    return {
      isAnomaly: false,
      details: ['Error during anomaly detection'],
    };
  }
}
