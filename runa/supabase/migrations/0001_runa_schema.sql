-- Runa: document classification and extraction.
--
-- Tenancy model: every row belongs to a company. Users join companies through
-- company_members, so everyone in a company shares the same use cases,
-- document types, documents, results and training data. Row Level Security
-- enforces that a user only ever sees rows of companies they belong to.
--
-- Writes that need elevated checks (memberships, invites, API keys) go
-- through the Runa server with the service role; everything else is guarded
-- by the policies below so the server can act with the user's own JWT.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- Types
-- ---------------------------------------------------------------------------

create type public.member_role as enum ('owner', 'admin', 'member');

create type public.document_status as enum (
  'uploaded',      -- stored, not yet processed
  'processing',    -- OCR / classification / extraction running
  'processed',     -- classified and extracted above the confidence threshold
  'needs_review',  -- classified but below threshold or missing required fields
  'unmatched',     -- no document type matched
  'reviewed',      -- confirmed or corrected by a person
  'failed'         -- processing error (see documents.error)
);

-- ---------------------------------------------------------------------------
-- Companies and members
-- ---------------------------------------------------------------------------

create table public.companies (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (char_length(name) between 1 and 120),
  created_by  uuid references auth.users (id) on delete set null,
  created_at  timestamptz not null default now()
);

create table public.company_members (
  company_id  uuid not null references public.companies (id) on delete cascade,
  user_id     uuid not null references auth.users (id) on delete cascade,
  role        public.member_role not null default 'member',
  email       text,
  created_at  timestamptz not null default now(),
  primary key (company_id, user_id)
);
create index company_members_user_idx on public.company_members (user_id);

create table public.company_invites (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references public.companies (id) on delete cascade,
  email        text not null check (email = lower(email) and position('@' in email) > 1),
  role         public.member_role not null default 'member' check (role <> 'owner'),
  invited_by   uuid references auth.users (id) on delete set null,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null default now() + interval '14 days',
  accepted_at  timestamptz
);
create unique index company_invites_open_idx on public.company_invites (company_id, email) where accepted_at is null;
create index company_invites_email_idx on public.company_invites (email);

-- Membership helpers. SECURITY DEFINER so policies can call them without
-- recursing into company_members' own policy.
create or replace function public.is_company_member(cid uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.company_members where company_id = cid and user_id = auth.uid());
$$;

create or replace function public.has_company_role(cid uuid, roles public.member_role[])
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.company_members
    where company_id = cid and user_id = auth.uid() and role = any (roles)
  );
$$;

create or replace function public.current_user_email()
returns text language sql stable as $$
  select lower(coalesce(auth.jwt() ->> 'email', ''));
$$;

-- Create a company and make the caller its owner, in one step.
create or replace function public.create_company(company_name text)
returns public.companies language plpgsql security definer set search_path = public as $$
declare
  c public.companies;
begin
  if auth.uid() is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  insert into public.companies (name, created_by) values (trim(company_name), auth.uid()) returning * into c;
  insert into public.company_members (company_id, user_id, role, email)
    values (c.id, auth.uid(), 'owner', public.current_user_email());
  return c;
end;
$$;

-- Accept an invite addressed to the caller's email address.
create or replace function public.accept_invite(invite_id uuid)
returns public.company_members language plpgsql security definer set search_path = public as $$
declare
  inv public.company_invites;
  m public.company_members;
begin
  if auth.uid() is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  select * into inv from public.company_invites
    where id = invite_id and accepted_at is null and expires_at > now()
      and email = public.current_user_email()
    for update;
  if not found then
    raise exception 'invite not found or expired' using errcode = 'P0002';
  end if;
  insert into public.company_members (company_id, user_id, role, email)
    values (inv.company_id, auth.uid(), inv.role, inv.email)
    on conflict (company_id, user_id) do update set email = excluded.email
    returning * into m;
  update public.company_invites set accepted_at = now() where id = inv.id;
  return m;
end;
$$;

-- ---------------------------------------------------------------------------
-- Use cases, document types, documents, results, training data
-- ---------------------------------------------------------------------------

create table public.use_cases (
  id                    uuid primary key default gen_random_uuid(),
  company_id            uuid not null references public.companies (id) on delete cascade,
  name                  text not null check (char_length(name) between 1 and 120),
  description           text not null default '' check (char_length(description) <= 2000),
  instructions          text not null default '' check (char_length(instructions) <= 8000),
  llm_model             text not null default 'claude-opus-5-5',
  confidence_threshold  numeric(4,3) not null default 0.80 check (confidence_threshold between 0 and 1),
  docai_processor_id    text check (docai_processor_id is null or docai_processor_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  webhook_url           text check (webhook_url is null or webhook_url ~ '^https://'),
  archived              boolean not null default false,
  created_by            uuid references auth.users (id) on delete set null,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);
create index use_cases_company_idx on public.use_cases (company_id);

-- Kept apart from use_cases so ordinary members cannot read the signing secret.
create table public.use_case_secrets (
  use_case_id     uuid primary key references public.use_cases (id) on delete cascade,
  company_id      uuid not null references public.companies (id) on delete cascade,
  webhook_secret  text not null default encode(gen_random_bytes(24), 'hex')
);

create table public.document_types (
  id           uuid primary key default gen_random_uuid(),
  use_case_id  uuid not null references public.use_cases (id) on delete cascade,
  company_id   uuid not null references public.companies (id) on delete cascade,
  name         text not null check (char_length(name) between 1 and 80),
  description  text not null default '' check (char_length(description) <= 2000),
  -- [{ "key": "invoice_number", "label": "Invoice number", "type": "text",
  --    "required": true, "description": "..." }]
  fields       jsonb not null default '[]'::jsonb check (jsonb_typeof(fields) = 'array'),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (use_case_id, name)
);
create index document_types_use_case_idx on public.document_types (use_case_id);

create table public.api_keys (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references public.companies (id) on delete cascade,
  use_case_id   uuid not null references public.use_cases (id) on delete cascade,
  name          text not null check (char_length(name) between 1 and 80),
  key_prefix    text not null,
  key_hash      text not null unique,
  created_by    uuid references auth.users (id) on delete set null,
  created_at    timestamptz not null default now(),
  last_used_at  timestamptz,
  revoked_at    timestamptz
);
create index api_keys_use_case_idx on public.api_keys (use_case_id);

create table public.documents (
  id                     uuid primary key default gen_random_uuid(),
  company_id             uuid not null references public.companies (id) on delete cascade,
  use_case_id            uuid not null references public.use_cases (id) on delete cascade,
  document_type_id       uuid references public.document_types (id) on delete set null,
  filename               text not null check (char_length(filename) between 1 and 255),
  mime_type              text not null,
  size_bytes             bigint not null default 0,
  storage_path           text not null unique,
  source                 text not null default 'upload' check (source in ('upload', 'api')),
  external_ref           text check (external_ref is null or char_length(external_ref) <= 200),
  status                 public.document_status not null default 'uploaded',
  confidence             numeric(4,3),
  classification_reason  text,
  extracted_data         jsonb,
  ocr_text               text,
  page_count             integer,
  error                  text,
  uploaded_by            uuid references auth.users (id) on delete set null,
  api_key_id             uuid references public.api_keys (id) on delete set null,
  reviewed_by            uuid references auth.users (id) on delete set null,
  reviewed_at            timestamptz,
  processed_at           timestamptz,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);
create index documents_use_case_status_idx on public.documents (use_case_id, status, created_at desc);
create index documents_company_idx on public.documents (company_id);
create index documents_external_ref_idx on public.documents (use_case_id, external_ref) where external_ref is not null;

-- Every classification/extraction result, automatic or human, is kept.
create table public.extraction_runs (
  id                uuid primary key default gen_random_uuid(),
  document_id       uuid not null references public.documents (id) on delete cascade,
  company_id        uuid not null references public.companies (id) on delete cascade,
  use_case_id       uuid not null references public.use_cases (id) on delete cascade,
  document_type_id  uuid references public.document_types (id) on delete set null,
  kind              text not null check (kind in ('auto', 'forced_type', 'review')),
  model             text,
  confidence        numeric(4,3),
  data              jsonb,
  detail            jsonb,
  created_by        uuid references auth.users (id) on delete set null,
  created_at        timestamptz not null default now()
);
create index extraction_runs_document_idx on public.extraction_runs (document_id, created_at desc);

-- Labelled examples used as few-shot guidance for classification and extraction.
create table public.training_examples (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references public.companies (id) on delete cascade,
  use_case_id       uuid not null references public.use_cases (id) on delete cascade,
  document_type_id  uuid not null references public.document_types (id) on delete cascade,
  document_id       uuid references public.documents (id) on delete set null,
  text_excerpt      text not null default '',
  expected_fields   jsonb not null default '{}'::jsonb,
  notes             text not null default '',
  created_by        uuid references auth.users (id) on delete set null,
  created_at        timestamptz not null default now(),
  unique (document_id, document_type_id)
);
create index training_examples_use_case_idx on public.training_examples (use_case_id);

create table public.webhook_deliveries (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references public.companies (id) on delete cascade,
  use_case_id  uuid not null references public.use_cases (id) on delete cascade,
  document_id  uuid references public.documents (id) on delete set null,
  event        text not null,
  url          text not null,
  status_code  integer,
  error        text,
  created_at   timestamptz not null default now()
);
create index webhook_deliveries_use_case_idx on public.webhook_deliveries (use_case_id, created_at desc);

-- Child rows always take company_id from their use case, so a client can
-- never attach a row to a use case of another company.
create or replace function public.inherit_use_case_company()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  select company_id into new.company_id from public.use_cases where id = new.use_case_id;
  if new.company_id is null then
    raise exception 'use case % not found', new.use_case_id using errcode = '23503';
  end if;
  return new;
end;
$$;

create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- A document's type and a training example's type must belong to the same use case.
create or replace function public.check_document_type_use_case()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.document_type_id is not null and not exists (
    select 1 from public.document_types where id = new.document_type_id and use_case_id = new.use_case_id
  ) then
    raise exception 'document type does not belong to this use case' using errcode = '23514';
  end if;
  return new;
end;
$$;

create trigger document_types_company before insert or update of use_case_id on public.document_types
  for each row execute function public.inherit_use_case_company();
create trigger documents_company before insert or update of use_case_id on public.documents
  for each row execute function public.inherit_use_case_company();
create trigger extraction_runs_company before insert on public.extraction_runs
  for each row execute function public.inherit_use_case_company();
create trigger training_examples_company before insert or update of use_case_id on public.training_examples
  for each row execute function public.inherit_use_case_company();
create trigger api_keys_company before insert on public.api_keys
  for each row execute function public.inherit_use_case_company();
create trigger webhook_deliveries_company before insert on public.webhook_deliveries
  for each row execute function public.inherit_use_case_company();

create trigger documents_type_check before insert or update of document_type_id, use_case_id on public.documents
  for each row execute function public.check_document_type_use_case();
create trigger training_examples_type_check before insert or update of document_type_id, use_case_id on public.training_examples
  for each row execute function public.check_document_type_use_case();
create trigger extraction_runs_type_check before insert on public.extraction_runs
  for each row execute function public.check_document_type_use_case();

create or replace function public.create_use_case_secret()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.use_case_secrets (use_case_id, company_id) values (new.id, new.company_id);
  return new;
end;
$$;

create trigger use_cases_secret after insert on public.use_cases
  for each row execute function public.create_use_case_secret();

-- Only owners and admins may point a use case's results at a webhook. (The
-- service role has no auth.uid() and is not restricted.)
create or replace function public.guard_use_case_webhook()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null
     and new.webhook_url is distinct from (case when tg_op = 'UPDATE' then old.webhook_url else null end)
     and not public.has_company_role(new.company_id, array['owner', 'admin']::public.member_role[]) then
    raise exception 'only owners and admins can change the webhook' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger use_cases_webhook_guard before insert or update of webhook_url on public.use_cases
  for each row execute function public.guard_use_case_webhook();

create trigger use_cases_touch before update on public.use_cases
  for each row execute function public.touch_updated_at();
create trigger document_types_touch before update on public.document_types
  for each row execute function public.touch_updated_at();
create trigger documents_touch before update on public.documents
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------------

alter table public.companies          enable row level security;
alter table public.company_members    enable row level security;
alter table public.company_invites    enable row level security;
alter table public.use_cases          enable row level security;
alter table public.use_case_secrets   enable row level security;
alter table public.document_types     enable row level security;
alter table public.api_keys           enable row level security;
alter table public.documents          enable row level security;
alter table public.extraction_runs    enable row level security;
alter table public.training_examples  enable row level security;
alter table public.webhook_deliveries enable row level security;

-- Companies: members read; owners and admins rename. Created through create_company().
create policy companies_select on public.companies for select to authenticated
  using (public.is_company_member(id));
create policy companies_update on public.companies for update to authenticated
  using (public.has_company_role(id, array['owner', 'admin']::public.member_role[]))
  with check (public.has_company_role(id, array['owner', 'admin']::public.member_role[]));

-- Members: colleagues can see each other. Changes go through the server.
create policy company_members_select on public.company_members for select to authenticated
  using (public.is_company_member(company_id));

-- Invites: admins see their company's invites; invitees see their own.
create policy company_invites_select on public.company_invites for select to authenticated
  using (
    public.has_company_role(company_id, array['owner', 'admin']::public.member_role[])
    or email = public.current_user_email()
  );

-- Shared company data: every member can read and write.
create policy use_cases_select on public.use_cases for select to authenticated using (public.is_company_member(company_id));
create policy use_cases_insert on public.use_cases for insert to authenticated with check (public.is_company_member(company_id));
create policy use_cases_update on public.use_cases for update to authenticated
  using (public.is_company_member(company_id)) with check (public.is_company_member(company_id));
create policy use_cases_delete on public.use_cases for delete to authenticated
  using (public.has_company_role(company_id, array['owner', 'admin']::public.member_role[]));

create policy document_types_all on public.document_types for all to authenticated
  using (public.is_company_member(company_id)) with check (public.is_company_member(company_id));

create policy documents_all on public.documents for all to authenticated
  using (public.is_company_member(company_id)) with check (public.is_company_member(company_id));

create policy extraction_runs_select on public.extraction_runs for select to authenticated
  using (public.is_company_member(company_id));

create policy training_examples_all on public.training_examples for all to authenticated
  using (public.is_company_member(company_id)) with check (public.is_company_member(company_id));

-- API keys: only owners and admins see them (the hash is never returned by the server).
create policy api_keys_select on public.api_keys for select to authenticated
  using (public.has_company_role(company_id, array['owner', 'admin']::public.member_role[]));

create policy webhook_deliveries_select on public.webhook_deliveries for select to authenticated
  using (public.is_company_member(company_id));

-- Webhook signing secrets: owners and admins only.
create policy use_case_secrets_select on public.use_case_secrets for select to authenticated
  using (public.has_company_role(company_id, array['owner', 'admin']::public.member_role[]));

grant execute on function public.create_company(text) to authenticated;
grant execute on function public.accept_invite(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Storage: private bucket, objects stored as <company_id>/<use_case_id>/<document_id>/<file>
-- ---------------------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit)
values ('documents', 'documents', false, 20971520)
on conflict (id) do nothing;

create policy documents_bucket_select on storage.objects for select to authenticated
  using (bucket_id = 'documents' and public.is_company_member(((storage.foldername(name))[1])::uuid));
create policy documents_bucket_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'documents' and public.is_company_member(((storage.foldername(name))[1])::uuid));
create policy documents_bucket_delete on storage.objects for delete to authenticated
  using (bucket_id = 'documents' and public.is_company_member(((storage.foldername(name))[1])::uuid));
