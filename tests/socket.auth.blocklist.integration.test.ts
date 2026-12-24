import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { createServer, type Server as HttpServer } from 'http';
import { randomUUID } from 'crypto';
import { io as createClient, type Socket as ClientSocket } from 'socket.io-client';
import { initSocketIO, closeSocketIO } from '../src/infra/socket/io.js';
import { blockToken } from '../src/infra/redis/tokenBlocklist.js';
import { disconnectRedis } from '../src/infra/redis/connection.js';
import { signToken } from './fixtures/factories.js';
import { listenOnEphemeralPort } from './helpers/flush.js';

describe('Socket.IO handshake JWT blocklist enforcement', () => {
  let httpServer: HttpServer;
  let port: number;
  const openClients: ClientSocket[] = [];

  beforeAll(async () => {
    httpServer = createServer();
    initSocketIO(httpServer);
    port = await listenOnEphemeralPort(httpServer);
  });

  afterAll(async () => {
    for (const c of openClients) {
      c.disconnect();
    }
    await closeSocketIO();
    await new Promise<void>(resolve => httpServer.close(() => resolve()));
    await disconnectRedis();
  });

  function connectWithToken(token: string): Promise<void> {
    const client = createClient(`http://localhost:${port}`, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      auth: { token },
    });
    openClients.push(client);

    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Socket handshake timed out')), 5000);
      client.on('connect', () => {
        clearTimeout(timer);
        resolve();
      });
      client.on('connect_error', err => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  it('allows an unblocked JWT and rejects the same JWT after logout blocklisting', async () => {
    const jti = randomUUID();
    const token = signToken({ userId: 'user-ws-1', role: 'VIEWER', organizationId: 'org-1', jti });

    await expect(connectWithToken(token)).resolves.toBeUndefined();

    await blockToken(jti, 300);

    await expect(connectWithToken(token)).rejects.toThrow('UNAUTHORIZED: Token has been revoked');
  });

  it('rejects a signed JWT missing jti during handshake', async () => {
    const tokenWithoutJti = signToken({ userId: 'user-ws-2', role: 'VIEWER' });

    await expect(connectWithToken(tokenWithoutJti)).rejects.toThrow(
      'UNAUTHORIZED: Missing token identifier'
    );
  });
});
