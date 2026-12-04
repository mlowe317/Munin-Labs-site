-- Run after the stubs and the migration. Raises on the first failed check.
\set ON_ERROR_STOP on
insert into auth.users values
  ('00000000-0000-0000-0000-00000000000a', 'alice@acme.test'),
  ('00000000-0000-0000-0000-00000000000b', 'bob@acme.test'),
  ('00000000-0000-0000-0000-00000000000c', 'eve@other.test');

create or replace function pg_temp.login(uid text, mail text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', uid, 'email', mail)::text, false);
$$;

set role authenticated;

-- Alice creates a company and a use case.
select pg_temp.login('00000000-0000-0000-0000-00000000000a', 'alice@acme.test');
select id as acme from public.create_company('Acme') \gset
insert into public.use_cases (company_id, name) values (:'acme', 'Invoices') returning id as uc \gset
insert into public.document_types (use_case_id, company_id, name, fields)
  values (:'uc', :'acme', 'Invoice', '[{"key":"total","type":"number"}]') returning id as dt \gset
insert into public.documents (use_case_id, company_id, filename, mime_type, storage_path, document_type_id)
  values (:'uc', :'acme', 'a.pdf', 'application/pdf', 'x/a.pdf', :'dt') returning id as doc \gset
do $$ begin
  if (select count(*) from public.use_case_secrets) <> 1 then raise exception 'owner should see webhook secret'; end if;
end $$;

select set_config('test.uc', :'uc', false);

-- Eve (another company) sees nothing and cannot write into Acme.
select pg_temp.login('00000000-0000-0000-0000-00000000000c', 'eve@other.test');
do $$ begin
  if (select count(*) from public.use_cases) <> 0 then raise exception 'eve sees use cases'; end if;
  if (select count(*) from public.documents) <> 0 then raise exception 'eve sees documents'; end if;
  if (select count(*) from public.companies) <> 0 then raise exception 'eve sees companies'; end if;
end $$;
select id as evco from public.create_company('Other') \gset
do $$ begin
  begin
    -- company_id says Eve's company, use case is Acme's: the trigger rewrites
    -- company_id to Acme and RLS then refuses the row.
    insert into public.document_types (use_case_id, company_id, name)
      select id, (select id from public.companies limit 1), 'Sneaky' from (select current_setting('test.uc')::uuid as id) s;
    raise exception 'eve inserted into acme';
  exception when insufficient_privilege then null;
  end;
end $$;

-- Alice invites Bob (invites are written by the server with the service role).
reset role;
insert into public.company_invites (company_id, email, role) values (:'acme', 'bob@acme.test', 'member') returning id as inv \gset
select set_config('test.inv', :'inv', false);
set role authenticated;

-- Eve cannot accept Bob's invite.
select pg_temp.login('00000000-0000-0000-0000-00000000000c', 'eve@other.test');
do $$ begin
  begin
    perform public.accept_invite(current_setting('test.inv')::uuid);
    raise exception 'eve accepted bob''s invite';
  exception when no_data_found then null;
  end;
end $$;

-- Bob accepts and now shares Acme's data, but not the webhook secret.
select pg_temp.login('00000000-0000-0000-0000-00000000000b', 'bob@acme.test');
select public.accept_invite(:'inv');
do $$ begin
  if (select count(*) from public.use_cases) <> 1 then raise exception 'bob should see the shared use case'; end if;
  if (select count(*) from public.documents) <> 1 then raise exception 'bob should see shared documents'; end if;
  if (select count(*) from public.use_case_secrets) <> 0 then raise exception 'member sees webhook secret'; end if;
  if (select count(*) from public.company_members) <> 2 then raise exception 'bob should see colleagues'; end if;
end $$;
update public.documents set status = 'reviewed' where id = :'doc';
do $$ begin
  begin
    update public.use_cases set webhook_url = 'https://attacker.example/x';
    raise exception 'member changed the webhook';
  exception when insufficient_privilege then null;
  end;
end $$;
update public.use_cases set instructions = 'Totals include VAT.' where id = :'uc';
delete from public.use_cases where id = :'uc';
do $$ begin
  if (select count(*) from public.use_cases) <> 1 then raise exception 'member deleted a use case'; end if;
end $$;

-- Storage: object paths start with the company id.
insert into storage.objects (bucket_id, name) values ('documents', :'acme' || '/' || :'uc' || '/f/a.pdf');
select pg_temp.login('00000000-0000-0000-0000-00000000000c', 'eve@other.test');
do $$ begin
  if (select count(*) from storage.objects) <> 0 then raise exception 'eve sees acme files'; end if;
end $$;

-- A document cannot point at another use case's document type.
select pg_temp.login('00000000-0000-0000-0000-00000000000a', 'alice@acme.test');
insert into public.use_cases (company_id, name) values (:'acme', 'Receipts') returning id as uc2 \gset
select set_config('test.uc2', :'uc2', false);
do $$ begin
  begin
    insert into public.documents (use_case_id, company_id, filename, mime_type, storage_path, document_type_id)
      values (current_setting('test.uc2')::uuid, current_setting('test.uc2')::uuid, 'b.pdf', 'application/pdf', 'x/b.pdf',
              (select id from public.document_types limit 1));
    raise exception 'cross use case type accepted';
  exception when check_violation then null;
  end;
end $$;

reset role;
select 'ALL POLICY CHECKS PASSED' as result;
