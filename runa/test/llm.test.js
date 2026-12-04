import test from 'node:test';
import assert from 'node:assert/strict';
import { buildClassifySystem, createLlm, documentContent, LlmError } from '../src/llm.js';

const useCase = { name: 'Invoices', description: '', instructions: 'Dates are D/M/Y.', llm_model: 'claude-opus-5-5' };
const types = [
  { id: 't1', name: 'Invoice', description: 'A bill', fields: [{ key: 'total', label: 'Total', type: 'currency', required: true }] },
  { id: 't2', name: 'Receipt', description: 'Proof of payment', fields: [] },
];

function fakeClient(reply, stop = 'end_turn') {
  const calls = { beta: [], plain: [] };
  const respond = (params) => ({ model: params.model, stop_reason: stop, stop_details: null, content: [{ type: 'text', text: JSON.stringify(reply) }], usage: {} });
  return {
    calls,
    beta: { messages: { create: async (p) => { calls.beta.push(p); return respond(p); } } },
    messages: { create: async (p) => { calls.plain.push(p); return respond(p); } },
  };
}

const config = { llm: { effort: 'medium' } };

test('classify sends a cached system prompt, a JSON schema and refusal fallbacks', async () => {
  const client = fakeClient({ document_type: 'Invoice', confidence: 0.91, reason: 'Has a total.' });
  const llm = createLlm(config, { client });
  const r = await llm.classify({ useCase, types, examples: [{ document_type_id: 't1', text_excerpt: 'INVOICE 1' }], document: { text: 'INVOICE 99' } });
  assert.equal(r.documentType.id, 't1');
  assert.equal(r.confidence, 0.91);
  const p = client.calls.beta[0];
  assert.equal(p.model, 'claude-opus-5-5');
  assert.equal(p.fallbacks, 'default');
  assert.deepEqual(p.betas, ['server-side-fallback-2026-07-01']);
  assert.equal(p.output_config.effort, 'medium');
  assert.equal(p.output_config.format.type, 'json_schema');
  assert.deepEqual(p.output_config.format.schema.properties.document_type.enum, ['Invoice', 'Receipt', 'UNMATCHED']);
  assert.equal(p.system[0].cache_control.type, 'ephemeral');
  assert.match(p.system[0].text, /INVOICE 1/);
  assert.match(p.system[0].text, /Dates are D\/M\/Y/);
  assert.match(p.messages[0].content[0].text, /INVOICE 99/);
  assert.equal(p.thinking, undefined);
});

test('UNMATCHED maps to no type; Haiku goes to the plain endpoint', async () => {
  const client = fakeClient({ document_type: 'UNMATCHED', confidence: 0.7, reason: 'A menu.' });
  const llm = createLlm(config, { client });
  const r = await llm.classify({ useCase: { ...useCase, llm_model: 'claude-haiku-5-5' }, types, examples: [], document: { text: 'Soup of the day' } });
  assert.equal(r.documentType, null);
  assert.equal(client.calls.plain.length, 1);
  assert.equal(client.calls.plain[0].fallbacks, undefined);
});

test('refusals and truncation become LlmErrors', async () => {
  const llm = createLlm(config, { client: fakeClient({}, 'refusal') });
  await assert.rejects(llm.extract({ useCase, type: types[0], examples: [], document: { text: 'x' } }), (e) => e instanceof LlmError && e.code === 'refusal');
  const llm2 = createLlm(config, { client: fakeClient({}, 'max_tokens') });
  await assert.rejects(llm2.classify({ useCase, types, examples: [], document: { text: 'x' } }), (e) => e.code === 'max_tokens');
});

test('no types means unmatched without calling Claude', async () => {
  const client = fakeClient({});
  const r = await createLlm(config, { client }).classify({ useCase, types: [], examples: [], document: { text: 'x' } });
  assert.equal(r.documentType, null);
  assert.equal(client.calls.beta.length + client.calls.plain.length, 0);
});

test('documentContent sends files when there is no OCR text', () => {
  assert.equal(documentContent({ file: { content: Buffer.from('%PDF'), mimeType: 'application/pdf' } })[0].type, 'document');
  assert.equal(documentContent({ file: { content: Buffer.from('x'), mimeType: 'image/png' } })[0].type, 'image');
  assert.throws(() => documentContent({ file: { content: Buffer.from('x'), mimeType: 'image/tiff' } }), /Document AI/);
  assert.match(documentContent({ text: 'hi', entities: [{ type: 'total', value: '5', confidence: 0.9 }] })[0].text, /total: 5 \(0\.90\)/);
});

test('classification prompt includes descriptions and fields of every type', () => {
  const s = buildClassifySystem({ useCase, types, examples: [] });
  assert.match(s, /"Invoice": A bill/);
  assert.match(s, /total \(currency, required\)/);
  assert.match(s, /UNMATCHED/);
});
