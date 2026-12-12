import { fromNodeHeaders } from 'better-auth/node';
import mongoose from 'mongoose';
import { User } from '../models/index.js';
import { AppError, badRequest, forbidden, notFound, unauthorized } from '../errors.js';
import { sameSecret } from '../secrets.js';
import { mayUse } from '../services/access.js';
import { audit } from '../services/audit.js';
import { withinLimit } from '../services/rate.js';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

const PROXY_SECRET = 'x-proxy-secret';
const CLIENT_IP = 'x-client-ip';
const FORWARDED_FOR = 'x-forwarded-for'; // what BetterAuth reads

/**
 * In production everyone arrives through the website, which proves itself with a secret and passes on
 * the visitor's address. Anyone else could invent an address, so they are refused.
 */
export const fromWebsite = (secret) => (req, _res, next) => {
  if (secret) {
    if (!sameSecret(req.headers[PROXY_SECRET], secret)) throw forbidden('DIRECT_ACCESS');
    req.visitor = req.headers[CLIENT_IP];
    req.headers[FORWARDED_FOR] = req.visitor ?? '';
    delete req.headers[PROXY_SECRET];
  }
  next();
};

/** For routes that express.json does not read. */
export const bodyLimit = (bytes) => (req, _res, next) => {
  const isUnknown = req.headers['transfer-encoding'] !== undefined;
  if (isUnknown || Number(req.headers['content-length'] ?? 0) > bytes) throw new AppError(413, 'TOO_LARGE');
  next();
};

/** At most `max` requests from one address. */
export const limiter = (name, max, windowMs) => async (req, _res, next) => {
  if (!await withinLimit(`${name}|${req.visitor ?? req.ip}`, max, windowMs)) throw new AppError(429, 'TOO_MANY_REQUESTS');
  next();
};

/** Every change must come from the app's own page, so another site cannot act for someone. */
export const sameOrigin = (origin) => (req, _res, next) => {
  if (!SAFE.has(req.method) && req.get('origin') !== origin) throw forbidden('ORIGIN');
  next();
};

/** Who is asking, checked against the database every time so that revoking works at once. */
export const loadSession = (auth, config) => async (req, _res, next) => {
  const found = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
  const user = found && await User.findById(found.user.id);
  if (user && await mayUse(user, config, found.session)) {
    req.user = user;
    req.sessionId = found.session.id;
  }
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

const DATABASE_DOWN = new Set(['MongoNetworkError', 'MongoNetworkTimeoutError', 'MongoServerSelectionError', 'MongooseServerSelectionError', 'MongoPoolClearedError']);

const toAppError = (error) => {
  if (error instanceof AppError) return error;
  if (DATABASE_DOWN.has(error.name)) return new AppError(503, 'BUSY');
  if (error instanceof URIError) return badRequest('INVALID_INPUT');
  if (error.code === 11000) return new AppError(409, 'ALREADY_EXISTS');
  if (error.type === 'entity.too.large') return new AppError(413, 'TOO_LARGE');
  if (error.type === 'entity.parse.failed') return badRequest('INVALID_INPUT');
  return null;
};

/** Leaves out the message, which may quote a name, an email or what someone typed. */
function report(error, req) {
  const stack = error.stack?.split('\n').filter((line) => /^\s+at /.test(line)).slice(0, 8).map((line) => line.trim());
  console.error(JSON.stringify({ level: 'error', event: 'request', method: req.method, route: req.route?.path, name: error.name, code: error.code, stack }));
}

export function errorHandler(error, req, res, _next) {
  const known = toAppError(error);
  if (!known || known.code === 'BUSY') report(error, req);
  const { status = 500, code = 'SERVER_ERROR', details = null } = known ?? {};
  res.status(status).json({ success: false, data: null, error: { code, details } });
}
