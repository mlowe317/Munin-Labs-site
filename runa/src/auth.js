// Request authentication: Supabase user sessions for the app, API keys for /v1.

import { createUserClient, HttpError } from './supabase.js';
import { hashApiKey, looksLikeApiKey } from './apikeys.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(v) {
  return typeof v === 'string' && UUID_RE.test(v);
}

function bearer(req) {
  const h = req.get('authorization') || '';
  return h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : '';
}

// Verifies the Supabase access token and attaches req.user and req.db (an RLS-scoped client).
export function requireUser({ config, admin, userClient }) {
  return async (req, res, next) => {
    const token = bearer(req);
    if (!token) throw new HttpError(401, 'Sign in required.');
    const { data, error } = await admin.auth.getUser(token);
    if (error || !data?.user) throw new HttpError(401, 'Your session has expired. Sign in again.');
    req.user = data.user;
    req.db = userClient ? userClient(token) : createUserClient(config, token);
    next();
  };
}

// Resolves the active company from the X-Company-Id header and the caller's role in it.
export function requireCompany({ admin }) {
  return async (req, res, next) => {
    const companyId = req.get('x-company-id');
    if (!isUuid(companyId)) throw new HttpError(400, 'Choose a company first.');
    const { data } = await admin
      .from('company_members')
      .select('role')
      .eq('company_id', companyId)
      .eq('user_id', req.user.id)
      .maybeSingle();
    if (!data) throw new HttpError(403, 'You are not a member of that company.');
    req.company = { id: companyId, role: data.role };
    next();
  };
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.company?.role)) throw new HttpError(403, `Only a company ${roles.join(' or ')} can do that.`);
    next();
  };
}

// API keys are scoped to one use case. Accepts "Authorization: Bearer runa_..." or "X-Api-Key".
export function requireApiKey({ admin }) {
  return async (req, res, next) => {
    const key = req.get('x-api-key') || bearer(req);
    if (!looksLikeApiKey(key)) throw new HttpError(401, 'Missing or malformed API key.');
    const { data: apiKey } = await admin
      .from('api_keys')
      .select('id, company_id, use_case_id, revoked_at')
      .eq('key_hash', hashApiKey(key))
      .maybeSingle();
    if (!apiKey || apiKey.revoked_at) throw new HttpError(401, 'Invalid or revoked API key.');
    const { data: useCase } = await admin.from('use_cases').select('*').eq('id', apiKey.use_case_id).single();
    if (!useCase || useCase.archived) throw new HttpError(403, 'This use case is archived.');
    req.apiKey = apiKey;
    req.useCase = useCase;
    // Best effort; never fail a request over it.
    admin.from('api_keys').update({ last_used_at: new Date().toISOString() }).eq('id', apiKey.id).then(() => {}, () => {});
    next();
  };
}
