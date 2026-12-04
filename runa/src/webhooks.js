// Outbound webhooks: signed JSON POSTs when documents finish processing or are reviewed.
//
// Signature header: X-Runa-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';

export function signPayload(secret, timestamp, body) {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

export function verifySignature(secret, header, body, { toleranceSeconds = 300, now = Date.now() } = {}) {
  const parts = Object.fromEntries(String(header || '').split(',').map((p) => p.split('=')));
  const t = Number(parts.t);
  if (!t || !parts.v1 || Math.abs(now / 1000 - t) > toleranceSeconds) return false;
  const expected = Buffer.from(signPayload(secret, t, body));
  const given = Buffer.from(parts.v1);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivateAddress(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}

// Refuses URLs that are not https or that resolve to internal addresses.
export async function assertPublicHttpsUrl(url, { lookup = dns.lookup } = {}) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error('Webhook URL is not a valid URL');
  }
  if (u.protocol !== 'https:') throw new Error('Webhook URL must use https');
  if (u.username || u.password) throw new Error('Webhook URL must not contain credentials');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addresses = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (!addresses.length || addresses.some((a) => isPrivateAddress(a.address))) {
    throw new Error('Webhook URL must point to a public address');
  }
  return u;
}

export function createWebhooks({ db, logger = console, fetchImpl = fetch, lookup } = {}) {
  return {
    async deliver({ useCase, event, document }) {
      if (!useCase.webhook_url) return null;
      const { data: secretRow } = await db.from('use_case_secrets').select('webhook_secret').eq('use_case_id', useCase.id).single();
      const body = JSON.stringify({ event, use_case_id: useCase.id, sent_at: new Date().toISOString(), document });
      const t = Math.floor(Date.now() / 1000);
      let statusCode = null;
      let error = null;
      try {
        await assertPublicHttpsUrl(useCase.webhook_url, lookup ? { lookup } : undefined);
        const res = await fetchImpl(useCase.webhook_url, {
          method: 'POST',
          redirect: 'manual',
          headers: {
            'content-type': 'application/json',
            'user-agent': 'Runa-Webhooks/1',
            'x-runa-event': event,
            'x-runa-signature': `t=${t},v1=${signPayload(secretRow?.webhook_secret || '', t, body)}`,
          },
          body,
          signal: AbortSignal.timeout(10_000),
        });
        statusCode = res.status;
        if (!res.ok) error = `HTTP ${res.status}`;
      } catch (err) {
        error = err.message;
      }
      if (error) logger.warn(`[webhook] ${event} for ${document?.id} to ${useCase.webhook_url} failed: ${error}`);
      await db.from('webhook_deliveries').insert({
        use_case_id: useCase.id,
        company_id: useCase.company_id,
        document_id: document?.id ?? null,
        event,
        url: useCase.webhook_url,
        status_code: statusCode,
        error,
      });
      return { statusCode, error };
    },
  };
}
