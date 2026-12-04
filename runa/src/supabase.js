// Supabase clients: a service-role client for server work, and per-request
// clients that carry the user's JWT so Row Level Security applies.

import { createClient } from '@supabase/supabase-js';

const AUTH_OPTS = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false };

export function createAdminClient(config) {
  const { url, serviceRoleKey } = config.supabase;
  if (!url || !serviceRoleKey) return null;
  return createClient(url, serviceRoleKey, { auth: AUTH_OPTS });
}

export function createUserClient(config, accessToken) {
  const { url, anonKey } = config.supabase;
  return createClient(url, anonKey, {
    auth: AUTH_OPTS,
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
}

export class HttpError extends Error {
  constructor(status, message, detail) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

// Unwraps a Supabase result, turning database errors into HTTP errors.
export function must({ data, error }, { notFound = 'Not found' } = {}) {
  if (error) {
    if (error.code === 'PGRST116') throw new HttpError(404, notFound);
    if (error.code === '23505') throw new HttpError(409, 'That already exists.', error.message);
    if (error.code === '23514' || error.code === '23503' || error.code === '22P02') throw new HttpError(400, 'Invalid reference or value.', error.message);
    if (error.code === '42501') throw new HttpError(403, 'You do not have access to that.');
    const err = new HttpError(500, 'Database error.', error.message);
    err.cause = error;
    throw err;
  }
  return data;
}
