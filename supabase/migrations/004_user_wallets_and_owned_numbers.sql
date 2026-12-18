-- 004_user_wallets_and_owned_numbers.sql
-- Per-user prepaid wallets, direct-DB balance sync, usage ledger, low-balance ($4) notifications,
-- and per-user phone number ownership with atomic balance enforcement RPCs.

-- 1. Per-user owned phone numbers: add owner_user_id and backfill from purchased_by
alter table public.phone_numbers
  add column if not exists owner_user_id uuid references auth.users(id) on delete cascade;

update public.phone_numbers
set owner_user_id = purchased_by
where owner_user_id is null;

create index if not exists idx_phone_numbers_ws_owner
  on public.phone_numbers(workspace_id, owner_user_id, created_at desc);

create index if not exists idx_phone_numbers_active_number
  on public.phone_numbers(phone_number)
  where status = 'active';

-- 2. Track owning phone line on sms_messages and call_logs
alter table public.sms_messages
  add column if not exists owner_user_id uuid references auth.users(id),
  add column if not exists from_phone text not null default '',
  add column if not exists to_phone text not null default '';

update public.sms_messages
set owner_user_id = handled_by_uid
where owner_user_id is null
  and handled_by_uid is not null;

create index if not exists idx_sms_messages_ws_owner
  on public.sms_messages(workspace_id, owner_user_id, created_at desc);

alter table public.call_logs
  add column if not exists from_phone text not null default '';

-- 3. Per-user prepaid wallets (admin can edit balance_usd OR balance_cents directly in DB)
create table if not exists public.user_wallets (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  email text not null default '',
  display_name text not null default '',
  balance_usd numeric(12, 4) not null default 0 check (balance_usd >= 0),
  balance_cents integer not null default 0 check (balance_cents >= 0),
  total_topped_up_cents integer not null default 0 check (total_topped_up_cents >= 0),
  total_spent_cents numeric(12, 4) not null default 0 check (total_spent_cents >= 0),
  low_balance_threshold_cents integer not null default 400 check (low_balance_threshold_cents >= 0),
  low_balance_notified boolean not null default false,
  low_balance_notified_at timestamptz,
  topup_requested boolean not null default false,
  topup_requested_amount_cents integer not null default 2000 check (topup_requested_amount_cents >= 0),
  topup_requested_at timestamptz,
  topup_request_note text not null default '',
  active_phone_number text not null default '',
  active_telephony_provider text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, user_id)
);

create index if not exists idx_user_wallets_ws on public.user_wallets(workspace_id, created_at asc);
create index if not exists idx_user_wallets_user on public.user_wallets(user_id);

-- 4. Usage & top-up ledger
create table if not exists public.usage_ledger (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  event_type text not null check (event_type in ('topup', 'call', 'sms', 'number_purchase', 'voice_tts', 'refund', 'adjustment')),
  amount_cents numeric(12, 4) not null,
  balance_after_cents integer not null check (balance_after_cents >= 0),
  provider text not null default '',
  reference_id text not null default '',
  description text not null default '',
  metadata jsonb not null default '{}'::jsonb,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now()
);

create index if not exists idx_usage_ledger_ws_user
  on public.usage_ledger(workspace_id, user_id, created_at desc);

-- 5. Persistent user notifications (low balance <= $4, zero balance cutoff, top-up completed, top-up requested)
create table if not exists public.user_notifications (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (kind in ('low_balance', 'zero_balance', 'topup_completed', 'topup_request', 'number_purchased')),
  title text not null check (char_length(title) between 1 and 160),
  message text not null check (char_length(message) between 1 and 1000),
  read boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists idx_user_notifications_ws_user
  on public.user_notifications(workspace_id, user_id, created_at desc);

-- 6. Trigger to keep balance_usd and balance_cents synced when admin edits user_wallets directly in Supabase Table Editor / SQL
create or replace function public.sync_user_wallet_balance()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_delta integer := 0;
begin
  if tg_op = 'INSERT' then
    if new.balance_usd is not null and new.balance_usd > 0 and coalesce(new.balance_cents, 0) = 0 then
      new.balance_cents := greatest(0, round(new.balance_usd * 100)::integer);
    else
      new.balance_cents := greatest(0, coalesce(new.balance_cents, 0));
      new.balance_usd := round((new.balance_cents::numeric / 100.0), 4);
    end if;
    if new.balance_cents > 0 and new.total_topped_up_cents = 0 then
      new.total_topped_up_cents := new.balance_cents;
    end if;
    new.low_balance_notified := (new.balance_cents <= new.low_balance_threshold_cents and new.total_topped_up_cents > 0);
    new.updated_at := now();
    return new;
  end if;

  -- On UPDATE: detect whether admin edited balance_usd directly in Table Editor or code updated balance_cents
  if new.balance_usd is distinct from old.balance_usd and new.balance_cents = old.balance_cents then
    new.balance_cents := greatest(0, round(new.balance_usd * 100)::integer);
    new.balance_usd := round((new.balance_cents::numeric / 100.0), 4);
  elsif new.balance_cents is distinct from old.balance_cents then
    new.balance_cents := greatest(0, new.balance_cents);
    new.balance_usd := round((new.balance_cents::numeric / 100.0), 4);
  end if;

  v_delta := new.balance_cents - old.balance_cents;

  -- If balance was increased directly in DB, record top-up stats and clear pending request / alert
  if v_delta > 0 then
    if new.total_topped_up_cents = old.total_topped_up_cents then
      new.total_topped_up_cents := old.total_topped_up_cents + v_delta;
    end if;
    new.topup_requested := false;
    new.topup_request_note := '';
    if new.balance_cents > new.low_balance_threshold_cents then
      new.low_balance_notified := false;
      new.low_balance_notified_at := null;
    end if;
  end if;

  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists trg_sync_user_wallet_balance on public.user_wallets;
create trigger trg_sync_user_wallet_balance
  before insert or update on public.user_wallets
  for each row execute function public.sync_user_wallet_balance();

-- 7. After-update trigger so direct DB top-ups also write a ledger entry & notify the user automatically
create or replace function public.log_direct_db_wallet_topup()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_delta integer := new.balance_cents - old.balance_cents;
  v_skip text := coalesce(current_setting('app.skip_wallet_audit_trigger', true), '');
begin
  if v_skip = 'on' then
    return new;
  end if;

  if v_delta > 0 then
    insert into public.usage_ledger (
      workspace_id, user_id, event_type, amount_cents, balance_after_cents,
      provider, description
    ) values (
      new.workspace_id, new.user_id, 'topup', v_delta, new.balance_cents,
      'database',
      format('Direct database top-up of $%s', to_char(v_delta::numeric / 100.0, 'FM999999990.00'))
    );

    insert into public.user_notifications (
      workspace_id, user_id, kind, title, message
    ) values (
      new.workspace_id, new.user_id, 'topup_completed',
      'Balance Topped Up',
      format(
        'Your wallet was topped up by $%s. New available balance: $%s.',
        to_char(v_delta::numeric / 100.0, 'FM999999990.00'),
        to_char(new.balance_cents::numeric / 100.0, 'FM999999990.00')
      )
    );
  end if;

  return new;
end;
$$;

drop trigger if exists trg_log_direct_db_wallet_topup on public.user_wallets;
create trigger trg_log_direct_db_wallet_topup
  after update of balance_cents on public.user_wallets
  for each row
  when (new.balance_cents > old.balance_cents)
  execute function public.log_direct_db_wallet_topup();

-- 8. Backfill wallets for all existing workspace_members
insert into public.user_wallets (workspace_id, user_id, email, display_name)
select wm.workspace_id, wm.user_id, wm.email, wm.display_name
from public.workspace_members wm
on conflict (workspace_id, user_id) do update
  set email = excluded.email,
      display_name = excluded.display_name;

-- Auto-create wallet whenever a new workspace_member joins
create or replace function public.auto_create_member_wallet()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.user_wallets (workspace_id, user_id, email, display_name)
  values (new.workspace_id, new.user_id, coalesce(new.email, ''), coalesce(new.display_name, ''))
  on conflict (workspace_id, user_id) do update
    set email = excluded.email,
        display_name = excluded.display_name;
  return new;
end;
$$;

drop trigger if exists trg_auto_create_member_wallet on public.workspace_members;
create trigger trg_auto_create_member_wallet
  after insert or update of email, display_name on public.workspace_members
  for each row execute function public.auto_create_member_wallet();

-- 9. Atomic RPC: ensure_user_wallet
create or replace function public.ensure_user_wallet(p_workspace_id uuid, p_user_id uuid default null)
returns public.user_wallets
language plpgsql
security definer
set search_path = public
as $$
declare
  v_caller uuid := auth.uid();
  v_target uuid := coalesce(p_user_id, auth.uid());
  v_mem record;
  v_wallet public.user_wallets;
begin
  if v_target is null then
    raise exception 'Authentication required';
  end if;

  if v_caller is not null and v_caller <> v_target then
    if not public.has_workspace_role(p_workspace_id, array['owner', 'admin']) then
      raise exception 'Only workspace owners or admins can access another member wallet';
    end if;
  end if;

  select * into v_mem
  from public.workspace_members wm
  where wm.workspace_id = p_workspace_id
    and wm.user_id = v_target
  limit 1;

  if v_mem is null then
    raise exception 'Workspace membership not found';
  end if;

  insert into public.user_wallets (workspace_id, user_id, email, display_name)
  values (p_workspace_id, v_target, coalesce(v_mem.email, ''), coalesce(v_mem.display_name, ''))
  on conflict (workspace_id, user_id) do update
    set email = coalesce(nullif(excluded.email, ''), user_wallets.email),
        display_name = coalesce(nullif(excluded.display_name, ''), user_wallets.display_name)
  returning * into v_wallet;

  return v_wallet;
end;
$$;

-- 10. Atomic RPC: debit_user_wallet (prevents overspending; triggers $4 low-balance alert)
create or replace function public.debit_user_wallet(
  p_workspace_id uuid,
  p_user_id uuid,
  p_amount_cents numeric,
  p_event_type text,
  p_provider text default '',
  p_reference_id text default '',
  p_description text default '',
  p_metadata jsonb default '{}'::jsonb,
  p_allow_partial_clamp boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_caller uuid := auth.uid();
  v_wallet public.user_wallets;
  v_charge_cents integer;
  v_actual_debit integer;
  v_new_balance integer;
  v_was_low boolean;
  v_is_low boolean;
  v_just_triggered_low boolean := false;
  v_exhausted boolean := false;
begin
  if p_user_id is null then
    raise exception 'user_id is required';
  end if;

  -- Enforce that authenticated client calls can only debit their own wallet (service role has auth.uid() is null)
  if v_caller is not null and v_caller <> p_user_id then
    if not public.has_workspace_role(p_workspace_id, array['owner', 'admin']) then
      raise exception 'Not authorized to debit this wallet';
    end if;
  end if;

  if p_amount_cents is null or p_amount_cents < 0 then
    raise exception 'Debit amount must be >= 0';
  end if;

  v_charge_cents := ceil(p_amount_cents)::integer;

  perform public.ensure_user_wallet(p_workspace_id, p_user_id);

  select * into v_wallet
  from public.user_wallets
  where workspace_id = p_workspace_id
    and user_id = p_user_id
  for update;

  if v_charge_cents = 0 then
    return jsonb_build_object(
      'ok', true,
      'debited_cents', 0,
      'balance_cents', v_wallet.balance_cents,
      'balance_usd', round((v_wallet.balance_cents::numeric / 100.0), 4),
      'low_balance_threshold_cents', v_wallet.low_balance_threshold_cents,
      'low_balance', v_wallet.balance_cents <= v_wallet.low_balance_threshold_cents,
      'exhausted', v_wallet.balance_cents <= 0,
      'just_triggered_low_alert', false
    );
  end if;

  if v_wallet.balance_cents < v_charge_cents then
    if not p_allow_partial_clamp then
      return jsonb_build_object(
        'ok', false,
        'error', 'insufficient_balance',
        'required_cents', v_charge_cents,
        'balance_cents', v_wallet.balance_cents,
        'balance_usd', round((v_wallet.balance_cents::numeric / 100.0), 4),
        'low_balance_threshold_cents', v_wallet.low_balance_threshold_cents,
        'low_balance', v_wallet.balance_cents <= v_wallet.low_balance_threshold_cents,
        'exhausted', v_wallet.balance_cents <= 0
      );
    end if;
    v_actual_debit := v_wallet.balance_cents;
  else
    v_actual_debit := v_charge_cents;
  end if;

  v_new_balance := greatest(0, v_wallet.balance_cents - v_actual_debit);
  v_was_low := v_wallet.low_balance_notified;
  v_is_low := v_new_balance <= v_wallet.low_balance_threshold_cents;
  v_exhausted := v_new_balance <= 0;

  if v_is_low and not v_was_low then
    v_just_triggered_low := true;
  end if;

  perform set_config('app.skip_wallet_audit_trigger', 'on', true);

  update public.user_wallets
  set balance_cents = v_new_balance,
      balance_usd = round((v_new_balance::numeric / 100.0), 4),
      total_spent_cents = total_spent_cents + v_actual_debit,
      low_balance_notified = case when v_is_low then true else low_balance_notified end,
      low_balance_notified_at = case
        when v_just_triggered_low then now()
        else low_balance_notified_at
      end,
      updated_at = now()
  where id = v_wallet.id;

  insert into public.usage_ledger (
    workspace_id, user_id, event_type, amount_cents, balance_after_cents,
    provider, reference_id, description, metadata, created_by
  ) values (
    p_workspace_id,
    p_user_id,
    p_event_type,
    -v_actual_debit,
    v_new_balance,
    coalesce(p_provider, ''),
    coalesce(p_reference_id, ''),
    coalesce(p_description, ''),
    coalesce(p_metadata, '{}'::jsonb),
    coalesce(v_caller, p_user_id)
  );

  if v_exhausted then
    insert into public.user_notifications (
      workspace_id, user_id, kind, title, message
    ) values (
      p_workspace_id,
      p_user_id,
      'zero_balance',
      'Balance Exhausted ($0.00)',
      'Your prepaid balance has reached $0.00. Outbound calls, SMS, and number purchases are paused until your balance is topped up.'
    );
  elsif v_just_triggered_low then
    insert into public.user_notifications (
      workspace_id, user_id, kind, title, message
    ) values (
      p_workspace_id,
      p_user_id,
      'low_balance',
      format('Low Balance Alert ($%s left)', to_char(v_new_balance::numeric / 100.0, 'FM999999990.00')),
      format(
        'Your balance has reached $%s (at or below your $%s alert threshold). Request a top-up now so your calling and SMS stay active.',
        to_char(v_new_balance::numeric / 100.0, 'FM999999990.00'),
        to_char(v_wallet.low_balance_threshold_cents::numeric / 100.0, 'FM999999990.00')
      )
    );
  end if;

  return jsonb_build_object(
    'ok', true,
    'debited_cents', v_actual_debit,
    'balance_cents', v_new_balance,
    'balance_usd', round((v_new_balance::numeric / 100.0), 4),
    'low_balance_threshold_cents', v_wallet.low_balance_threshold_cents,
    'low_balance', v_is_low,
    'exhausted', v_exhausted,
    'just_triggered_low_alert', v_just_triggered_low
  );
end;
$$;

-- 11. Atomic RPC: refund_user_wallet (e.g., if carrier API rejects a call/SMS/number buy after reservation)
create or replace function public.refund_user_wallet(
  p_workspace_id uuid,
  p_user_id uuid,
  p_amount_cents integer,
  p_provider text default '',
  p_reference_id text default '',
  p_description text default 'Automatic refund'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_caller uuid := auth.uid();
  v_wallet public.user_wallets;
  v_new_balance integer;
begin
  if p_amount_cents is null or p_amount_cents <= 0 then
    raise exception 'Refund amount must be positive';
  end if;

  if v_caller is not null and v_caller <> p_user_id then
    if not public.has_workspace_role(p_workspace_id, array['owner', 'admin']) then
      raise exception 'Not authorized to refund this wallet';
    end if;
  end if;

  perform public.ensure_user_wallet(p_workspace_id, p_user_id);

  select * into v_wallet
  from public.user_wallets
  where workspace_id = p_workspace_id
    and user_id = p_user_id
  for update;

  v_new_balance := v_wallet.balance_cents + p_amount_cents;

  perform set_config('app.skip_wallet_audit_trigger', 'on', true);

  update public.user_wallets
  set balance_cents = v_new_balance,
      balance_usd = round((v_new_balance::numeric / 100.0), 4),
      total_spent_cents = greatest(0, total_spent_cents - p_amount_cents),
      low_balance_notified = case
        when v_new_balance > low_balance_threshold_cents then false
        else low_balance_notified
      end,
      updated_at = now()
  where id = v_wallet.id;

  insert into public.usage_ledger (
    workspace_id, user_id, event_type, amount_cents, balance_after_cents,
    provider, reference_id, description, created_by
  ) values (
    p_workspace_id, p_user_id, 'refund', p_amount_cents, v_new_balance,
    coalesce(p_provider, ''), coalesce(p_reference_id, ''), coalesce(p_description, 'Automatic refund'),
    coalesce(v_caller, p_user_id)
  );

  return jsonb_build_object(
    'ok', true,
    'balance_cents', v_new_balance,
    'balance_usd', round((v_new_balance::numeric / 100.0), 4)
  );
end;
$$;

-- 12. Admin RPC: admin_topup_user_wallet (add $20 or custom top-up to a user's balance)
create or replace function public.admin_topup_user_wallet(
  p_workspace_id uuid,
  p_target_user_id uuid,
  p_amount_cents integer,
  p_note text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_caller uuid := auth.uid();
  v_wallet public.user_wallets;
  v_new_balance integer;
begin
  if v_caller is not null and not public.has_workspace_role(p_workspace_id, array['owner', 'admin']) then
    raise exception 'Only workspace owners or admins can top up user balances';
  end if;

  if p_amount_cents is null or p_amount_cents <= 0 or p_amount_cents > 10000000 then
    raise exception 'Top-up amount must be between $0.01 and $100,000.00';
  end if;

  perform public.ensure_user_wallet(p_workspace_id, p_target_user_id);

  select * into v_wallet
  from public.user_wallets
  where workspace_id = p_workspace_id
    and user_id = p_target_user_id
  for update;

  v_new_balance := v_wallet.balance_cents + p_amount_cents;

  perform set_config('app.skip_wallet_audit_trigger', 'on', true);

  update public.user_wallets
  set balance_cents = v_new_balance,
      balance_usd = round((v_new_balance::numeric / 100.0), 4),
      total_topped_up_cents = total_topped_up_cents + p_amount_cents,
      topup_requested = false,
      topup_request_note = '',
      low_balance_notified = case
        when v_new_balance > low_balance_threshold_cents then false
        else low_balance_notified
      end,
      low_balance_notified_at = case
        when v_new_balance > low_balance_threshold_cents then null
        else low_balance_notified_at
      end,
      updated_at = now()
  where id = v_wallet.id;

  insert into public.usage_ledger (
    workspace_id, user_id, event_type, amount_cents, balance_after_cents,
    provider, description, created_by
  ) values (
    p_workspace_id,
    p_target_user_id,
    'topup',
    p_amount_cents,
    v_new_balance,
    'admin',
    coalesce(
      nullif(trim(p_note), ''),
      format('Admin top-up of $%s', to_char(p_amount_cents::numeric / 100.0, 'FM999999990.00'))
    ),
    v_caller
  );

  insert into public.user_notifications (
    workspace_id, user_id, kind, title, message
  ) values (
    p_workspace_id,
    p_target_user_id,
    'topup_completed',
    format('Balance Topped Up (+$%s)', to_char(p_amount_cents::numeric / 100.0, 'FM999999990.00')),
    format(
      'Your balance was topped up by $%s. Available balance is now $%s.',
      to_char(p_amount_cents::numeric / 100.0, 'FM999999990.00'),
      to_char(v_new_balance::numeric / 100.0, 'FM999999990.00')
    )
  );

  return jsonb_build_object(
    'ok', true,
    'balance_cents', v_new_balance,
    'balance_usd', round((v_new_balance::numeric / 100.0), 4),
    'low_balance', v_new_balance <= v_wallet.low_balance_threshold_cents
  );
end;
$$;

-- 13. Admin RPC: admin_set_user_wallet_balance (exact balance or threshold override)
create or replace function public.admin_set_user_wallet_balance(
  p_workspace_id uuid,
  p_target_user_id uuid,
  p_new_balance_cents integer,
  p_threshold_cents integer default null,
  p_note text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_caller uuid := auth.uid();
  v_wallet public.user_wallets;
  v_delta integer;
  v_new_threshold integer;
begin
  if v_caller is not null and not public.has_workspace_role(p_workspace_id, array['owner', 'admin']) then
    raise exception 'Only workspace owners or admins can update user balances';
  end if;

  if p_new_balance_cents is null or p_new_balance_cents < 0 or p_new_balance_cents > 10000000 then
    raise exception 'Balance must be between $0.00 and $100,000.00';
  end if;

  perform public.ensure_user_wallet(p_workspace_id, p_target_user_id);

  select * into v_wallet
  from public.user_wallets
  where workspace_id = p_workspace_id
    and user_id = p_target_user_id
  for update;

  v_delta := p_new_balance_cents - v_wallet.balance_cents;
  v_new_threshold := coalesce(
    case when p_threshold_cents is not null and p_threshold_cents >= 0 then p_threshold_cents else null end,
    v_wallet.low_balance_threshold_cents
  );

  perform set_config('app.skip_wallet_audit_trigger', 'on', true);

  update public.user_wallets
  set balance_cents = p_new_balance_cents,
      balance_usd = round((p_new_balance_cents::numeric / 100.0), 4),
      low_balance_threshold_cents = v_new_threshold,
      total_topped_up_cents = case
        when v_delta > 0 then total_topped_up_cents + v_delta
        else total_topped_up_cents
      end,
      topup_requested = case when v_delta > 0 then false else topup_requested end,
      topup_request_note = case when v_delta > 0 then '' else topup_request_note end,
      low_balance_notified = (p_new_balance_cents <= v_new_threshold and total_topped_up_cents + greatest(0, v_delta) > 0),
      updated_at = now()
  where id = v_wallet.id;

  if v_delta <> 0 then
    insert into public.usage_ledger (
      workspace_id, user_id, event_type, amount_cents, balance_after_cents,
      provider, description, created_by
    ) values (
      p_workspace_id,
      p_target_user_id,
      case when v_delta > 0 then 'topup' else 'adjustment' end,
      v_delta,
      p_new_balance_cents,
      'admin',
      coalesce(nullif(trim(p_note), ''), format('Admin set balance to $%s', to_char(p_new_balance_cents::numeric / 100.0, 'FM999999990.00'))),
      v_caller
    );

    if v_delta > 0 then
      insert into public.user_notifications (
        workspace_id, user_id, kind, title, message
      ) values (
        p_workspace_id,
        p_target_user_id,
        'topup_completed',
        'Balance Updated',
        format(
          'Your balance was updated to $%s (+$%s).',
          to_char(p_new_balance_cents::numeric / 100.0, 'FM999999990.00'),
          to_char(v_delta::numeric / 100.0, 'FM999999990.00')
        )
      );
    end if;
  end if;

  return jsonb_build_object(
    'ok', true,
    'balance_cents', p_new_balance_cents,
    'balance_usd', round((p_new_balance_cents::numeric / 100.0), 4),
    'low_balance_threshold_cents', v_new_threshold
  );
end;
$$;

-- 14. User RPC: request_wallet_topup (notifies workspace owners/admins when user wants a top-up)
create or replace function public.request_wallet_topup(
  p_workspace_id uuid,
  p_requested_amount_cents integer default 2000,
  p_note text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_wallet public.user_wallets;
  v_admin record;
  v_safe_amount integer := greatest(100, least(1000000, coalesce(p_requested_amount_cents, 2000)));
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  v_wallet := public.ensure_user_wallet(p_workspace_id, v_uid);

  update public.user_wallets
  set topup_requested = true,
      topup_requested_amount_cents = v_safe_amount,
      topup_requested_at = now(),
      topup_request_note = left(coalesce(trim(p_note), ''), 300),
      updated_at = now()
  where id = v_wallet.id;

  -- Notify workspace owners/admins
  for v_admin in
    select wm.user_id
    from public.workspace_members wm
    where wm.workspace_id = p_workspace_id
      and wm.active = true
      and wm.role in ('owner', 'admin')
  loop
    insert into public.user_notifications (
      workspace_id, user_id, kind, title, message
    ) values (
      p_workspace_id,
      v_admin.user_id,
      'topup_request',
      format('Top-Up Requested ($%s)', to_char(v_safe_amount::numeric / 100.0, 'FM999999990.00')),
      format(
        '%s (%s) requested a $%s balance top-up. Current balance: $%s.%s',
        coalesce(nullif(v_wallet.display_name, ''), v_wallet.email),
        v_wallet.email,
        to_char(v_safe_amount::numeric / 100.0, 'FM999999990.00'),
        to_char(v_wallet.balance_cents::numeric / 100.0, 'FM999999990.00'),
        case when trim(coalesce(p_note, '')) <> '' then ' Note: ' || left(trim(p_note), 200) else '' end
      )
    );
  end loop;

  return jsonb_build_object(
    'ok', true,
    'topup_requested', true,
    'topup_requested_amount_cents', v_safe_amount
  );
end;
$$;

-- 15. User RPC: set_user_active_phone_number (per-user Caller ID selection)
create or replace function public.set_user_active_phone_number(
  p_workspace_id uuid,
  p_phone_number text,
  p_provider text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_owned record;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  select * into v_owned
  from public.phone_numbers pn
  where pn.workspace_id = p_workspace_id
    and pn.phone_number = trim(p_phone_number)
    and pn.status = 'active'
    and (pn.owner_user_id = v_uid or (pn.owner_user_id is null and pn.purchased_by = v_uid))
  limit 1;

  if v_owned is null then
    raise exception 'You can only select an active phone number that you own';
  end if;

  perform public.ensure_user_wallet(p_workspace_id, v_uid);

  update public.user_wallets
  set active_phone_number = v_owned.phone_number,
      active_telephony_provider = coalesce(nullif(trim(p_provider), ''), v_owned.telephony_provider),
      updated_at = now()
  where workspace_id = p_workspace_id
    and user_id = v_uid;

  return jsonb_build_object(
    'ok', true,
    'active_phone_number', v_owned.phone_number,
    'active_telephony_provider', coalesce(nullif(trim(p_provider), ''), v_owned.telephony_provider)
  );
end;
$$;

-- 16. Row Level Security on new tables and updated per-user phone_numbers policies
alter table public.user_wallets enable row level security;
alter table public.usage_ledger enable row level security;
alter table public.user_notifications enable row level security;

-- Wallets: users see their own wallet; owners/admins see all workspace wallets; mutations go through SECURITY DEFINER RPCs or DB editor
drop policy if exists "user_wallets_select" on public.user_wallets;
create policy "user_wallets_select" on public.user_wallets
  for select to authenticated
  using (
    (public.is_active_member(workspace_id) and user_id = auth.uid())
    or public.has_workspace_role(workspace_id, array['owner', 'admin'])
  );

-- Usage ledger: users see their own ledger; owners/admins see workspace ledger
drop policy if exists "usage_ledger_select" on public.usage_ledger;
create policy "usage_ledger_select" on public.usage_ledger
  for select to authenticated
  using (
    (public.is_active_member(workspace_id) and user_id = auth.uid())
    or public.has_workspace_role(workspace_id, array['owner', 'admin'])
  );

-- Notifications: users read & mark their own notifications as read
drop policy if exists "user_notifications_select" on public.user_notifications;
create policy "user_notifications_select" on public.user_notifications
  for select to authenticated
  using (public.is_active_member(workspace_id) and user_id = auth.uid());

drop policy if exists "user_notifications_update_read" on public.user_notifications;
create policy "user_notifications_update_read" on public.user_notifications
  for update to authenticated
  using (public.is_active_member(workspace_id) and user_id = auth.uid())
  with check (public.is_active_member(workspace_id) and user_id = auth.uid());

-- Phone numbers: each active user can read/insert/update ONLY their own numbers; owners/admins can read all
drop policy if exists "phone_numbers_member_select" on public.phone_numbers;
create policy "phone_numbers_member_select" on public.phone_numbers
  for select to authenticated
  using (
    public.is_active_member(workspace_id)
    and (
      owner_user_id = auth.uid()
      or (owner_user_id is null and purchased_by = auth.uid())
      or public.has_workspace_role(workspace_id, array['owner', 'admin'])
    )
  );

drop policy if exists "phone_numbers_admin_insert" on public.phone_numbers;
create policy "phone_numbers_owner_insert" on public.phone_numbers
  for insert to authenticated
  with check (
    public.is_active_member(workspace_id)
    and purchased_by = auth.uid()
    and owner_user_id = auth.uid()
  );

drop policy if exists "phone_numbers_admin_update" on public.phone_numbers;
create policy "phone_numbers_owner_update" on public.phone_numbers
  for update to authenticated
  using (
    public.is_active_member(workspace_id)
    and (
      owner_user_id = auth.uid()
      or (owner_user_id is null and purchased_by = auth.uid())
      or public.has_workspace_role(workspace_id, array['owner', 'admin'])
    )
  )
  with check (
    public.is_active_member(workspace_id)
    and (
      owner_user_id = auth.uid()
      or (owner_user_id is null and purchased_by = auth.uid())
      or public.has_workspace_role(workspace_id, array['owner', 'admin'])
    )
  );

-- 17. Enable Realtime on wallet, ledger, and notifications tables
do $$
declare
  tbl text;
  tables text[] := array[
    'user_wallets',
    'usage_ledger',
    'user_notifications'
  ];
begin
  foreach tbl in array tables loop
    if not exists (
      select 1
      from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = tbl
    ) then
      execute format('alter publication supabase_realtime add table public.%I', tbl);
    end if;
  end loop;
end;
$$;
