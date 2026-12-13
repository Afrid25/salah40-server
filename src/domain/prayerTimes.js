import { CalculationMethod, Coordinates, Madhab, PrayerTimes } from 'adhan';

/** A slot opens this long before its prayer starts, for clocks that run a little behind. */
export const TOLERANCE_MS = 2 * 60 * 1000;
export const TIMES = ['fajr', 'sunrise', 'dhuhr', 'asr', 'maghrib', 'isha'];
const START_OF = { FAJR: 'fajr', DHUHR: 'dhuhr', ASR: 'asr', MAGHRIB: 'maghrib', ISHA: 'isha' };
const MAX_CACHED = 500;
const cache = new Map();

const params = () => {
  const p = CalculationMethod.Karachi();
  p.madhab = Madhab.Hanafi;
  return p;
};

const clock = (timeZone) => new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/**
 * The day's start times at `location`. `date` is a calendar day (YYYY-MM-DD) where the mosque is;
 * each time comes as the instant (`at`) and as HH:mm on the clock in `timeZone`.
 */
export function prayerTimes(date, { lat, lng }, timeZone) {
  const key = `${lat},${lng},${timeZone},${date}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const [y, m, d] = date.split('-').map(Number);
  const raw = new PrayerTimes(new Coordinates(lat, lng), new Date(y, m - 1, d), params()); // adhan reads only the day
  const format = clock(timeZone);
  const at = Object.fromEntries(TIMES.map((name) => [name, raw[name]]));
  const times = Object.freeze({ ...Object.fromEntries(TIMES.map((name) => [name, format.format(at[name])])), at });
  if (cache.size >= MAX_CACHED) cache.clear();
  cache.set(key, times);
  return times;
}

/** When `prayer` (FAJR…ISHA) starts on `date`. */
export const startOf = (date, prayer, location, timeZone) => {
  const times = prayerTimes(date, location, timeZone);
  const name = START_OF[prayer];
  return { at: times.at[name], time: times[name] };
};

/** Earlier days are open; later days are not; today's prayer opens at its start, less the tolerance. */
export function isOpen({ date, prayer, today, now, location, timeZone }) {
  if (date < today) return true;
  if (date > today) return false;
  return now.getTime() >= startOf(date, prayer, location, timeZone).at.getTime() - TOLERANCE_MS;
}
