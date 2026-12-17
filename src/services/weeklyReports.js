import { WeeklyReport } from '../models/index.js';
import { REPORTS_SHOWN } from '../domain/weeklyReports.js';
import { notFound } from '../errors.js';
import { audit } from './audit.js';

const sorted = { startDate: -1, createdAt: -1 };

/** The Admin sees drafts too; a mentor sees only what was published. */
export const list = (user) => WeeklyReport.find(user.role === 'ADMIN' ? {} : { status: 'published' }).sort(sorted).limit(REPORTS_SHOWN).lean();

export async function get(user, id) {
  const report = await WeeklyReport.findOne({ _id: id, ...(user.role === 'ADMIN' ? {} : { status: 'published' }) }).lean();
  if (!report) throw notFound();
  return report;
}

export async function create(admin, fields) {
  const report = await WeeklyReport.create({ ...fields, createdBy: admin._id });
  await audit(admin, 'WEEKLY_REPORT_SAVED', { targetId: report.id });
  return report;
}

export async function update(admin, id, fields) {
  const report = await WeeklyReport.findById(id);
  if (!report) throw notFound();
  report.set(fields);
  await report.save();
  await audit(admin, report.status === 'published' ? 'WEEKLY_REPORT_PUBLISHED' : 'WEEKLY_REPORT_SAVED', { targetId: report.id });
  return report;
}

export async function remove(admin, id) {
  const report = await WeeklyReport.findByIdAndDelete(id);
  if (!report) throw notFound();
  await audit(admin, 'WEEKLY_REPORT_DELETED', { targetId: report.id });
}
