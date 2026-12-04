// Document type field definitions and the JSON schemas built from them.

export const FIELD_TYPES = ['text', 'number', 'integer', 'date', 'boolean', 'currency', 'list'];
const KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;

export function toFieldKey(label) {
  const key = String(label || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/^(\d)/, 'f_$1')
    .slice(0, 64);
  return key || 'field';
}

// Validates and normalises a list of field definitions. Returns { fields } or { error }.
export function normalizeFields(input) {
  if (!Array.isArray(input)) return { error: 'fields must be an array' };
  if (input.length > 100) return { error: 'a document type can have at most 100 fields' };
  const seen = new Set();
  const fields = [];
  for (const [i, raw] of input.entries()) {
    if (!raw || typeof raw !== 'object') return { error: `field ${i + 1} is not an object` };
    const label = String(raw.label ?? raw.key ?? '').trim().slice(0, 120);
    const key = raw.key ? String(raw.key).trim() : toFieldKey(label);
    if (!KEY_RE.test(key)) return { error: `field key "${key}" must be lowercase letters, digits and underscores, starting with a letter` };
    if (seen.has(key)) return { error: `duplicate field key "${key}"` };
    seen.add(key);
    const type = FIELD_TYPES.includes(raw.type) ? raw.type : 'text';
    fields.push({
      key,
      label: label || key,
      type,
      required: Boolean(raw.required),
      description: String(raw.description ?? '').trim().slice(0, 1000),
    });
  }
  return { fields };
}

function valueSchema(type) {
  switch (type) {
    case 'number':
    case 'currency':
      return { type: 'number' };
    case 'integer':
      return { type: 'integer' };
    case 'boolean':
      return { type: 'boolean' };
    case 'date':
      return { type: 'string', description: 'ISO 8601 date, YYYY-MM-DD' };
    case 'list':
      return { type: 'array', items: { type: 'string' } };
    default:
      return { type: 'string' };
  }
}

// JSON schema for extraction output. Every field is present and nullable so the
// model can say "not on the document" instead of inventing a value.
export function extractionSchema(fields) {
  const properties = {};
  for (const f of fields) {
    properties[f.key] = { anyOf: [valueSchema(f.type), { type: 'null' }] };
    const desc = [f.label, f.description].filter(Boolean).join(': ');
    if (desc) properties[f.key].description = desc;
  }
  return {
    type: 'object',
    properties: {
      fields: { type: 'object', properties, required: fields.map((f) => f.key), additionalProperties: false },
      confidence: { type: 'number', description: 'Overall confidence from 0 to 1 that the extracted values are correct.' },
      uncertain_fields: { type: 'array', items: { type: 'string' }, description: 'Keys of fields whose value is unclear or guessed.' },
      notes: { type: 'string' },
    },
    required: ['fields', 'confidence', 'uncertain_fields', 'notes'],
    additionalProperties: false,
  };
}

export const UNMATCHED = 'UNMATCHED';

export function classificationSchema(typeNames) {
  return {
    type: 'object',
    properties: {
      document_type: { type: 'string', enum: [...typeNames, UNMATCHED] },
      confidence: { type: 'number', description: 'Confidence from 0 to 1 in the chosen document type.' },
      reason: { type: 'string', description: 'One or two sentences on what in the document decided it.' },
    },
    required: ['document_type', 'confidence', 'reason'],
    additionalProperties: false,
  };
}

export const suggestTypeSchema = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'Short document type name, e.g. "Bill of Lading".' },
    description: { type: 'string', description: 'How to recognise this kind of document.' },
    fields: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          key: { type: 'string', description: 'snake_case key' },
          type: { type: 'string', enum: FIELD_TYPES },
          required: { type: 'boolean' },
          description: { type: 'string' },
        },
        required: ['label', 'key', 'type', 'required', 'description'],
        additionalProperties: false,
      },
    },
  },
  required: ['name', 'description', 'fields'],
  additionalProperties: false,
};

// Coerces extracted values to their declared types and lists missing required fields.
export function cleanExtracted(fields, data) {
  const out = {};
  const missing = [];
  for (const f of fields) {
    let v = data?.[f.key];
    if (v === undefined || v === '') v = null;
    if (v !== null) {
      if (['number', 'currency', 'integer'].includes(f.type) && typeof v === 'string') {
        const n = Number(v.replace(/[^0-9.\-]/g, ''));
        v = Number.isFinite(n) ? (f.type === 'integer' ? Math.round(n) : n) : null;
      } else if (f.type === 'boolean' && typeof v === 'string') {
        v = /^(true|yes|y|1)$/i.test(v.trim());
      } else if (f.type === 'list' && !Array.isArray(v)) {
        v = String(v).split(/\n|;/).map((s) => s.trim()).filter(Boolean);
      } else if (['text', 'date'].includes(f.type) && typeof v !== 'string') {
        v = String(v);
      }
    }
    out[f.key] = v;
    if (f.required && (v === null || (Array.isArray(v) && v.length === 0))) missing.push(f.key);
  }
  return { data: out, missing };
}
