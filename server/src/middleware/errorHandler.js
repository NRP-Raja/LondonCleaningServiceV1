import fs from 'node:fs';
import multer from 'multer';
import { AppError } from './validate.js';
import { env, isDeployedEnv } from '../config/env.js';

function cleanupOrphanUpload(req) {
  if (req?.file?.path) {
    try {
      if (fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
      }
    } catch {
      // Ignore cleanup failures
    }
  }
}

export function errorHandler(err, req, res, _next) {
  cleanupOrphanUpload(req);

  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        details: err.details ?? null
      }
    });
  }

  if (err instanceof multer.MulterError) {
    const isTooLarge = err.code === 'LIMIT_FILE_SIZE';
    return res.status(isTooLarge ? 413 : 400).json({
      error: {
        code: err.code || 'UPLOAD_ERROR',
        message: isTooLarge
          ? 'Uploaded file exceeds the 5MB size limit.'
          : err.message,
        details: null
      }
    });
  }

  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({
      error: {
        code: 'INVALID_JSON',
        message: 'Malformed JSON request body.',
        details: null
      }
    });
  }

  if (err?.name === 'JsonWebTokenError' || err?.name === 'TokenExpiredError') {
    return res.status(401).json({
      error: {
        code: 'INVALID_TOKEN',
        message: 'Authentication token is invalid or expired.',
        details: null
      }
    });
  }

  if (err?.code && String(err.code).startsWith('SQLITE_CONSTRAINT')) {
    return res.status(409).json({
      error: {
        code: 'CONFLICT',
        message: 'A database constraint prevented this operation.',
        details: env.nodeEnv === 'development' ? err.message : null
      }
    });
  }

  if (env.nodeEnv !== 'test') {
    console.error('[Unhandled Error]', err);
  }

  const isDeployed = isDeployedEnv(env.nodeEnv);

  return res.status(err?.statusCode || 500).json({
    error: {
      code: isDeployed
        ? 'INTERNAL_SERVER_ERROR'
        : err?.code || 'INTERNAL_SERVER_ERROR',
      message: isDeployed
        ? 'An unexpected error occurred.'
        : err?.message || 'An unexpected error occurred.',
      details: null
    }
  });
}
