// An in-memory stand-in for the parts of supabase-js the server uses, so the
// pipeline and routes can be tested without a database. Not a full emulator:
// joins, RLS and triggers are not modelled.

import crypto from 'node:crypto';

class Query {
  constructor(db, table) {
    this.db = db;
    this.table = table;
    this.op = 'select';
    this.filters = [];
    this.mode = 'many';
    this.returning = false;
    this.countOpt = null;
    this.limitN = null;
    this.rangeArgs = null;
    this.orders = [];
  }
  select(_cols, opts) { if (this.op !== 'select') this.returning = true; if (opts) this.countOpt = opts; return this; }
  insert(rows) { this.op = 'insert'; this.payload = rows; return this; }
  update(values) { this.op = 'update'; this.payload = values; return this; }
  upsert(rows, opts = {}) { this.op = 'upsert'; this.payload = rows; this.onConflict = (opts.onConflict || 'id').split(','); return this; }
  delete() { this.op = 'delete'; return this; }
  eq(c, v) { this.filters.push((r) => r[c] === v); return this; }
  neq(c, v) { this.filters.push((r) => r[c] !== v); return this; }
  in(c, arr) { this.filters.push((r) => arr.includes(r[c])); return this; }
  is(c, v) { this.filters.push((r) => (r[c] ?? null) === v); return this; }
  gt(c, v) { this.filters.push((r) => r[c] > v); return this; }
  lt(c, v) { this.filters.push((r) => r[c] < v); return this; }
  ilike(c, p) { const re = new RegExp(`^${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*')}$`, 'i'); this.filters.push((r) => re.test(r[c] ?? '')); return this; }
  order(c, { ascending = true } = {}) { this.orders.push([c, ascending]); return this; }
  limit(n) { this.limitN = n; return this; }
  range(a, b) { this.rangeArgs = [a, b]; return this; }
  single() { this.mode = 'single'; return this; }
  maybeSingle() { this.mode = 'maybe'; return this; }
  then(resolve, reject) { try { resolve(this.exec()); } catch (e) { reject(e); } }

  rows() { return (this.db.tables[this.table] ||= []); }
  match() { return this.rows().filter((r) => this.filters.every((f) => f(r))); }
  finish(data) {
    if (this.mode === 'single') {
      if (data.length !== 1) return { data: null, error: { code: 'PGRST116', message: 'not exactly one row' } };
      return { data: structuredClone(data[0]), error: null };
    }
    if (this.mode === 'maybe') return { data: data[0] ? structuredClone(data[0]) : null, error: null };
    return { data: structuredClone(data), error: null, count: data.length };
  }
  exec() {
    const now = new Date().toISOString();
    if (this.op === 'insert' || this.op === 'upsert') {
      const list = Array.isArray(this.payload) ? this.payload : [this.payload];
      const out = [];
      for (const p of list) {
        let row = this.op === 'upsert' ? this.rows().find((r) => this.onConflict.every((k) => r[k] === p[k])) : null;
        if (row) Object.assign(row, p);
        else {
          row = { id: crypto.randomUUID(), created_at: now, ...structuredClone(p) };
          this.rows().push(row);
          this.db.onInsert?.(this.table, row);
        }
        out.push(row);
      }
      this.db.log.push({ op: this.op, table: this.table, payload: this.payload });
      return this.returning ? this.finish(out) : { data: null, error: null };
    }
    if (this.op === 'update') {
      const matched = this.match();
      for (const r of matched) Object.assign(r, structuredClone(this.payload), { updated_at: now });
      this.db.log.push({ op: 'update', table: this.table, payload: this.payload });
      return this.returning ? this.finish(matched) : { data: null, error: null };
    }
    if (this.op === 'delete') {
      const keep = this.rows().filter((r) => !this.filters.every((f) => f(r)));
      this.db.tables[this.table] = keep;
      return { data: null, error: null };
    }
    let data = this.match();
    for (const [c, asc] of [...this.orders].reverse()) data = [...data].sort((a, b) => (a[c] > b[c] ? 1 : a[c] < b[c] ? -1 : 0) * (asc ? 1 : -1));
    const count = data.length;
    if (this.rangeArgs) data = data.slice(this.rangeArgs[0], this.rangeArgs[1] + 1);
    if (this.limitN != null) data = data.slice(0, this.limitN);
    if (this.countOpt?.head) return { data: null, error: null, count };
    const res = this.finish(data);
    if (this.countOpt) res.count = count;
    return res;
  }
}

export function createFakeSupabase(seed = {}) {
  const db = { tables: structuredClone(seed), log: [], files: new Map(), users: new Map() };
  db.from = (table) => new Query(db, table);
  db.rpc = async () => ({ data: null, error: { message: 'rpc not supported in fake' } });
  db.storage = {
    from: () => ({
      async download(path) {
        const buf = db.files.get(path);
        if (!buf) return { data: null, error: { message: 'Object not found' } };
        return { data: new Blob([buf]), error: null };
      },
      async upload(path, buf) { db.files.set(path, Buffer.from(buf)); return { data: { path }, error: null }; },
      async remove(paths) { for (const p of paths) db.files.delete(p); return { data: null, error: null }; },
      async createSignedUrl(path) { return { data: { signedUrl: `https://storage.test/${path}?sig=1` }, error: null }; },
      async createSignedUploadUrl(path) { return { data: { path, token: 'upload-token' }, error: null }; },
      async list() { return { data: [], error: null }; },
    }),
  };
  db.auth = {
    async getUser(token) {
      const user = db.users.get(token);
      return user ? { data: { user }, error: null } : { data: { user: null }, error: { message: 'invalid token' } };
    },
    admin: { async inviteUserByEmail() { return { data: null, error: null }; } },
  };
  return db;
}
