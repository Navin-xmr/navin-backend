import '../loadEnv.js';
import mongoose from 'mongoose';
import { generateApiKey } from '../modules/auth/apiKey.service.js';
import { config } from '../config/index.js';
import { logger } from '../shared/logger/logger.js';

async function main() {
  const args = process.argv.slice(2);

  if (args.length < 2) {
    logger.error('Usage: npm run generate-api-key <name> <organizationId> [shipmentId]');
    logger.error('Example: npm run generate-api-key "IoT Sensor 1" 507f1f77bcf86cd799439011');
    process.exit(1);
  }

  // The raw key is shown exactly once and must never reach the structured
  // logger (log sinks). Only print it to an interactive terminal; refuse
  // before creating a key whose secret nobody could see.
  if (!process.stdout.isTTY) {
    logger.error('Refusing to generate an API key: stdout is not an interactive terminal');
    process.exit(1);
  }

  const [name, organizationId, shipmentId] = args;

  try {
    await mongoose.connect(config.mongoUri);
    logger.info('Connected to MongoDB');

    const result = await generateApiKey({
      name,
      organizationId,
      shipmentId,
    });

    logger.info(
      {
        apiKeyId: result.id,
        name: result.name,
        organizationId: result.organizationId,
        ...(result.shipmentId && { shipmentId: result.shipmentId }),
        createdAt: result.createdAt.toISOString(),
      },
      'API key generated successfully'
    );
    process.stdout.write(
      [
        '',
        'IMPORTANT: Save this API key securely - it will not be shown again.',
        `API key: ${result.apiKey}`,
        `Use it in IoT webhook requests as the header: x-api-key: <API key>`,
        '',
      ].join('\n')
    );
  } catch (error) {
    logger.error({ err: error }, 'Error generating API key');
    process.exit(1);
  } finally {
    await mongoose.disconnect();
  }
}

main();
