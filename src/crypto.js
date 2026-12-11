import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';

export const sha256 = (text) => createHash('sha256').update(text).digest('hex');
export const randomToken = () => randomBytes(32).toString('base64url');

// No 0/O or 1/I/L, so codes can be read aloud.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const readableCode = (length) => Array.from({ length }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

export const hashPassword = (password) => hash(password); // Argon2id by default
let dummy;
/** Takes the same time whether or not the account exists. */
export async function checkPassword(storedHash, password) {
  dummy ??= await hash(randomToken());
  const ok = await verify(storedHash ?? dummy, password);
  return Boolean(storedHash) && ok;
}

export function encrypt(text, keyHex) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv);
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

export function decrypt(encoded, keyHex) {
  const raw = Buffer.from(encoded, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}
