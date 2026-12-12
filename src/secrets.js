import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (text) => createHash('sha256').update(String(text)).digest();

/** Takes as long whatever is given, so it cannot be guessed letter by letter. Nothing matches an unset secret. */
export const sameSecret = (given, secret) => Boolean(secret) && timingSafeEqual(digest(given), digest(secret));
