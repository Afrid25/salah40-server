import { COOKIE } from '../middleware/index.js';

export const ok = (res, data = null, meta) => res.json({ success: true, data, error: null, ...(meta && { meta }) });

export function setSessionCookie(res, token, config) {
  res.cookie(COOKIE, token, { httpOnly: true, secure: config.NODE_ENV === 'production', sameSite: 'strict', path: '/', maxAge: 14 * 86_400_000 });
}
export const clearSessionCookie = (res) => res.clearCookie(COOKIE, { path: '/' });

const MAX_LIMIT = 100;
export function paging(query) {
  const limit = Math.min(Math.max(Number.parseInt(query.limit, 10) || 25, 1), MAX_LIMIT);
  const page = Math.max(Number.parseInt(query.page, 10) || 1, 1);
  return { limit, page, skip: (page - 1) * limit };
}
