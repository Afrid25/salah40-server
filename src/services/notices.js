import { Notice } from '../models/index.js';
import { NOTICES_SHOWN } from '../domain/funds.js';
import { forbidden, notFound } from '../errors.js';
import { audit } from './audit.js';

/** What everyone signed in sees: pinned first, then newest, and nothing past its last day. */
export const current = (today) => Notice.find({ $or: [{ expiresOn: null }, { expiresOn: { $exists: false } }, { expiresOn: { $gte: today } }] })
  .sort({ isPinned: -1, createdAt: -1 }).limit(NOTICES_SHOWN).select('title body expiresOn isPinned createdAt').lean();

/** The Admin's own list, expired ones included, so they can be changed or removed. */
export const all = (today) => Notice.find().sort({ isPinned: -1, createdAt: -1 }).limit(100).lean()
  .then((rows) => rows.map((n) => ({ ...n, isExpired: Boolean(n.expiresOn) && n.expiresOn < today })));

export async function create(admin, fields) {
  const notice = await Notice.create({ ...fields, createdBy: admin._id });
  await audit(admin, 'NOTICE_POSTED', { targetId: notice.id });
  return notice;
}

async function own(admin, id) {
  const notice = await Notice.findById(id);
  if (!notice) throw notFound();
  if (!notice.createdBy.equals(admin._id)) throw forbidden('NOT_YOUR_NOTICE');
  return notice;
}

export async function update(admin, id, fields) {
  const notice = await own(admin, id);
  notice.set(fields);
  await notice.save();
  await audit(admin, 'NOTICE_EDITED', { targetId: notice.id });
  return notice;
}

export async function remove(admin, id) {
  const notice = await own(admin, id);
  await notice.deleteOne();
  await audit(admin, 'NOTICE_DELETED', { targetId: notice.id });
}
