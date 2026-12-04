import test from 'node:test';
import assert from 'node:assert/strict';
import { assertPublicHttpsUrl, createWebhooks, signPayload, verifySignature } from '../src/webhooks.js';
import { COMPANY, USE_CASE, seedDb, quietLogger } from './helpers/fixtures.js';

const publicLookup = async () => [{ address: '93.184.216.34' }];

test('signatures verify and reject tampering or old timestamps', () => {
  const t = Math.floor(Date.now() / 1000);
  const body = '{"a":1}';
  const header = `t=${t},v1=${signPayload('s3cret', t, body)}`;
  assert.equal(verifySignature('s3cret', header, body), true);
  assert.equal(verifySignature('s3cret', header, '{"a":2}'), false);
  assert.equal(verifySignature('other', header, body), false);
  assert.equal(verifySignature('s3cret', header, body, { now: (t + 3600) * 1000 }), false);
});

test('webhook URLs must be public https', async () => {
  await assert.rejects(assertPublicHttpsUrl('http://example.com', { lookup: publicLookup }), /https/);
  await assert.rejects(assertPublicHttpsUrl('https://127.0.0.1/x'), /public/);
  await assert.rejects(assertPublicHttpsUrl('https://[::1]/x'), /public/);
  await assert.rejects(assertPublicHttpsUrl('https://internal.test/x', { lookup: async () => [{ address: '10.0.0.5' }] }), /public/);
  await assert.rejects(assertPublicHttpsUrl('https://meta.test/x', { lookup: async () => [{ address: '169.254.169.254' }] }), /public/);
  await assert.rejects(assertPublicHttpsUrl('https://u:p@example.com/x', { lookup: publicLookup }), /credentials/);
  await assertPublicHttpsUrl('https://example.com/hook', { lookup: publicLookup });
});

test('deliver signs the body with the use case secret and logs the delivery', async () => {
  const db = seedDb();
  let sent;
  const webhooks = createWebhooks({ db, logger: quietLogger, lookup: publicLookup, fetchImpl: async (url, init) => { sent = { url, init }; return { ok: true, status: 204 }; } });
  const useCase = { id: USE_CASE, company_id: COMPANY, webhook_url: 'https://example.com/hook' };
  const r = await webhooks.deliver({ useCase, event: 'document.processed', document: { id: 'd1' } });
  assert.equal(r.statusCode, 204);
  assert.equal(verifySignature('whsec_test', sent.init.headers['x-runa-signature'], sent.init.body), true);
  assert.equal(JSON.parse(sent.init.body).document.id, 'd1');
  assert.equal(db.tables.webhook_deliveries.length, 1);
});

test('failed deliveries are recorded, not thrown', async () => {
  const db = seedDb();
  const webhooks = createWebhooks({ db, logger: quietLogger, lookup: publicLookup, fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  const r = await webhooks.deliver({ useCase: { id: USE_CASE, company_id: COMPANY, webhook_url: 'https://example.com/h' }, event: 'ping', document: null });
  assert.equal(r.error, 'ECONNREFUSED');
  assert.equal(db.tables.webhook_deliveries[0].error, 'ECONNREFUSED');
});
