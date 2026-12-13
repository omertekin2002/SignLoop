-- Performance: fewer round trips and fewer full scans on hot paths. Every derived column added here
-- is kept in step by the database itself (triggers), so no writer, old or new, can leave it stale.

-- 1. Chat admission in one statement. claimChatAdmission used to run eight statements in a
--    transaction (BEGIN, the lock, two cleanups, the state read, two inserts, COMMIT). This function
--    does the same work under the same transaction-scoped lock: it prunes expired slots and stale
--    budgets, reads the state ADMISSION_STATE_SQL reads, admits exactly when
--    admissionRejection (lib/server-db.ts) would return null, and records the claim only then. It
--    returns the state as read before the claim, so the caller reports the quota as it did before.
--    A VOLATILE function takes a fresh snapshot for each statement, so after waiting on the lock it
--    sees the claims committed by whoever held it.
create or replace function claim_chat_admission(
  p_principal text,
  p_token uuid,
  p_hourly_limit integer,
  p_concurrency integer,
  p_global_daily_limit integer,
  p_global_concurrency integer
) returns table (
  admitted boolean,
  active integer,
  own integer,
  daily integer,
  hourly integer,
  db_now double precision,
  hour_resets_at double precision,
  day_resets_at double precision,
  own_slot_frees_at double precision,
  any_slot_frees_at double precision
) language plpgsql volatile as $$
begin
  perform pg_advisory_xact_lock(736194822);
  delete from chat_admissions where expires_at <= now();
  delete from chat_request_budgets where window_start < now() - interval '2 days';
  select
    (select count(*)::integer from chat_admissions a where a.expires_at > now()),
    (select count(*)::integer from chat_admissions a
      where a.principal = p_principal and a.expires_at > now()),
    coalesce((select b.requests from chat_request_budgets b
      where b.bucket = 'global'
        and b.window_start = (date_trunc('day', now() at time zone 'UTC') at time zone 'UTC')), 0),
    coalesce((select b.requests from chat_request_budgets b
      where b.bucket = p_principal and b.window_start = date_trunc('hour', now())), 0),
    extract(epoch from now())::float8,
    extract(epoch from date_trunc('hour', now()) + interval '1 hour')::float8,
    extract(epoch from (date_trunc('day', now() at time zone 'UTC') at time zone 'UTC')
      + interval '24 hours')::float8,
    extract(epoch from (select min(a.expires_at) from chat_admissions a
      where a.principal = p_principal and a.expires_at > now()))::float8,
    extract(epoch from (select min(a.expires_at) from chat_admissions a
      where a.expires_at > now()))::float8
  into active, own, daily, hourly, db_now, hour_resets_at, day_resets_at,
    own_slot_frees_at, any_slot_frees_at;

  -- admissionRejection: the day, then the hour, then the caller's slots or the service's slots.
  admitted := daily < p_global_daily_limit
    and hourly < p_hourly_limit
    and own < p_concurrency
    and active < p_global_concurrency;

  if admitted then
    insert into chat_request_budgets as b (bucket, window_start, requests)
    values
      ('global', (date_trunc('day', now() at time zone 'UTC') at time zone 'UTC'), 1),
      (p_principal, date_trunc('hour', now()), 1)
    on conflict (bucket, window_start) do update set requests = b.requests + 1;
    insert into chat_admissions (token, principal, expires_at)
    values (p_token, p_principal, now() + interval '360 seconds');
  end if;
  return next;
end
$$;

-- 2. The contract text's identity and its analysis coverage, stored with the text.
--    text_revision is exactly CONTRACT_CONTENT_REVISION in lib/server-db.ts ('sha256:' and the hex
--    SHA-256 of the UTF-8 text; the built-in sha256() and pgcrypto's digest() agree), so readers can
--    use coalesce(text_revision, <that expression>) instead of hashing up to 2 MB per read. The
--    trigger recomputes it whenever the text (or the revision itself) is written, by any statement.
--    analysis_coverage_json is written by the application (the segmentation lives in TypeScript)
--    and records the revision and segmentation key it was computed for; readers ignore it unless
--    both still match, so it can never describe other text.
alter table contracts
  add column if not exists text_revision text,
  add column if not exists analysis_coverage_json jsonb;

create or replace function contracts_sync_text_revision() returns trigger
language plpgsql as $$
begin
  new.text_revision := case
    when new.text_content is null then null
    else 'sha256:' || encode(sha256(convert_to(new.text_content, 'UTF8')), 'hex')
  end;
  return new;
end
$$;

-- Backfill before the trigger exists, so each row is hashed once. A null revision is always safe
-- (readers fall back to hashing the text), so a write racing this statement can only leave one.
update contracts
set text_revision = 'sha256:' || encode(sha256(convert_to(text_content, 'UTF8')), 'hex')
where text_content is not null
  and text_content <> ''
  and text_revision is null;

drop trigger if exists contracts_text_revision on contracts;
create trigger contracts_text_revision
  before insert or update of text_content, text_revision on contracts
  for each row execute function contracts_sync_text_revision();

-- 3. The contract a saved chat is about, stored on the thread. The rule is unchanged: the
--    focusContractId on the thread's earliest user message (by position) that carries one, as
--    text exactly as stored. Triggers on chat_messages recompute it for a thread whenever a row
--    that could decide it is inserted, deleted, or changes role, position, thread or focus, so
--    every writer (the append, interrupted-turn retries, raw SQL) keeps it current.
alter table chat_threads add column if not exists focus_contract_id text;

create or replace function refresh_chat_thread_focus(p_thread uuid) returns void
language sql volatile as $$
  update chat_threads t
  set focus_contract_id = f.focus
  from (
    select (
      select m.metadata_json->>'focusContractId'
      from chat_messages m
      where m.thread_id = p_thread
        and m.role = 'user'
        and m.metadata_json->>'focusContractId' is not null
      order by m.position asc
      limit 1
    ) as focus
  ) f
  where t.id = p_thread
    and t.focus_contract_id is distinct from f.focus;
$$;

create or replace function chat_messages_sync_thread_focus() returns trigger
language plpgsql as $$
begin
  if tg_op in ('UPDATE', 'DELETE') then
    perform refresh_chat_thread_focus(old.thread_id);
  end if;
  if tg_op = 'INSERT' or (tg_op = 'UPDATE' and new.thread_id is distinct from old.thread_id) then
    perform refresh_chat_thread_focus(new.thread_id);
  end if;
  return null;
end
$$;

drop trigger if exists chat_messages_focus_insert on chat_messages;
create trigger chat_messages_focus_insert
  after insert on chat_messages
  for each row
  when (new.role = 'user' and new.metadata_json->>'focusContractId' is not null)
  execute function chat_messages_sync_thread_focus();

drop trigger if exists chat_messages_focus_delete on chat_messages;
create trigger chat_messages_focus_delete
  after delete on chat_messages
  for each row
  when (old.role = 'user' and old.metadata_json->>'focusContractId' is not null)
  execute function chat_messages_sync_thread_focus();

drop trigger if exists chat_messages_focus_update on chat_messages;
create trigger chat_messages_focus_update
  after update on chat_messages
  for each row
  when (
    old.thread_id is distinct from new.thread_id
    or old.role is distinct from new.role
    or old.position is distinct from new.position
    or (old.metadata_json->>'focusContractId') is distinct from (new.metadata_json->>'focusContractId')
  )
  execute function chat_messages_sync_thread_focus();

update chat_threads t
set focus_contract_id = (
  select m.metadata_json->>'focusContractId'
  from chat_messages m
  where m.thread_id = t.id
    and m.role = 'user'
    and m.metadata_json->>'focusContractId' is not null
  order by m.position asc
  limit 1
)
where exists (
  select 1 from chat_messages m
  where m.thread_id = t.id
    and m.role = 'user'
    and m.metadata_json->>'focusContractId' is not null
);

-- A contract's chats: `where user_id = $1 and focus_contract_id = $2 order by updated_at desc`.
create index if not exists chat_threads_user_focus_updated_idx
  on chat_threads (user_id, focus_contract_id, updated_at desc)
  where focus_contract_id is not null;

-- 4. A saved turn by its client turn id (findChatTurn: `thread_id = $1 and
--    metadata_json->>'turnId' = $3`). The equality implies the partial predicate, so the planner
--    uses this index without the query restating it; only messages carrying a turn id are indexed.
create index if not exists chat_messages_thread_turn_id_idx
  on chat_messages (thread_id, (metadata_json->>'turnId'))
  where (metadata_json->>'turnId') is not null;

-- 5. A contract's analyses newest first, with the id tiebreak every query orders by
--    (`order by created_at desc, id desc`), so the latest analysis is one index probe and history
--    pages need no sort. It supersedes analyses_contract_id_created_at_idx (007), its left prefix.
create index if not exists analyses_contract_created_id_idx
  on analyses (contract_id, created_at desc, id desc);
drop index if exists analyses_contract_id_created_at_idx;
