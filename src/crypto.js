import { createHash, randomBytes, randomInt } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';

export const sha256 = (text) => createHash('sha256').update(text).digest('hex');

// No 0/O or 1/I/L, so codes can be read aloud.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const readableCode = (length) => Array.from({ length }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

export const hashPassword = (password) => hash(password); // Argon2id by default
let dummy;
/** Takes the same time whether or not the account exists. */
export async function checkPassword(storedHash, password) {
  dummy ??= await hash(randomBytes(32).toString('base64url'));
  const ok = await verify(storedHash ?? dummy, password);
  return Boolean(storedHash) && ok;
}
