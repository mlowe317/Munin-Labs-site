# Runa app

Runa classifies documents and extracts their data. Google Document AI reads the
document (OCR), and Claude decides which document type it is and pulls out the
fields you defined. Everything is stored in Supabase: accounts, companies, use
cases, files, results and training data.

This folder is a standalone app. It shares nothing with the marketing site at
the repository root and is deployed on its own.

## What it does

- **Accounts and companies.** People sign in with Supabase Auth (password, magic
  link, password reset). Everyone in a company shares its use cases, documents,
  results and training data. Owners and admins invite people by email and
  manage roles.
- **Use cases.** A use case is one document workflow, such as "Supplier
  invoices". Each one has its own document types, instructions for Claude, model,
  confidence threshold, optional Document AI processor, API keys and webhook.
- **Document types.** A name, a description of how to recognise it, and the
  fields to extract (text, number, integer, currency, date, yes/no, list;
  required or optional).
- **Processing.** Upload in the browser (files go straight to Supabase Storage)
  or send them through the API. Each document is OCR'd, classified, extracted,
  and filed as **processed**, **needs review** (below the threshold, or a
  required field is missing or uncertain), **unmatched** (no type fits) or
  **failed**. Every run is kept in its history.
- **Review.** The review queue lists unmatched and low-confidence documents. The
  review screen shows the document next to its type and fields: correct them and
  confirm, assign another type and re-extract, or have Claude propose a new
  document type from an unmatched document.
- **Training.** Confirmed reviews become training examples (document text plus
  correct values, and an optional note). Claude sees the latest examples for
  each type when it classifies and extracts, so corrections apply to the very
  next document; there is no separate training run. You can also upload
  labelled samples of a known type in the Training tab. A use case can point at
  its own Document AI processor (for example a custom extractor you trained in
  Google Cloud); its entities are passed to Claude with the text.
- **Results.** Filter and search documents and export CSV, one column per field.
- **API and webhooks.** Each use case has API keys (hashed, shown once,
  revocable) for the REST API below, and a webhook that receives signed events.

## Setup

### 1. Supabase

1. Create a project at <https://supabase.com>.
2. Run `supabase/migrations/0001_runa_schema.sql`: paste it into the SQL editor,
   or with the Supabase CLI link the project and run `supabase db push`. It
   creates the tables, Row Level Security policies, the private `documents`
   storage bucket and its policies.
3. Authentication → URL configuration: set the Site URL to where Runa runs
   (for example `http://localhost:3100`) and add it to the redirect URLs.
   Email confirmation, magic links and invites all link back there.
4. Project Settings → API: copy the project URL, the anon key and the service
   role key.

### 2. Claude

Set `ANTHROPIC_API_KEY` (create one in the Claude Console). For local
development `ant auth login` also works with no variable set. Use cases default
to Claude Opus 5.5; Sonnet 5.5 and Haiku 5.5 are available per use case for
lower cost. Requests on Opus and Sonnet ask the API to retry on a fallback
model if the first model declines a document (server-side refusal fallbacks).

### 3. Google Document AI (recommended)

1. In Google Cloud, enable the Document AI API and create an **Enterprise
   Document OCR** processor. Note its ID and region (`us` or `eu`).
2. Create a service account with the *Document AI API User* role and a JSON key.
3. Set `DOCAI_PROJECT_ID`, `DOCAI_LOCATION`, `DOCAI_PROCESSOR_ID`, and either
   `GOOGLE_APPLICATION_CREDENTIALS` (path to the key) or `GOOGLE_CREDENTIALS_JSON`
   (the key itself).

Without Document AI, Claude reads PDFs and PNG/JPEG/GIF/WebP images directly.
That works, but TIFF and BMP files fail, and training examples are stored
without document text (only the confirmed values). Document AI's online
processing takes files up to 20 MB and, for the OCR processor, up to 15 pages
per request (30 with imageless mode); longer documents fail with its error
message.

### 4. Run it

Double-click **Start Runa.command** (Mac) or **Start Runa.bat** (Windows). The first
time, it creates `.env` and opens it for you to fill in; run it again after saving.
It installs dependencies on first run and opens the app in your browser. Or by hand:

```bash
cd runa
cp .env.example .env    # fill it in
npm install
node --env-file=.env server.js    # http://localhost:3100
```

Create an account, create a company, add a use case and its document types,
then drop documents on the Documents tab.

## Public API

Create a key in a use case's **API & webhooks** tab (owners and admins). Send
it as `Authorization: Bearer runa_...` or `X-Api-Key: runa_...`. A key only
reaches its own use case.

| Method and path | What it does |
| --- | --- |
| `GET /v1/use-case` | The use case, its document types and fields. |
| `POST /v1/documents` | Multipart upload: `file` (required), `external_ref` (your ID, optional), `wait` (`false` returns `202` at once on long-running hosts). Returns the processed document. |
| `GET /v1/documents` | Newest first. Query: `status` (comma-separated), `external_ref`, `limit` (max 200), `created_before` (use `next_created_before` from the previous page). |
| `GET /v1/documents/:id` | One document and its result. |
| `POST /v1/documents/:id/reprocess` | Runs classification and extraction again (with the latest training examples). |
| `GET /v1/documents/:id/file` | A signed download URL, valid for 5 minutes. |
| `DELETE /v1/documents/:id` | Deletes the document, its file and results. |

A document looks like this:

```json
{
  "id": "9b0c…", "external_ref": "INV-1001", "filename": "invoice.pdf", "mime_type": "application/pdf",
  "status": "processed", "document_type": "Invoice", "confidence": 0.94,
  "data": { "invoice_number": "INV-1001", "total": 1234.5, "issue_date": "2026-04-03" },
  "reason": "Supplier letterhead, invoice number and amount due.",
  "error": null, "page_count": 1,
  "created_at": "…", "processed_at": "…", "reviewed_at": null
}
```

`status` is one of `uploaded`, `processing`, `processed`, `needs_review`,
`unmatched`, `reviewed`, `failed`. Treat `processed` and `reviewed` as final;
the others are waiting for a person (or failed). Each key is limited to
`API_RATE_LIMIT_PER_MINUTE` requests a minute (default 120) per server instance.

### Webhooks

Set an https URL in the same tab. Runa POSTs JSON for `document.processed`,
`document.failed`, `document.reviewed` and `ping` (the "Send test" button):

```json
{ "event": "document.reviewed", "use_case_id": "…", "sent_at": "…", "document": { …as above… } }
```

Verify the `X-Runa-Signature: t=<unix seconds>,v1=<hex>` header: `v1` is the
HMAC-SHA256 of `<t>.<raw body>` keyed with the use case's signing secret
(shown and rotated in the tab). Reject old timestamps. In Node:

```js
import crypto from 'node:crypto';
function verify(secret, header, rawBody) {
  const { t, v1 } = Object.fromEntries(header.split(',').map((p) => p.split('=')));
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return v1.length === expected.length && crypto.timingSafeEqual(Buffer.from(v1), Buffer.from(expected));
}
```

Webhook URLs must be public https addresses; private and internal addresses are
refused. Deliveries time out after 10 seconds and are not retried; the last 25
are listed in the tab, and `GET /v1/documents?created_before=…` can catch up.

## Security model

- **Row Level Security** on every table: a user reads and writes only rows of
  companies they belong to. Triggers copy `company_id` from the use case, so a
  row can never be attached to another company's use case, and a document's type
  must belong to its use case. Webhook secrets and API keys are visible to owners
  and admins only.
- The server acts with the signed-in user's JWT for ordinary reads and writes,
  so the policies apply to the app API as well. The service role is used only
  for processing, storage, API keys, memberships and invites, each after an
  explicit membership and role check.
- Files live in a private bucket under `<company>/<use case>/<document>/`;
  the browser gets one-time upload URLs and 10-minute view URLs.
- File types are checked by their bytes, not their name or Content-Type.
- API keys are stored as SHA-256 hashes.
- A strict Content Security Policy (same-origin scripts, the Supabase project
  as the only other origin); the UI builds all markup with DOM APIs, never
  `innerHTML`, so document text cannot inject markup.

Roles: **owner** (everything, including other owners), **admin** (members,
invites, API keys, webhooks, deleting use cases), **member** (create and run use
cases, upload, review, train). A company always keeps at least one owner.

## Tests

```bash
npm test          # unit and HTTP tests with in-memory fakes for Supabase, Document AI and Claude
npm run test:db   # applies the migration to a scratch Postgres and checks the RLS policies (needs psql/createdb)
```

## Deploying

Any Node 22 host works: set the environment variables and run `npm start`.

On **Vercel**, import the repository and set the project's Root Directory to
`runa`. `vercel.json` routes every request to the Express app, so the
Supabase-aware security headers apply to the UI too, and allows functions up to
300 seconds for large documents. API uploads must fit Vercel's 4.5 MB request
limit; browser uploads go straight to Supabase Storage and are not affected.
The per-key rate limit is per function instance there.

## Project layout

```
server.js                   Starts the app (api/index.js is the Vercel entry)
src/app.js                  Express app, security headers, error handling
src/config.js               Environment, models, limits
src/auth.js                 Supabase session, company/role and API key middleware
src/pipeline.js             OCR -> classify -> extract -> status -> store -> webhook; reviews
src/docai.js                Google Document AI client
src/llm.js                  Claude prompts and structured outputs
src/fields.js               Field definitions and the JSON schemas built from them
src/webhooks.js             Signed webhook delivery and URL checks
src/routes/account.js       /api/me, companies, members, invites
src/routes/workspace.js     /api use cases, types, documents, review, training, keys, webhooks, export
src/routes/public-api.js    /v1 public API
web/                        The browser app (no build step; vendor/ holds supabase-js)
supabase/migrations/        Database schema, RLS and storage policies
supabase/test/              Postgres policy tests with Supabase stand-ins
test/                       node:test suites
```
