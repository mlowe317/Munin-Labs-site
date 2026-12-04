// Claude: document classification, field extraction and document type suggestions.
//
// Every call uses structured outputs (a JSON schema in output_config.format), so
// responses always parse. The system prompt holds the use case's stable context
// (types, fields, training examples) and is cached; the document goes last.

import Anthropic from '@anthropic-ai/sdk';
import { classificationSchema, extractionSchema, suggestTypeSchema, UNMATCHED } from './fields.js';

// Models that accept server-side refusal fallbacks ("default" routes by refusal category).
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5']);
const CLAUDE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

const CLASSIFY_EXCERPT = 1500;
const EXTRACT_EXCERPT = 4000;
const MAX_CLASSIFY_EXAMPLES_PER_TYPE = 3;
const MAX_EXTRACT_EXAMPLES = 5;

export class LlmError extends Error {
  constructor(message, { code, detail } = {}) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

function excerpt(text, n) {
  if (!text) return '';
  return text.length > n ? `${text.slice(0, n)}\n[... excerpt ends ...]` : text;
}

function describeFields(fields) {
  if (!fields.length) return '    (no fields defined)';
  return fields
    .map((f) => `    - ${f.key} (${f.type}${f.required ? ', required' : ''}): ${f.label}${f.description ? ` - ${f.description}` : ''}`)
    .join('\n');
}

// The document as message content: OCR text when we have it, otherwise the file itself.
export function documentContent({ text, entities, file }) {
  if (text) {
    let body = `<document_text>\n${text}\n</document_text>`;
    if (entities?.length) {
      const lines = entities.map((e) => `${e.type}: ${e.value}${e.confidence != null ? ` (${Number(e.confidence).toFixed(2)})` : ''}`);
      body += `\n<docai_entities>\n${lines.join('\n')}\n</docai_entities>`;
    }
    return [{ type: 'text', text: body }];
  }
  if (!file) throw new LlmError('No document text or file to analyse', { code: 'no_content' });
  const data = Buffer.from(file.content).toString('base64');
  if (file.mimeType === 'application/pdf') {
    return [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }];
  }
  if (CLAUDE_IMAGE_TYPES.has(file.mimeType)) {
    return [{ type: 'image', source: { type: 'base64', media_type: file.mimeType, data } }];
  }
  throw new LlmError(`${file.mimeType} files need Document AI for OCR; configure DOCAI_* to process them`, { code: 'unsupported_type' });
}

export function buildClassifySystem({ useCase, types, examples }) {
  const typeBlocks = types.map((t) => {
    const ex = examples.filter((e) => e.document_type_id === t.id && e.text_excerpt).slice(0, MAX_CLASSIFY_EXAMPLES_PER_TYPE);
    const exText = ex.length
      ? `\n  Confirmed examples of this type:\n${ex.map((e, i) => `  <example ${i + 1}>\n${excerpt(e.text_excerpt, CLASSIFY_EXCERPT)}\n  </example>`).join('\n')}`
      : '';
    return `- "${t.name}": ${t.description || '(no description)'}\n  Fields captured:\n${describeFields(t.fields)}${exText}`;
  });
  return [
    'You classify business documents for a document processing pipeline.',
    `Use case: ${useCase.name}${useCase.description ? ` - ${useCase.description}` : ''}`,
    useCase.instructions ? `Instructions from the team:\n${useCase.instructions}` : '',
    `Known document types:\n${typeBlocks.join('\n\n')}`,
    `Choose the one type the document is. If it is none of them, or you cannot tell, answer "${UNMATCHED}" - a person reviews unmatched documents, so do not force a match. Confidence is your probability, from 0 to 1, that the chosen type is right; be calibrated, because documents under the team's threshold go to human review.`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function buildExtractSystem({ useCase, type, examples }) {
  const ex = examples.filter((e) => e.document_type_id === type.id).slice(0, MAX_EXTRACT_EXAMPLES);
  const exText = ex.length
    ? `Confirmed extractions from earlier documents of this type (follow their conventions):\n${ex
        .map((e, i) => `<example ${i + 1}>\n${e.text_excerpt ? `<document_excerpt>\n${excerpt(e.text_excerpt, EXTRACT_EXCERPT)}\n</document_excerpt>\n` : ''}<expected_fields>${JSON.stringify(e.expected_fields)}</expected_fields>${e.notes ? `\n<notes>${e.notes}</notes>` : ''}\n</example ${i + 1}>`)
        .join('\n')}`
    : '';
  return [
    'You extract structured data from business documents.',
    `Use case: ${useCase.name}${useCase.description ? ` - ${useCase.description}` : ''}`,
    useCase.instructions ? `Instructions from the team:\n${useCase.instructions}` : '',
    `Document type: ${type.name}${type.description ? ` - ${type.description}` : ''}\nFields:\n${describeFields(type.fields)}`,
    exText,
    'Copy values exactly as they appear, normalising only dates (YYYY-MM-DD) and numbers (plain numbers, no currency symbols or thousands separators). Use null for anything the document does not contain; never guess. List the keys of any value you are unsure of in uncertain_fields.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function createLlm(config, { client } = {}) {
  let anthropic = client;
  const effort = config.llm.effort;

  function getClient() {
    if (!anthropic) anthropic = new Anthropic();
    return anthropic;
  }

  async function callJson({ model, system, content, schema, maxTokens = 16000 }) {
    const params = {
      model,
      max_tokens: maxTokens,
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content }],
      output_config: { effort, format: { type: 'json_schema', schema } },
    };
    let response;
    try {
      response = FALLBACK_MODELS.has(model)
        ? await getClient().beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
        : await getClient().messages.create(params);
    } catch (err) {
      if (err instanceof Anthropic.RateLimitError) throw new LlmError('Claude is rate limited; try again shortly', { code: 'rate_limited' });
      if (err instanceof Anthropic.AuthenticationError) throw new LlmError('Claude API credentials are missing or invalid', { code: 'auth' });
      if (err instanceof Anthropic.BadRequestError) throw new LlmError(`Claude rejected the request: ${err.message}`, { code: 'bad_request' });
      if (err instanceof Anthropic.APIError) throw new LlmError(`Claude API error ${err.status ?? ''}: ${err.message}`.trim(), { code: 'api_error' });
      throw err;
    }
    if (response.stop_reason === 'refusal') {
      throw new LlmError('Claude declined to process this document', { code: 'refusal', detail: response.stop_details ?? null });
    }
    if (response.stop_reason === 'max_tokens') {
      throw new LlmError('The response was cut off before it finished', { code: 'max_tokens' });
    }
    const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      throw new LlmError('Claude returned output that is not valid JSON', { code: 'parse' });
    }
    return { value, model: response.model, usage: response.usage };
  }

  return {
    async classify({ useCase, types, examples, document }) {
      if (!types.length) return { documentType: null, confidence: 0, reason: 'No document types are defined for this use case.', model: null };
      const { value, model, usage } = await callJson({
        model: useCase.llm_model,
        system: buildClassifySystem({ useCase, types, examples }),
        content: [...documentContent(document), { type: 'text', text: 'Classify this document.' }],
        schema: classificationSchema(types.map((t) => t.name)),
        maxTokens: 4000,
      });
      const match = value.document_type === UNMATCHED ? null : types.find((t) => t.name === value.document_type) || null;
      return { documentType: match, confidence: clamp01(value.confidence), reason: value.reason, model, usage };
    },

    async extract({ useCase, type, examples, document }) {
      if (!type.fields.length) return { data: {}, confidence: 1, uncertain: [], notes: '', model: null };
      const { value, model, usage } = await callJson({
        model: useCase.llm_model,
        system: buildExtractSystem({ useCase, type, examples }),
        content: [...documentContent(document), { type: 'text', text: `Extract the ${type.name} fields from this document.` }],
        schema: extractionSchema(type.fields),
      });
      return { data: value.fields, confidence: clamp01(value.confidence), uncertain: value.uncertain_fields || [], notes: value.notes || '', model, usage };
    },

    // Proposes a new document type (name, description, fields) from an unmatched document.
    async suggestType({ useCase, types, document }) {
      const system = [
        'You help a team define document types for a document processing pipeline.',
        `Use case: ${useCase.name}${useCase.description ? ` - ${useCase.description}` : ''}`,
        types.length ? `Existing types (propose something different): ${types.map((t) => t.name).join(', ')}` : '',
        'Look at the document and propose a document type for it: a short name, a description that tells this kind of document apart from others, and the fields worth extracting (snake_case keys, the most useful 5 to 25 fields, required only for values every such document has).',
      ]
        .filter(Boolean)
        .join('\n\n');
      const { value } = await callJson({
        model: useCase.llm_model,
        system,
        content: [...documentContent(document), { type: 'text', text: 'Propose a document type for this document.' }],
        schema: suggestTypeSchema,
      });
      return value;
    },
  };
}

function clamp01(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return 0;
  return Math.min(1, Math.max(0, x));
}
