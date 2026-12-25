export const ANOMALY_SEVERITIES = ['LOW', 'MEDIUM', 'HIGH'] as const;
export type AnomalySeverity = (typeof ANOMALY_SEVERITIES)[number];

import type { TelemetryAnomalyType } from './telemetry.js';

export const ANOMALY_TYPES = [
  'TEMPERATURE_EXCEEDED',
  'TEMPERATURE_BELOW_MIN',
  'HUMIDITY_EXCEEDED',
  'HUMIDITY_BELOW_MIN',
  'SHOCK_EVENT',
  'GPS_LOST',
  'BATTERY_LOW',
] as const;
export type AnomalyType = (typeof ANOMALY_TYPES)[number];

/** Maps a persisted anomaly type to the coarse type stored on Telemetry records. */
export function toTelemetryAnomalyType(type: AnomalyType): TelemetryAnomalyType {
  switch (type) {
    case 'TEMPERATURE_EXCEEDED':
    case 'TEMPERATURE_BELOW_MIN':
      return 'TEMPERATURE_BREACH';
    case 'HUMIDITY_EXCEEDED':
    case 'HUMIDITY_BELOW_MIN':
      return 'HUMIDITY_BREACH';
    case 'SHOCK_EVENT':
      return 'SHOCK_EVENT';
    case 'GPS_LOST':
      return 'GPS_LOST';
    case 'BATTERY_LOW':
      return 'BATTERY_LOW';
  }
}

export interface IAnomaly {
  _id: string;
  shipmentId: string;
  type: AnomalyType;
  severity: AnomalySeverity;
  message: string;
  timestamp: Date;
  resolved: boolean;
  resolvedAt?: Date;
  resolvedBy?: string;
  resolutionNote?: string;
  deletedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
