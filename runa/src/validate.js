// Small input validators for the app API. Each returns a clean object or throws HttpError(400).

import { HttpError } from './supabase.js';
import { MODELS } from './config.js';
import { normalizeFields } from './fields.js';

function str(v, { max, min = 0, name }) {
  const s = typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
  if (s.length < min) throw new HttpError(400, `${name} is required.`);
  if (s.length > max) throw new HttpError(400, `${name} must be at most ${max} characters.`);
  return s;
}

export function companyInput(body) {
  return { name: str(body?.name, { name: 'Company name', min: 1, max: 120 }) };
}

export function inviteInput(body) {
  const email = str(body?.email, { name: 'Email', min: 3, max: 254 }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Enter a valid email address.');
  const role = ['admin', 'member'].includes(body?.role) ? body.role : 'member';
  return { email, role };
}

// Partial for updates: only keys present in body are returned.
export function useCaseInput(body, { partial = false } = {}) {
  const out = {};
  const has = (k) => body && Object.prototype.hasOwnProperty.call(body, k);
  if (!partial || has('name')) out.name = str(body?.name, { name: 'Name', min: 1, max: 120 });
  if (has('description')) out.description = str(body.description, { name: 'Description', max: 2000 });
  if (has('instructions')) out.instructions = str(body.instructions, { name: 'Instructions', max: 8000 });
  if (has('llm_model')) {
    if (!MODELS.includes(body.llm_model)) throw new HttpError(400, `Model must be one of ${MODELS.join(', ')}.`);
    out.llm_model = body.llm_model;
  }
  if (has('confidence_threshold')) {
    const n = Number(body.confidence_threshold);
    if (!Number.isFinite(n) || n < 0 || n > 1) throw new HttpError(400, 'Confidence threshold must be between 0 and 1.');
    out.confidence_threshold = n;
  }
  if (has('docai_processor_id')) {
    const p = str(body.docai_processor_id, { name: 'Document AI processor', max: 64 });
    if (p && !/^[A-Za-z0-9_-]+$/.test(p)) throw new HttpError(400, 'Document AI processor ID may only contain letters, digits, - and _.');
    out.docai_processor_id = p || null;
  }
  if (has('webhook_url')) {
    const u = str(body.webhook_url, { name: 'Webhook URL', max: 2000 });
    if (u && !u.startsWith('https://')) throw new HttpError(400, 'Webhook URL must start with https://');
    out.webhook_url = u || null;
  }
  if (has('archived')) out.archived = Boolean(body.archived);
  return out;
}

export function documentTypeInput(body, { partial = false } = {}) {
  const out = {};
  const has = (k) => body && Object.prototype.hasOwnProperty.call(body, k);
  if (!partial || has('name')) out.name = str(body?.name, { name: 'Type name', min: 1, max: 80 });
  if (has('description')) out.description = str(body.description, { name: 'Description', max: 2000 });
  if (!partial || has('fields')) {
    const { fields, error } = normalizeFields(body?.fields ?? []);
    if (error) throw new HttpError(400, error);
    out.fields = fields;
  }
  return out;
}

const SAFE_NAME_RE = /[^A-Za-z0-9._-]+/g;
export function safeFilename(name) {
  const base = String(name || 'document').split(/[\\/]/).pop().replace(SAFE_NAME_RE, '_').replace(/^\.+/, '');
  return (base || 'document').slice(-120);
}
