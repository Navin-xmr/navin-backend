import { beforeEach, describe, it, expect, jest } from '@jest/globals';
import type { Socket } from 'socket.io';

jest.unstable_mockModule('../../../modules/auth/auth.service.js', () => ({
  verifyToken: jest.fn(),
}));

jest.unstable_mockModule('../../../infra/redis/tokenBlocklist.js', () => ({
  isTokenBlocked: jest.fn(),
}));

const VALID_JTI = '550e8400-e29b-41d4-a716-446655440000';

describe('socketAuth', () => {
  let socketAuth: (_socket: Socket, _next: (_err?: Error) => void) => Promise<void>;
  let verifyToken: jest.Mock;
  let isTokenBlocked: jest.MockedFunction<(_jti: string) => Promise<boolean>>;

  beforeEach(async () => {
    jest.clearAllMocks();
    const authService = await import('../../../modules/auth/auth.service.js');
    verifyToken = authService.verifyToken as jest.Mock;
    const blocklist = await import('../../../infra/redis/tokenBlocklist.js');
    isTokenBlocked = blocklist.isTokenBlocked as unknown as jest.MockedFunction<
      (_jti: string) => Promise<boolean>
    >;
    isTokenBlocked.mockResolvedValue(false);
    const mod = await import('../socketAuth.js');
    socketAuth = mod.socketAuth;
  });

  it('rejects connection when no token provided', async () => {
    const socket = { handshake: { auth: {} } } as unknown as Socket;
    const next = jest.fn();

    await socketAuth(socket, next);

    expect(next).toHaveBeenCalledWith(new Error('UNAUTHORIZED: Missing token'));
    expect(isTokenBlocked).not.toHaveBeenCalled();
  });

  it('rejects connection when token is invalid', async () => {
    verifyToken.mockImplementation(() => {
      throw new Error('invalid');
    });
    const socket = { handshake: { auth: { token: 'bad.token' } } } as unknown as Socket;
    const next = jest.fn();

    await socketAuth(socket, next);

    expect(next).toHaveBeenCalledWith(new Error('UNAUTHORIZED: Invalid or expired token'));
    expect(isTokenBlocked).not.toHaveBeenCalled();
  });

  it('rejects connection when token payload lacks jti', async () => {
    verifyToken.mockReturnValue({ userId: '123', role: 'user', organizationId: 'org1' });
    const socket = { handshake: { auth: { token: 'no-jti.token' } } } as unknown as Socket;
    const next = jest.fn();

    await socketAuth(socket, next);

    expect(socket.user).toBeUndefined();
    expect(isTokenBlocked).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(new Error('UNAUTHORIZED: Missing token identifier'));
  });

  it('rejects connection when token jti is blocklisted (revoked)', async () => {
    const payload = { userId: '123', role: 'user', organizationId: 'org1', jti: VALID_JTI };
    verifyToken.mockReturnValue(payload);
    isTokenBlocked.mockResolvedValue(true);
    const socket = { handshake: { auth: { token: 'revoked.token' } } } as unknown as Socket;
    const next = jest.fn();

    await socketAuth(socket, next);

    expect(isTokenBlocked).toHaveBeenCalledWith(VALID_JTI);
    expect(socket.user).toBeUndefined();
    expect(next).toHaveBeenCalledWith(new Error('UNAUTHORIZED: Token has been revoked'));
  });

  it('fails closed when Redis blocklist check throws', async () => {
    const payload = { userId: '123', role: 'user', organizationId: 'org1', jti: VALID_JTI };
    verifyToken.mockReturnValue(payload);
    isTokenBlocked.mockRejectedValue(new Error('Redis connection lost'));
    const socket = { handshake: { auth: { token: 'valid.token' } } } as unknown as Socket;
    const next = jest.fn();

    await socketAuth(socket, next);

    expect(socket.user).toBeUndefined();
    expect(next).toHaveBeenCalledWith(new Error('UNAUTHORIZED: Unable to verify token status'));
  });

  it('attaches user to socket and calls next on active unblocked token', async () => {
    const payload = { userId: '123', role: 'user', organizationId: 'org1', jti: VALID_JTI };
    verifyToken.mockReturnValue(payload);
    isTokenBlocked.mockResolvedValue(false);
    const socket = { handshake: { auth: { token: 'valid.token' } } } as unknown as Socket;
    const next = jest.fn();

    await socketAuth(socket, next);

    expect(isTokenBlocked).toHaveBeenCalledWith(VALID_JTI);
    expect(socket.user).toEqual(payload);
    expect(next).toHaveBeenCalledWith();
  });
});
