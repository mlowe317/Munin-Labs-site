import { createFakeSupabase } from './fake-supabase.js';

export const COMPANY = '11111111-1111-4111-8111-111111111111';
export const USE_CASE = '22222222-2222-4222-8222-222222222222';
export const INVOICE = '33333333-3333-4333-8333-333333333333';
export const RECEIPT = '44444444-4444-4444-8444-444444444444';
export const DOC = '55555555-5555-4555-8555-555555555555';

export const PDF_BYTES = Buffer.from('%PDF-1.7\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF');

export const quietLogger = { info() {}, warn() {}, error() {} };

export function seedDb({ threshold = 0.8, webhookUrl = null } = {}) {
  const db = createFakeSupabase({
    use_cases: [{
      id: USE_CASE, company_id: COMPANY, name: 'Supplier invoices', description: 'Invoices and receipts from suppliers',
      instructions: 'Dates are day/month/year.', llm_model: 'claude-opus-5-5', confidence_threshold: threshold,
      docai_processor_id: null, webhook_url: webhookUrl, archived: false,
    }],
    use_case_secrets: [{ use_case_id: USE_CASE, company_id: COMPANY, webhook_secret: 'whsec_test' }],
    document_types: [
      { id: INVOICE, use_case_id: USE_CASE, company_id: COMPANY, name: 'Invoice', description: 'A bill from a supplier', fields: [
        { key: 'invoice_number', label: 'Invoice number', type: 'text', required: true, description: '' },
        { key: 'total', label: 'Total', type: 'currency', required: true, description: '' },
        { key: 'issue_date', label: 'Issue date', type: 'date', required: false, description: '' },
      ] },
      { id: RECEIPT, use_case_id: USE_CASE, company_id: COMPANY, name: 'Receipt', description: 'Proof of payment', fields: [] },
    ],
    training_examples: [],
    documents: [{
      id: DOC, company_id: COMPANY, use_case_id: USE_CASE, document_type_id: null, filename: 'inv.pdf', mime_type: 'application/pdf',
      size_bytes: PDF_BYTES.length, storage_path: `${COMPANY}/${USE_CASE}/${DOC}/inv.pdf`, source: 'upload', status: 'uploaded',
      ocr_text: null, created_at: '2026-12-01T00:00:00.000Z',
    }],
    extraction_runs: [],
    webhook_deliveries: [],
    api_keys: [],
    company_members: [],
  });
  db.files.set(`${COMPANY}/${USE_CASE}/${DOC}/inv.pdf`, PDF_BYTES);
  return db;
}

// A fake Document AI that returns fixed text.
export function fakeDocAI(text = 'INVOICE No. INV-42\nTotal: $1,234.50\nDate: 03/04/2026') {
  const calls = [];
  return { configured: true, calls, async process(args) { calls.push(args); return { text, pageCount: 1, entities: [] }; } };
}

// A fake LLM with scripted answers.
export function fakeLlm({ type = 'Invoice', classConfidence = 0.95, data = { invoice_number: 'INV-42', total: 1234.5, issue_date: '2026-04-03' }, extractConfidence = 0.93, uncertain = [] } = {}) {
  const calls = [];
  return {
    calls,
    async classify(args) {
      calls.push(['classify', args]);
      const t = args.types.find((x) => x.name === type) || null;
      return { documentType: t, confidence: classConfidence, reason: 'Has an invoice number and total.', model: 'claude-opus-5-5' };
    },
    async extract(args) {
      calls.push(['extract', args]);
      return { data, confidence: extractConfidence, uncertain, notes: '', model: 'claude-opus-5-5' };
    },
    async suggestType() {
      return { name: 'Credit note', description: 'Negative invoice', fields: [{ label: 'Credit number', key: 'credit_number', type: 'text', required: true, description: '' }] };
    },
  };
}
