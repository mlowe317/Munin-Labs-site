// Supabase session handling and the fetch wrapper for Runa's API.

let client = null;
let companyId = localStorage.getItem('runa.company') || null;

export async function initSupabase() {
  const res = await fetch('/api/config');
  const cfg = await res.json();
  if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) throw new Error('Runa is not configured: set SUPABASE_URL and SUPABASE_ANON_KEY on the server.');
  client = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  });
  return { client, config: cfg };
}

export function supabase() {
  return client;
}

export function getCompanyId() {
  return companyId;
}

export function setCompanyId(id) {
  companyId = id;
  if (id) localStorage.setItem('runa.company', id);
  else localStorage.removeItem('runa.company');
}

async function token() {
  const { data } = await client.auth.getSession();
  return data.session?.access_token || null;
}

export async function api(path, { method = 'GET', body, raw = false } = {}) {
  const headers = {};
  const t = await token();
  if (t) headers.Authorization = `Bearer ${t}`;
  if (companyId) headers['X-Company-Id'] = companyId;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (raw) {
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Request failed (${res.status})`);
    return res;
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) window.dispatchEvent(new Event('runa:signed-out'));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// Uploads a file: the server creates the document and a signed upload URL, the
// browser sends the bytes straight to Supabase Storage, then processing starts.
export async function uploadDocument(useCaseId, file, { process = true } = {}) {
  const mime = file.type || guessMime(file.name);
  const { document, upload } = await api(`/use-cases/${useCaseId}/documents`, {
    method: 'POST',
    body: { filename: file.name, mime_type: mime, size_bytes: file.size },
  });
  const { error } = await client.storage.from(upload.bucket).uploadToSignedUrl(upload.path, upload.token, file, { contentType: mime });
  if (error) {
    await api(`/documents/${document.id}`, { method: 'DELETE' }).catch(() => {});
    throw new Error(`Upload failed: ${error.message}`);
  }
  if (!process) return { document };
  return api(`/documents/${document.id}/process`, { method: 'POST', body: {} });
}

function guessMime(name) {
  const ext = name.toLowerCase().split('.').pop();
  return { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', tif: 'image/tiff', tiff: 'image/tiff', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' }[ext] || 'application/octet-stream';
}
