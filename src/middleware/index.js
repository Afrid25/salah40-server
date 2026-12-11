import { rateLimit } from 'express-rate-limit';
import { fromNodeHeaders } from 'better-auth/node';
import mongoose from 'mongoose';
import { User } from '../models/index.js';
import { AppError, badRequest, forbidden, notFound, unauthorized } from '../errors.js';
import { mayUse } from '../services/access.js';
import { audit } from '../services/audit.js';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

export const limiter = (limit, windowMs) => rateLimit({
  limit, windowMs, standardHeaders: 'draft-8', legacyHeaders: false,
  handler: (_req, _res, next) => next(new AppError(429, 'TOO_MANY_REQUESTS')),
});

/** Every change must come from the app's own page, so another site cannot act for someone. */
export const sameOrigin = (origin) => (req, _res, next) => {
  if (!SAFE.has(req.method) && req.get('origin') !== origin) throw forbidden('ORIGIN');
  next();
};

/** Who is asking, checked against the database every time so that revoking works at once. */
export const loadSession = (auth) => async (req, _res, next) => {
  const found = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
  const user = found && await User.findById(found.user.id);
  if (user && await mayUse(user, found.session)) req.user = user;
  next();
};

export function signedIn(req, _res, next) {
  if (!req.user) throw unauthorized();
  next();
}

/** Role check for a route. */
export const allow = (...roles) => async (req, _res, next) => {
  if (!req.user) throw unauthorized();
  if (!roles.includes(req.user.role)) {
    await audit(req.user, 'ACCESS_REFUSED', { outcome: 'REFUSED', details: { method: req.method, route: req.route?.path } });
    throw forbidden();
  }
  next();
};

export const body = (schema) => (req, _res, next) => {
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) throw badRequest('INVALID_INPUT', parsed.error.issues.map((i) => i.path.join('.')));
  req.body = parsed.data;
  next();
};

export function idParam(_req, _res, next, value) {
  if (!mongoose.isObjectIdOrHexString(value)) throw notFound();
  next();
}

const toAppError = (error) => {
  if (error instanceof AppError) return error;
  if (error.code === 11000) return new AppError(409, 'ALREADY_EXISTS');
  if (error.type === 'entity.too.large') return new AppError(413, 'TOO_LARGE');
  if (error.type === 'entity.parse.failed') return badRequest('INVALID_INPUT');
  return null;
};

export function errorHandler(error, _req, res, _next) {
  const known = toAppError(error);
  if (!known) console.error(error);
  const { status = 500, code = 'SERVER_ERROR', details = null } = known ?? {};
  res.status(status).json({ success: false, data: null, error: { code, details } });
}
