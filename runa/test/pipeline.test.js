import test from 'node:test';
import assert from 'node:assert/strict';
import { createPipeline, decideStatus } from '../src/pipeline.js';
import { DOC, INVOICE, RECEIPT, USE_CASE, fakeDocAI, fakeLlm, quietLogger, seedDb } from './helpers/fixtures.js';

function setup(opts = {}, llmOpts = {}) {
  const db = seedDb(opts);
  const docai = opts.docai ?? fakeDocAI();
  const llm = fakeLlm(llmOpts);
  const deliveries = [];
  const webhooks = { async deliver(args) { deliveries.push(args); return { statusCode: 200 }; } };
  const pipeline = createPipeline({ db, bucket: 'documents', docai, llm, webhooks, logger: quietLogger });
  return { db, docai, llm, pipeline, deliveries };
}

const doc = (db) => db.tables.documents.find((d) => d.id === DOC);

test('decideStatus', () => {
  const base = { type: { id: 1 }, classConfidence: 0.9, extractConfidence: 0.9, missing: [], uncertain: [], threshold: 0.8 };
  assert.equal(decideStatus(base), 'processed');
  assert.equal(decideStatus({ ...base, type: null }), 'unmatched');
  assert.equal(decideStatus({ ...base, classConfidence: 0.5 }), 'needs_review');
  assert.equal(decideStatus({ ...base, extractConfidence: 0.79 }), 'needs_review');
  assert.equal(decideStatus({ ...base, missing: ['total'] }), 'needs_review');
  assert.equal(decideStatus({ ...base, uncertain: ['total'] }), 'needs_review');
});

test('a confident document is OCR\'d, classified, extracted and stored', async () => {
  const { db, docai, pipeline } = setup({ webhookUrl: 'https://hooks.example.com/x' });
  const { document } = await pipeline.process(DOC);
  assert.equal(document.status, 'processed');
  assert.equal(document.document_type_id, INVOICE);
  assert.deepEqual(document.extracted_data, { invoice_number: 'INV-42', total: 1234.5, issue_date: '2026-04-03' });
  assert.equal(document.confidence, 0.93);
  assert.equal(docai.calls[0].mimeType, 'application/pdf');
  assert.match(doc(db).ocr_text, /INV-42/);
  assert.equal(db.tables.extraction_runs.length, 1);
  assert.equal(db.tables.extraction_runs[0].kind, 'auto');
});

test('webhooks receive the public document shape', async () => {
  const { pipeline, deliveries } = setup({ webhookUrl: 'https://hooks.example.com/x' });
  await pipeline.process(DOC);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].event, 'document.processed');
  assert.equal(deliveries[0].document.document_type, 'Invoice');
  assert.equal(deliveries[0].document.data.total, 1234.5);
  assert.equal('ocr_text' in deliveries[0].document, false);
});

test('no match goes to the unmatched queue', async () => {
  const { pipeline, llm } = setup({}, { type: null, classConfidence: 0.6 });
  const { document } = await pipeline.process(DOC);
  assert.equal(document.status, 'unmatched');
  assert.equal(document.document_type_id, null);
  assert.equal(llm.calls.filter(([k]) => k === 'extract').length, 0);
});

test('low confidence or a missing required field needs review', async () => {
  let r = await setup({ threshold: 0.95 }).pipeline.process(DOC);
  assert.equal(r.document.status, 'needs_review');
  r = await setup({}, { data: { invoice_number: 'INV-42', total: null } }).pipeline.process(DOC);
  assert.equal(r.document.status, 'needs_review');
});

test('OCR text is reused on re-runs; a forced type skips classification', async () => {
  const { pipeline, docai, llm, db } = setup();
  await pipeline.process(DOC);
  await pipeline.process(DOC, { forceTypeId: RECEIPT, userId: 'u1' });
  assert.equal(docai.calls.length, 1);
  assert.equal(llm.calls.filter(([k]) => k === 'classify').length, 1);
  assert.equal(doc(db).document_type_id, RECEIPT);
  assert.equal(db.tables.extraction_runs.at(-1).kind, 'forced_type');
});

test('without Document AI, Claude gets the file itself', async () => {
  const { pipeline, llm } = setup({ docai: { configured: false, process: () => assert.fail('should not OCR') } });
  await pipeline.process(DOC);
  const [, args] = llm.calls[0];
  assert.ok(!args.document.text);
  assert.equal(args.document.file.mimeType, 'application/pdf');
});

test('a file that is not a PDF or image fails cleanly', async () => {
  const { pipeline, db, deliveries } = setup({ webhookUrl: 'https://hooks.example.com/x' });
  db.files.set(doc(db).storage_path, Buffer.from('MZ not a document'));
  await assert.rejects(pipeline.process(DOC), /not a PDF/);
  assert.equal(doc(db).status, 'failed');
  assert.equal(deliveries[0].event, 'document.failed');
});

test('LLM errors mark the document failed instead of throwing', async () => {
  const { pipeline, db, llm } = setup();
  llm.classify = async () => { throw new Error('Claude is rate limited'); };
  const r = await pipeline.process(DOC);
  assert.equal(r.document.status, 'failed');
  assert.match(doc(db).error, /rate limited/);
});

test('review stores the correction, records a run and adds a training example', async () => {
  const { pipeline, db } = setup();
  await pipeline.process(DOC);
  const r = await pipeline.review(DOC, { documentTypeId: INVOICE, data: { invoice_number: 'INV-43', total: '99.10' }, userId: 'u1', notes: 'total includes VAT' });
  assert.equal(r.document.status, 'reviewed');
  assert.deepEqual(r.document.extracted_data, { invoice_number: 'INV-43', total: 99.1, issue_date: null });
  assert.equal(db.tables.training_examples.length, 1);
  const ex = db.tables.training_examples[0];
  assert.equal(ex.document_type_id, INVOICE);
  assert.match(ex.text_excerpt, /INV-42/);
  assert.equal(ex.notes, 'total includes VAT');
  // Reviewing again updates the same example rather than adding another.
  await pipeline.review(DOC, { documentTypeId: INVOICE, data: { invoice_number: 'INV-44', total: 1 }, userId: 'u1' });
  assert.equal(db.tables.training_examples.length, 1);
  assert.equal(db.tables.training_examples[0].expected_fields.invoice_number, 'INV-44');
});

test('review can confirm "none of these types" and refuses foreign types', async () => {
  const { pipeline } = setup();
  const r = await pipeline.review(DOC, { documentTypeId: null, data: {}, userId: 'u1' });
  assert.equal(r.document.status, 'reviewed');
  assert.equal(r.document.document_type_id, null);
  await assert.rejects(pipeline.review(DOC, { documentTypeId: '99999999-9999-4999-8999-999999999999', userId: 'u1' }), /not part of this use case/);
});

test('training examples reach the model on the next document', async () => {
  const { pipeline, llm } = setup();
  await pipeline.process(DOC);
  await pipeline.review(DOC, { documentTypeId: INVOICE, data: { invoice_number: 'INV-42', total: 1 }, userId: 'u1' });
  await pipeline.process(DOC);
  const [, args] = llm.calls.filter(([k]) => k === 'classify').at(-1);
  assert.equal(args.examples.length, 1);
  assert.equal(args.useCase.id, USE_CASE);
});
