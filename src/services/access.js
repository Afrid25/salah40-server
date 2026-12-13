import { APIError, getOAuthState } from 'better-auth/api';
import { MentorAuthorization, Participant, User } from '../models/index.js';
import { audit } from './audit.js';

const HOUR = 3_600_000;
const SESSION_HOURS = { ADMIN: 12, MENTOR: 24 * 7, PARTICIPANT: 24 * 14 };
const GOOGLE = '/callback/:id';
const EMAIL = '/sign-in/email';
const USERNAME = '/sign-in/username';

/**
 * Checked at sign-in and on every request. An Admin must still be listed in ADMIN_EMAILS. A mentor
 * needs the Admin's authorization, and a session no older than it. Without a session, says whether
 * the account itself may be used. A child may sign in unless archived: their login's status may still
 * say SUSPENDED from a consent withdrawal, which no longer counts (BR-62).
 */
export async function mayUse(user, config, session = null) {
  if (user.role === 'PARTICIPANT' && user.participantId) return Boolean(await Participant.exists({ _id: user.participantId, archivedAt: null }));
  if (user.status !== 'ACTIVE') return false;
  if (user.role === 'ADMIN') return config.ADMIN_EMAILS.includes(user.email);
  if (user.role !== 'MENTOR') return true;
  const authorized = await MentorAuthorization.findOne({ userId: user._id, email: user.email, status: 'AUTHORIZED' });
  if (!authorized) return false;
  return !session || new Date(session.createdAt) >= authorized.authorizedAt;
}

/** Children enter by username only; everyone else by Google or email, never by username. */
function isRightDoor(user, path, portal) {
  if (user.role === 'PARTICIPANT') return path === USERNAME;
  return [GOOGLE, EMAIL].includes(path) && (user.role === 'ADMIN') === (portal === 'admin');
}

/** Which page they came from. Sent by the browser, so it is tidiness and not security. */
async function portalOf(ctx) {
  if (ctx?.path === GOOGLE) return (await getOAuthState())?.portal;
  return ctx?.headers?.get('x-portal');
}

/** BetterAuth runs this before saving any session, and may run it twice. */
export const sessionGate = (config) => async (session, ctx) => {
  const user = await User.findById(session.userId);
  if (!user) throw new APIError('FORBIDDEN', { code: 'NOT_AUTHORIZED' });
  const reason = isRightDoor(user, ctx?.path, await portalOf(ctx)) ? 'ACCESS_ENDED' : 'WRONG_PORTAL';
  if (reason === 'WRONG_PORTAL' || !await mayUse(user, config)) {
    await audit(user, 'SIGN_IN_REFUSED', { outcome: 'REFUSED', targetId: user.id, details: { code: reason } });
    throw new APIError('FORBIDDEN', { code: reason });
  }
  return { data: { expiresAt: new Date(Date.now() + SESSION_HOURS[user.role] * HOUR) } };
};

/** An unknown Google account never reaches the gate, so it is logged from here, without the address. */
export async function auditUnknownGoogle(ctx) {
  if (ctx.path !== GOOGLE) return;
  const location = ctx.context.returned?.headers?.get?.('location') ?? '';
  if (/[?&]error=(signup_disabled|account_not_linked)\b/.test(location)) {
    await audit(null, 'SIGN_IN_REFUSED', { outcome: 'REFUSED', details: { code: 'NOT_AUTHORIZED' } });
  }
}
