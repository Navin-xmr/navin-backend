// src/shared/http/errorMiddleware.ts
import type { ErrorRequestHandler } from 'express';
import mongoose from 'mongoose';
import multer from 'multer';
import { AppError, ErrorCodes } from './errors.js';
import { logger } from '../logger/logger.js';
import { redactDeep, redactSecrets } from '../security/redact.js';

export function errorMiddleware(): ErrorRequestHandler {
  return (err, req, res, _next) => {
    const isDev = process.env.NODE_ENV !== 'production';

    // Helper to keep the payload consistent
    const respond = (
      status: number,
      message: string,
      code: string,
      details?: Array<{ path: string; message: string; code: string }>
    ) => {
      return res.status(status).json({
        success: false,
        message,
        data: null,
        error: { code, ...(details !== undefined && { details }) },
        ...(isDev && { stack: err.stack }),
      });
    };

    // Malformed JSON body
    if (
      err instanceof SyntaxError &&
      'status' in err &&
      (err as { status?: number }).status === 400
    ) {
      return respond(400, 'Invalid JSON payload', ErrorCodes.BAD_REQUEST);
    }

    // Multer file size limit exceeded
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return respond(413, 'File too large', ErrorCodes.FILE_TOO_LARGE);
    }

    // App-level operational errors should keep their typed status and code.
    if (err instanceof AppError) {
      if (err.code === ErrorCodes.VALIDATION_ERROR) {
        try {
          const parsed = JSON.parse(err.message) as {
            message?: string;
            details?: Array<{ path: string; message: string; code: string }>;
          };
          return respond(
            err.statusCode,
            parsed.message ?? 'Validation error',
            err.code,
            parsed.details ?? []
          );
        } catch {
          return respond(err.statusCode, err.message, err.code);
        }
      }
      return res.status(err.statusCode).json({
        success: false,
        message: redactSecrets(err.message),
        data: null,
        error: {
          code: err.code,
          ...(err.details !== undefined && { details: redactDeep(err.details) }),
        },
        ...(isDev && { stack: err.stack && redactSecrets(err.stack) }),
      });
    }

    // Multer MIME type rejection from fileFilter
    if (err instanceof Error && err.message === 'Invalid MIME type') {
      return respond(400, 'Unsupported file type', ErrorCodes.INVALID_MIME_TYPE);
    }

    if (
      typeof err === 'object' &&
      err !== null &&
      'type' in err &&
      (err as { type?: string }).type === 'entity.too.large'
    ) {
      return respond(413, 'Payload too large', ErrorCodes.BAD_REQUEST);
    }

    // Mongoose duplicate key error
    if (err.code === 11000) {
      const field = Object.keys(err.keyValue ?? {})[0] ?? 'field';
      return respond(400, `Duplicate value for ${field}.`, ErrorCodes.DUPLICATE_KEY);
    }

    // Mongoose validation error
    if (err instanceof mongoose.Error.ValidationError) {
      const message = Object.values(err.errors)
        .map((e: mongoose.Error.ValidatorError | mongoose.Error.CastError) => e.message)
        .join(', ');
      return respond(422, message, ErrorCodes.VALIDATION_ERROR);
    }

    // CORS origin rejection
    if (err instanceof Error && err.message === 'Not allowed by CORS') {
      return respond(403, 'CORS origin denied', ErrorCodes.FORBIDDEN);
    }

    // Fallback: log the real error (the client only gets a generic message).
    // Only the method and path are logged — no headers, body or query string,
    // which can carry credentials or other secrets.
    logger.error(
      {
        err:
          err instanceof Error ? { name: err.name, message: err.message, stack: err.stack } : err,
        method: req.method,
        path: req.path,
      },
      'Unhandled error'
    );
    return respond(500, 'Internal Server Error', ErrorCodes.INTERNAL_ERROR);
  };
}
