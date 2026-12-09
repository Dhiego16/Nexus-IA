// Hash de PIN com scrypt (Node crypto, sem dependência externa).
// Formato guardado em `credentials/{userId}`: { salt, hash, algo: 'scrypt' }.
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export interface PinHash {
  salt: string;
  hash: string;
  algo: 'scrypt';
}

const KEY_LEN = 64;

export function hashPin(pin: string): PinHash {
  const salt = randomBytes(16);
  const hash = scryptSync(pin, salt, KEY_LEN, { N: 16384, r: 8, p: 1 });
  return { salt: salt.toString('hex'), hash: hash.toString('hex'), algo: 'scrypt' };
}

export function verifyPin(pin: string, cred: { salt: string; hash: string }): boolean {
  try {
    const salt = Buffer.from(cred.salt, 'hex');
    const expected = Buffer.from(cred.hash, 'hex');
    if (salt.length !== 16 || expected.length === 0) return false;
    const actual = scryptSync(pin, salt, expected.length, { N: 16384, r: 8, p: 1 });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}
