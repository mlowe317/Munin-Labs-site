import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { COMPANY, DOC, INVOICE, PDF_BYTES, USE_CASE, fakeDocAI, fakeLlm, quietLogger, seedDb } from './helpers/fixtures.js';

const ENV = { SUPABASE_URL: 'https://proj.supabase.co', SUPABASE_ANON_KEY: 'anon', SUPABASE_SERVICE_ROLE_KEY: 'service', SUPABASE_BUCKET: 'documents' };
const OWNER = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'owner@acme.test' };
const MEMBER = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'member@acme.test' };

async function start(t, { db = seedDb() } = {}) {
  db.users.set('owner-token', OWNER);
  db.users.set('member-token', MEMBER);
  db.tables.company_members.push(
    { company_id: COMPANY, user_id: OWNER.id, role: 'owner', email: OWNER.email },
    { company_id: COMPANY, user_id: MEMBER.id, role: 'member', email: MEMBER.email },
  );
  db.tables.companies = [{ id: COMPANY, name: 'Acme' }];
  const app = createApp({ env: ENV, logger: quietLogger, deps: { admin: db, userClient: () => db, docai: fakeDocAI(), llm: fakeLlm() } });
  const server = app.listen(0);
  t.after(() => server.close());
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { token, company = COMPANY, method = 'GET', body, headers = {} } = {}) =>
    fetch(base + path, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(company ? { 'x-company-id': company } : {}),
        ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    });
  return { db, base, call };
}

test('health, config and a CSP that allows the Supabase project', async (t) => {
  const { call } = await start(t);
  const health = await (await call('/api/health')).json();
  assert.equal(health.supabase, true);
  const res = await call('/api/config');
  assert.deepEqual(await res.json(), { supabaseUrl: ENV.SUPABASE_URL, supabaseAnonKey: 'anon', documentAi: true });
  assert.match(res.headers.get('content-security-policy'), /connect-src 'self' https:\/\/proj\.supabase\.co wss:\/\/proj\.supabase\.co/);
  const page = await call('/');
  assert.match(await page.text(), /<title>Runa<\/title>/);
});

test('the app API needs a session and a company the user belongs to', async (t) => {
  const { call } = await start(t);
  assert.equal((await call('/api/me')).status, 401);
  assert.equal((await call('/api/me', { token: 'bogus' })).status, 401);
  assert.equal((await call('/api/use-cases', { token: 'owner-token', company: null })).status, 400);
  assert.equal((await call('/api/use-cases', { token: 'owner-token', company: '99999999-9999-4999-8999-999999999999' })).status, 403);
  const res = await call('/api/use-cases', { token: 'member-token' });
  assert.equal(res.status, 200);
  const { use_cases: list } = await res.json();
  assert.equal(list[0].id, USE_CASE);
  assert.equal(list[0].counts.documents, 1);
});

test('upload, process and review through the app API', async (t) => {
  const { call, db } = await start(t);
  const res = await call(`/api/use-cases/${USE_CASE}/documents`, { token: 'member-token', method: 'POST', body: { filename: 'a/b/../Inv 7.pdf', mime_type: 'application/pdf', size_bytes: 100 } });
  assert.equal(res.status, 201);
  const { document, upload } = await res.json();
  assert.equal(upload.token, 'upload-token');
  assert.equal(upload.path, `${COMPANY}/${USE_CASE}/${document.id}/Inv_7.pdf`);
  db.files.set(upload.path, PDF_BYTES); // what the browser's direct upload would do

  const processed = await (await call(`/api/documents/${document.id}/process`, { token: 'member-token', method: 'POST', body: {} })).json();
  assert.equal(processed.document.status, 'processed');
  assert.equal(processed.document.document_type_name, 'Invoice');

  const reviewed = await (await call(`/api/documents/${document.id}/review`, { token: 'member-token', method: 'POST', body: { document_type_id: INVOICE, data: { invoice_number: 'X1', total: 5 } } })).json();
  assert.equal(reviewed.document.status, 'reviewed');
  assert.ok(reviewed.training_example.id);

  const detail = await (await call(`/api/documents/${document.id}`, { token: 'owner-token' })).json();
  assert.equal(detail.runs.length, 2);
  assert.match(detail.file_url, /^https:\/\/storage\.test\//);
});

test('uploads refuse unsupported types and oversized files', async (t) => {
  const { call } = await start(t);
  const post = (body) => call(`/api/use-cases/${USE_CASE}/documents`, { token: 'member-token', method: 'POST', body });
  assert.equal((await post({ filename: 'x.exe', mime_type: 'application/x-msdownload', size_bytes: 10 })).status, 400);
  assert.equal((await post({ filename: 'x.pdf', mime_type: 'application/pdf', size_bytes: 50 * 1024 * 1024 })).status, 400);
});

test('document types validate their fields', async (t) => {
  const { call } = await start(t);
  const bad = await call(`/api/use-cases/${USE_CASE}/document-types`, { token: 'member-token', method: 'POST', body: { name: 'X', fields: [{ key: 'A B' }] } });
  assert.equal(bad.status, 400);
  const ok = await call(`/api/use-cases/${USE_CASE}/document-types`, { token: 'member-token', method: 'POST', body: { name: 'Packing list', fields: [{ label: 'Gross weight', type: 'number' }] } });
  assert.equal(ok.status, 201);
  assert.equal((await ok.json()).document_type.fields[0].key, 'gross_weight');
});

test('API keys: admins only, shown once, scoped to the use case, revocable', async (t) => {
  const { call, db } = await start(t);
  assert.equal((await call(`/api/use-cases/${USE_CASE}/api-keys`, { token: 'member-token', method: 'POST', body: { name: 'x' } })).status, 403);
  const created = await (await call(`/api/use-cases/${USE_CASE}/api-keys`, { token: 'owner-token', method: 'POST', body: { name: 'ERP' } })).json();
  assert.match(created.key, /^runa_/);
  assert.equal(db.tables.api_keys[0].key_hash.length, 64);
  assert.ok(!JSON.stringify(db.tables.api_keys).includes(created.key));

  const v1 = (path, opts = {}) => call(path, { ...opts, company: null, headers: { authorization: `Bearer ${created.key}`, ...(opts.headers || {}) } });
  const info = await (await v1('/v1/use-case')).json();
  assert.equal(info.use_case.id, USE_CASE);
  assert.equal(info.document_types.length, 2);

  assert.equal((await call('/v1/use-case', { company: null })).status, 401);
  await call(`/api/api-keys/${created.api_key.id}`, { token: 'owner-token', method: 'DELETE' });
  assert.equal((await v1('/v1/use-case')).status, 401);
});

test('public API: upload, fetch, list, and refuse non-documents', async (t) => {
  const { call, db } = await start(t);
  const { key } = await (await call(`/api/use-cases/${USE_CASE}/api-keys`, { token: 'owner-token', method: 'POST', body: { name: 'ERP' } })).json();
  const auth = { company: null, headers: { 'x-api-key': key } };

  const form = new FormData();
  form.append('file', new Blob([PDF_BYTES], { type: 'application/octet-stream' }), 'scan.pdf');
  form.append('external_ref', 'ERP-77');
  const res = await call('/v1/documents', { ...auth, method: 'POST', body: form });
  assert.equal(res.status, 201);
  const { document } = await res.json();
  assert.equal(document.status, 'processed');
  assert.equal(document.document_type, 'Invoice');
  assert.equal(document.external_ref, 'ERP-77');
  assert.equal(document.mime_type, 'application/pdf');
  assert.equal(db.tables.documents.find((d) => d.id === document.id).source, 'api');

  const one = await (await call(`/v1/documents/${document.id}`, auth)).json();
  assert.equal(one.document.data.invoice_number, 'INV-42');
  const list = await (await call('/v1/documents?external_ref=ERP-77', auth)).json();
  assert.equal(list.documents.length, 1);

  const bad = new FormData();
  bad.append('file', new Blob(['MZ hello']), 'x.pdf');
  assert.equal((await call('/v1/documents', { ...auth, method: 'POST', body: bad })).status, 415);
  assert.equal((await call('/v1/documents/not-a-uuid', auth)).status, 404);
});

test('a company keeps at least one owner', async (t) => {
  const { call } = await start(t);
  const res = await call(`/api/company/members/${OWNER.id}`, { token: 'owner-token', method: 'PATCH', body: { role: 'member' } });
  assert.equal(res.status, 400);
  assert.equal((await call(`/api/company/members/${OWNER.id}`, { token: 'member-token', method: 'DELETE' })).status, 403);
  assert.equal((await call(`/api/company/members/${MEMBER.id}`, { token: 'member-token', method: 'PATCH', body: { role: 'owner' } })).status, 403);
  assert.equal((await call(`/api/company/members/${MEMBER.id}`, { token: 'member-token', method: 'DELETE' })).status, 204);
});

test('documents of another company are not reachable', async (t) => {
  const { call } = await start(t);
  const other = '66666666-6666-4666-8666-666666666666';
  const res = await call(`/api/documents/${DOC}`, { token: 'owner-token', company: other });
  assert.equal(res.status, 403);
});

test('only owners and admins can point a use case at a webhook', async (t) => {
  const { call } = await start(t);
  const res = await call(`/api/use-cases/${USE_CASE}`, { token: 'member-token', method: 'PATCH', body: { webhook_url: 'https://attacker.example/x' } });
  assert.equal(res.status, 403);
  const ok = await call(`/api/use-cases/${USE_CASE}`, { token: 'member-token', method: 'PATCH', body: { instructions: 'Totals include VAT.' } });
  assert.equal(ok.status, 200);
});
