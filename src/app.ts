import './loadEnv.js';
import express from 'express';
import morgan from 'morgan';
import { fileURLToPath } from 'node:url';
import swaggerUi from 'swagger-ui-express';
import YAML from 'yamljs';

import { requestId } from './shared/middleware/requestId.js';
import { notFound } from './shared/middleware/notFound.js';
import { errorMiddleware } from './shared/http/errorMiddleware.js';
import {
  standardLimiter,
  loginLimiter,
  strictLimiter,
  otpLimiter,
} from './shared/middleware/rateLimiter.js';
import { corsMiddleware, corsPreflight } from './config/cors.js';
import { buildHelmetMiddleware } from './config/helmet.js';

import { healthRouter } from './modules/health/health.routes.js';
import { metricsHandler } from './infra/metrics/metricsServer.js';
import { usersRouter } from './modules/users/users.routes.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { organizationsRouter } from './modules/organizations/organizations.routes.js';
import { invitationsRouter } from './modules/invitations/invitations.routes.js';
import { shipmentsRouter } from './modules/shipments/shipments.routes.js';
import { paymentsRouter } from './modules/payments/payments.routes.js';
import { webhooksRouter } from './modules/webhooks/iot.routes.js';
import { analyticsRouter } from './modules/analytics/analytics.routes.js';
import { anomaliesRouter } from './modules/anomaly/anomaly.routes.js';
import { telemetryRouter } from './modules/telemetry/telemetry.routes.js';
import { auditLogsRouter, activityRouter } from './modules/audit-logs/auditLogs.routes.js';
import { shipmentTemplatesRouter } from './modules/shipment-templates/shipment-templates.routes.js';
import { ledgerRouter } from './modules/ledger/ledger.routes.js';
import { eventsRouter } from './modules/events/events.routes.js';
import { notificationsRouter } from './modules/notifications/notifications.routes.js';
import { apiKeysRouter } from './modules/api-keys/apiKey.routes.js';
import { publicTrackingRouter } from './modules/public-tracking/publicTracking.routes.js';

const swaggerDocumentPath = fileURLToPath(new URL('../docs/swagger.yaml', import.meta.url));

export function buildApp() {
  const app = express();

  app.use(buildHelmetMiddleware());
  // Enable weak ETags globally for client-side caching (Issue #80)
  app.set('etag', 'weak');

  app.use(requestId());
  app.use(corsMiddleware);
  app.options('*', corsPreflight);
  app.use(
    express.json({
      limit: '100kb',
      verify: (req: express.Request, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );
  app.use(express.urlencoded({ extended: true, limit: '100kb' }));

  if (process.env.NODE_ENV !== 'production') {
    app.use(morgan('dev'));
  }

  // Path-specific limiters run first; standardLimiter skips any request they already
  // counted, so each request is counted once (no ERR_ERL_DOUBLE_COUNT).
  app.use('/api/auth/login', loginLimiter);
  app.use('/api/auth/signup', strictLimiter);
  app.use('/api/auth/forgot-password', otpLimiter);
  app.use('/api/auth/reset-password', otpLimiter);
  app.use('/api/auth/2fa/verify', otpLimiter);
  app.use('/api/auth/2fa/backup-codes/regenerate', strictLimiter);
  // Stricter limiter for public tracking endpoint
  app.use('/api/public/tracking', strictLimiter);
  app.use('/api/notifications/phone/send-otp', otpLimiter);
  app.use('/api/notifications/phone/verify-otp', otpLimiter);
  app.use(standardLimiter);

  // Per AGENTS.md §3 every route needs `requireAuth` or a `// PUBLIC: <reason>`
  // marker. Routers mounted with a `PUBLIC:` comment below are NOT JWT-guarded at
  // the mount — each carries the same reason again at the individual route inside
  // the router. Every other mount below applies `requireAuth` at the router level.
  app.use('/api/health', healthRouter); // PUBLIC: liveness/readiness probe for orchestrators
  app.get('/api/metrics', metricsHandler); // PUBLIC: Prometheus scrape; 404 unless METRICS_TOKEN set, then bearer-token guarded
  app.use('/api/auth', authRouter); // PUBLIC: login/signup/refresh need no token; guarded per-route
  app.use('/api/users', usersRouter);
  app.use('/api/organizations', organizationsRouter);
  app.use('/api/company/invitations', invitationsRouter);
  app.use('/api/company/api-keys', apiKeysRouter);
  app.use('/api/shipments', shipmentsRouter);
  app.use('/api/payments', paymentsRouter);
  app.use('/api/settlements', paymentsRouter);
  // PUBLIC: unauthenticated tracking-number lookup, rate-limited above via strictLimiter
  app.use('/api/public/tracking', publicTrackingRouter);
  // PUBLIC: machine callers authenticate with x-api-key / HMAC signature, not JWT
  app.use('/api/webhooks', webhooksRouter);
  app.use('/api/analytics', analyticsRouter);
  app.use('/api/anomalies', anomaliesRouter);
  app.use('/api/telemetry', telemetryRouter);
  app.use('/api/audit-logs', auditLogsRouter);
  app.use('/api/activity', activityRouter);
  app.use('/api/shipment-templates', shipmentTemplatesRouter);
  app.use('/api/ledger', ledgerRouter);
  app.use('/api/events', eventsRouter);
  app.use('/api/notifications', notificationsRouter);

  if (process.env.NODE_ENV !== 'production') {
    // PUBLIC: interactive API reference, development only — never mounted in production
    const swaggerDocument = YAML.load(swaggerDocumentPath) as Record<string, unknown>;
    app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));
  }

  app.use(notFound());
  app.use(errorMiddleware());

  return app;
}
