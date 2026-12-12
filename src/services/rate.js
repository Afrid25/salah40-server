import { RateCount } from '../models/index.js';
import { sha256 } from '../crypto.js';

const DUPLICATE_KEY = 11000;

/** Counts a use of `name` and says whether it is still within the limit. In MongoDB, so every copy of the API shares it. */
export async function withinLimit(name, max, windowMs, now = new Date()) {
  const key = sha256(name); // addresses and emails are never stored
  const isRunning = { $gt: ['$expiresAt', now] };
  const count = () => RateCount.collection.findOneAndUpdate({ key }, [{ $set: {
    count: { $cond: [isRunning, { $add: ['$count', 1] }, 1] },
    expiresAt: { $cond: [isRunning, '$expiresAt', new Date(now.getTime() + windowMs)] },
  } }], { upsert: true, returnDocument: 'after' });
  const saved = await count().catch((error) => {
    if (error.code !== DUPLICATE_KEY) throw error; // two first uses at once
    return count();
  });
  return saved.count <= max;
}
