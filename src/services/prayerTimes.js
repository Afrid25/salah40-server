import { isOpen, prayerTimes, startOf } from '../domain/prayerTimes.js';
import { todayIn } from '../domain/dates.js';
import { unprocessable } from '../errors.js';
import { Setting } from '../models/index.js';
import { audit } from './audit.js';

const LOCATION = 'prayerLocation';

/** The Admin's location if they set one, otherwise PRAYER_LAT/PRAYER_LNG. Null outside production when neither is set. */
export async function prayerLocation(config) {
  const saved = await Setting.findById(LOCATION).lean();
  if (saved) return { ...saved.value, source: 'ADMIN' };
  if (config.PRAYER_LAT === undefined || config.PRAYER_LNG === undefined) return null;
  return { lat: config.PRAYER_LAT, lng: config.PRAYER_LNG, source: 'ENV' };
}

/** The day's times, or null without a location. */
export async function timesOn(date, config) {
  const location = await prayerLocation(config);
  return location && prayerTimes(date, location, config.TIME_ZONE);
}

/** Refuses a slot whose prayer has not started yet. Without a location (never in production) nothing is locked. */
export async function assertStarted({ date, prayer }, config, now = new Date()) {
  const location = await prayerLocation(config);
  if (!location) return;
  const today = todayIn(config.TIME_ZONE, now);
  if (isOpen({ date, prayer, today, now, location, timeZone: config.TIME_ZONE })) return;
  const start = startOf(date, prayer, location, config.TIME_ZONE);
  throw unprocessable('PRAYER_NOT_STARTED', { date, prayer, startsAt: start.time, startsAtIso: start.at.toISOString() });
}

export async function setPrayerLocation(admin, { lat, lng }, config) {
  const before = await prayerLocation(config);
  await Setting.findByIdAndUpdate(LOCATION, { value: { lat, lng }, updatedBy: admin._id }, { upsert: true });
  await audit(admin, 'PRAYER_LOCATION_CHANGED', { targetId: LOCATION, details: { from: before && { lat: before.lat, lng: before.lng }, to: { lat, lng } } });
}
