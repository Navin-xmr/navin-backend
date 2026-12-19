import './loadEnv.js';

import { createServer } from 'http';
import { buildApp } from './app.js';
import { config } from './config/index.js';
import { validateChainAdapterForEnvironment } from './shared/flags/chain-adapter.flags.js';
import { connectMongo, disconnectMongo } from './infra/mongo/connection.js';
import { disconnectRedis } from './infra/redis/connection.js';
import { disconnectQueueRedis } from './infra/redis/queue.js';
import { initSocketIO, closeSocketIO } from './infra/socket/io.js';
import { initSseHub, closeSseHub } from './infra/sse/sseHub.js';
import { startAlertWorker } from './workers/alert.worker.js';
import { startMaintenanceWorker, scheduleMaintenanceJobs } from './workers/maintenance.worker.js';
import { logger } from './shared/logger/logger.js';
import { getChainAdapter } from './services/chain/factory.js';
import { assertSignerReady } from './services/chain/signerCheck.js';
import { checkChainReadiness } from './services/chain/readiness.js';

async function main() {
  validateChainAdapterForEnvironment({
    strict: process.env.CHAIN_ADAPTER_STRICT === 'true',
  });
  // #1003: fatal only where a bad signer would silently break live chain writes.
  await assertSignerReady(
    {
      secretKey: config.stellarSecretKey,
      horizonUrl: config.horizonUrl,
      minBalanceXlm: config.signerMinBalanceXlm,
    },
    config.nodeEnv === 'production' && config.chainAdapter === 'soroban'
  );
  await connectMongo(config.mongoUri);

  const app = buildApp();
  const httpServer = createServer(app);
  initSocketIO(httpServer);
  await initSseHub();
  const alertWorker = startAlertWorker();
  const maintenanceWorker = startMaintenanceWorker();

  // Schedule recurring maintenance jobs
  await scheduleMaintenanceJobs();

  httpServer.listen(config.port, () => {
    logger.info({ port: config.port }, 'HTTP server listening');
  });

  // Not awaited: a slow or unreachable RPC must not delay startup. The check
  // logs its own outcome and never rejects.
  checkChainReadiness(getChainAdapter()).catch(err =>
    logger.error({ err }, 'Chain readiness check crashed')
  );

  function shutdown(signal: string) {
    logger.info({ signal }, 'Shutdown signal received');

    const forceExit = setTimeout(() => {
      logger.error('Graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, 30_000);
    forceExit.unref();

    httpServer.close(async () => {
      try {
        await alertWorker.close();
        await maintenanceWorker.close();
        await closeSocketIO();
        await closeSseHub();
        await disconnectQueueRedis();
        await disconnectRedis();
        await disconnectMongo();
        logger.info('Graceful shutdown complete');
        process.exit(0);
      } catch (err) {
        logger.error({ err }, 'Error during shutdown');
        process.exit(1);
      }
    });
  }

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

main().catch(err => {
  logger.error({ err }, 'Failed to start application');
  process.exit(1);
});
