// API keys: shown once, stored as a SHA-256 hash.

import crypto from 'node:crypto';

export const KEY_PREFIX = 'runa_';

export function generateApiKey() {
  const key = KEY_PREFIX + crypto.randomBytes(32).toString('base64url');
  return { key, prefix: key.slice(0, KEY_PREFIX.length + 6), hash: hashApiKey(key) };
}

export function hashApiKey(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex');
}

export function looksLikeApiKey(value) {
  return typeof value === 'string' && value.startsWith(KEY_PREFIX) && value.length >= 40 && value.length <= 80;
}
