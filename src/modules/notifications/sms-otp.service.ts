import { AppError, ErrorCodes } from '../../shared/http/errors.js';
import { UserModel } from '../users/users.model.js';
import { logger } from '../../shared/logger/logger.js';
import { getRedisClient } from '../../infra/redis/connection.js';
import crypto from 'node:crypto';
import { env } from '../../env.js';

const OTP_TTL_SECONDS = 300; // 5 minutes

function generateOtp(): string {
  return crypto.randomInt(100000, 999999).toString();
}

function hashOtp(otp: string): string {
  return crypto.createHash('sha256').update(otp).digest('hex');
}

function buildOtpRedisKey(userId: string, phone: string): string {
  return `otp:${userId}:${phone}`;
}

/** Keeps only the last 4 digits so logs never carry a full phone number. */
function maskPhone(phone: string): string {
  return `***${phone.slice(-4)}`;
}

/**
 * Sends an OTP to the user's phone via Twilio in production. Outside production
 * nothing is delivered. The plaintext code is never logged in any environment.
 * Stores the hashed OTP in Redis with a 5-minute TTL.
 * @param {string} userId - User ObjectId.
 * @param {string} phone - Phone number.
 * @throws {AppError} When the SMS provider is not configured in production,
 * SMS sending fails, or rate limits are exceeded.
 */
export async function sendOtpService(userId: string, phone: string): Promise<void> {
  const { TWILIO_SID: sid, TWILIO_TOKEN: token, TWILIO_FROM: from } = env;
  const twilioConfig = sid && token && from ? { sid, token, from } : null;
  const isProduction = env.NODE_ENV === 'production';

  // Fail before storing an OTP that could never be delivered.
  if (isProduction && !twilioConfig) {
    logger.error({ userId }, 'SMS provider is not configured');
    throw new AppError(
      503,
      'SMS provider is not configured',
      ErrorCodes.NOTIFICATIONS_SMS_NOT_CONFIGURED
    );
  }

  const redis = getRedisClient();
  const otpKey = buildOtpRedisKey(userId, phone);

  // Check if an OTP was recently sent (rate limiting)
  const existingTtl = await redis.ttl(otpKey);
  if (existingTtl > OTP_TTL_SECONDS - 60) {
    throw new AppError(
      429,
      'OTP already sent. Please wait before requesting a new one.',
      ErrorCodes.RATE_LIMIT_EXCEEDED
    );
  }

  const otp = generateOtp();
  const hashedOtp = hashOtp(otp);

  await redis.setex(otpKey, OTP_TTL_SECONDS, hashedOtp);

  if (isProduction && twilioConfig) {
    try {
      // In production, use Twilio to send SMS
      // Import dynamically to avoid requiring Twilio in dev
      const twilio = await import('twilio');
      const client = twilio.default(twilioConfig.sid, twilioConfig.token);

      await client.messages.create({
        body: `Your Navin verification code is: ${otp}. Valid for 5 minutes.`,
        from: twilioConfig.from,
        to: phone,
      });

      logger.info({ userId, phone: maskPhone(phone) }, 'OTP sent via Twilio');
    } catch (error) {
      // Never log the raw error: it can embed the request body (OTP) and phone number.
      const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown };
      logger.error(
        { code, status, userId, phone: maskPhone(phone) },
        'Failed to send OTP via Twilio'
      );
      throw new AppError(
        503,
        'Failed to send OTP. Please try again later.',
        ErrorCodes.INTERNAL_ERROR
      );
    }
  } else {
    logger.info({ userId, phone: maskPhone(phone) }, 'OTP generated; SMS delivery skipped');
  }
}

/**
 * Verifies an OTP and marks the user's phone as verified.
 * @param {string} userId - User ObjectId.
 * @param {string} phone - Phone number.
 * @param {string} otp - OTP code.
 * @returns {Promise<unknown>} Updated user document.
 * @throws {AppError} When OTP is invalid or expired.
 */
export async function verifyOtpService(
  userId: string,
  phone: string,
  otp: string
): Promise<unknown> {
  const redis = getRedisClient();
  const otpKey = buildOtpRedisKey(userId, phone);

  const storedHash = await redis.get(otpKey);
  if (!storedHash) {
    throw new AppError(400, 'OTP expired or not found', ErrorCodes.BAD_REQUEST);
  }

  const hashedOtp = hashOtp(otp);
  if (hashedOtp !== storedHash) {
    throw new AppError(400, 'Invalid OTP', ErrorCodes.BAD_REQUEST);
  }

  // Mark user as phone verified
  const user = await UserModel.findByIdAndUpdate(
    userId,
    { phoneVerified: true, phone },
    { new: true }
  ).lean();

  if (!user) {
    throw new AppError(404, 'User not found', ErrorCodes.NOT_FOUND);
  }

  // Delete OTP from Redis
  await redis.del(otpKey);

  logger.info({ userId, phone: maskPhone(phone) }, 'Phone verified successfully');

  return user;
}
