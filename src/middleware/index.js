import { rateLimit } from 'express-rate-limit';
import mongoose from 'mongoose';
import { Session, User } from '../models/index.js';
import { sha256 } from '../crypto.js';
import { AppError, badRequest, forbidden, notFound, unauthorized } from '../errors.js';
import { mayUse, mfaState } from '../services/auth.js';
import { audit } from '../services/audit.js';

export const COOKIE = 's40_session';
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

export const limiter = (limit, windowMs) => rateLimit({
  limit, windowMs, standardHeaders: 'draft-8', legacyHeaders: false,
  handler: (_req, _res, next) => next(new AppError(429, 'TOO_MANY_REQUESTS')),
});

export async function loadSession(req, _res, next) {
  const token = req.cookies[COOKIE];
  if (!token) return next();
  const session = await Session.findOne({ tokenHash: sha256(token), expiresAt: { $gt: new Date() } });
  const user = session && await User.findById(session.userId);
  if (user && await mayUse(user)) Object.assign(req, { session, user });
  next();
}

/** Cookie-authenticated changes must carry the session's CSRF token. */
export function csrf(req, _res, next) {
  if (!SAFE.has(req.method) && req.session && req.get('x-csrf-token') !== req.session.csrf) throw forbidden('CSRF');
  next();
}

export function signedIn(req, _res, next) {
  if (!req.user) throw unauthorized();
  next();
}

/** Role check for a route. Any required second factor must be complete. */
export const allow = (...roles) => async (req, _res, next) => {
  if (!req.user) throw unauthorized();
  if (mfaState(req.user, req.session) !== 'DONE') throw forbidden('MFA_REQUIRED');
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
