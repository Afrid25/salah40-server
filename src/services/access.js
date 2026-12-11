import { APIError, getOAuthState } from 'better-auth/api';
import { User, MentorAuthorization } from '../models/index.js';
import { audit } from './audit.js';

const HOUR = 3_600_000;
const SESSION_HOURS = { ADMIN: 12, MENTOR: 24 * 7, PARTICIPANT: 24 * 14 };
const GOOGLE = '/callback/:id';
const USERNAME = '/sign-in/username';

/**
 * Checked at sign-in and on every request. A mentor needs the Admin's authorization, and a
 * session no older than it. Without a session, says whether the account itself may be used.
 */
export async function mayUse(user, session = null) {
  if (user.status !== 'ACTIVE') return false;
  if (user.role !== 'MENTOR') return true;
  const authorized = await MentorAuthorization.findOne({ userId: user._id, email: user.email, status: 'AUTHORIZED' });
  if (!authorized) return false;
  return !session || new Date(session.createdAt) >= authorized.authorizedAt;
}

/** Why this sign-in must be refused, or null. The portal is sent by the browser: tidiness, not security. */
async function refusalOf(user, path, portal) {
  const isChild = user.role === 'PARTICIPANT';
  const isRightDoor = path === (isChild ? USERNAME : GOOGLE) && (isChild || (user.role === 'ADMIN') === (portal === 'admin'));
  if (!isRightDoor) return 'WRONG_PORTAL';
  return await mayUse(user) ? null : 'ACCESS_ENDED';
}

/** BetterAuth runs this before saving any session, and may run it twice. */
export async function sessionGate(session, ctx) {
  const user = await User.findById(session.userId);
  if (!user) throw new APIError('FORBIDDEN', { code: 'NOT_AUTHORIZED' });
  const portal = ctx?.path === GOOGLE ? (await getOAuthState())?.portal : undefined;
  const code = await refusalOf(user, ctx?.path, portal);
  if (code) {
    await audit(user, 'SIGN_IN_REFUSED', { outcome: 'REFUSED', targetId: user.id, details: { code } });
    throw new APIError('FORBIDDEN', { code });
  }
  return { data: { expiresAt: new Date(Date.now() + SESSION_HOURS[user.role] * HOUR) } };
}

/** An unknown Google account never reaches the gate, so it is logged from here, without the address. */
export async function auditUnknownGoogle(ctx) {
  if (ctx.path !== GOOGLE) return;
  const location = ctx.context.returned?.headers?.get?.('location') ?? '';
  if (/[?&]error=(signup_disabled|account_not_linked)\b/.test(location)) {
    await audit(null, 'SIGN_IN_REFUSED', { outcome: 'REFUSED', details: { code: 'NOT_AUTHORIZED' } });
  }
}
