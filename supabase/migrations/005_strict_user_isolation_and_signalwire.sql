-- 005_strict_user_isolation_and_signalwire.sql
-- Hardens multi-user isolation so User A can never read, modify, or interfere with User B's
-- numbers, wallet, calls, SMS, contacts, scripts, voices, or account settings, and enforces
-- that all purchased/assigned phone numbers come strictly from SignalWire.

-- 1. Store per-user active voice selection on user_wallets so User A never overwrites User B's voice
alter table public.user_wallets
  add column if not exists active_voice_doc_id uuid references public.cloned_voices(id) on delete set null;

-- 2. Enforce SignalWire-only provider and global uniqueness on active owned phone numbers
-- (Prevents two users from claiming or owning the same active SignalWire phone number)
create unique index if not exists idx_phone_numbers_unique_active_number
  on public.phone_numbers(phone_number)
  where status = 'active';

create or replace function public.enforce_phone_number_ownership_and_signalwire()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.telephony_provider is distinct from 'signalwire' then
    raise exception 'All user phone numbers must be provisioned from SignalWire.';
  end if;

  if tg_op = 'INSERT' then
    if new.owner_user_id is null then
      new.owner_user_id := new.purchased_by;
    end if;
    if current_user in ('authenticated', 'anon') and new.owner_user_id is distinct from auth.uid() then
      raise exception 'You can only register phone numbers owned by your own account.';
    end if;
    return new;
  end if;

  if tg_op = 'UPDATE' then
    if current_user in ('authenticated', 'anon') then
      if new.owner_user_id is distinct from old.owner_user_id
         or new.purchased_by is distinct from old.purchased_by
         or new.phone_number is distinct from old.phone_number
         or new.workspace_id is distinct from old.workspace_id then
        raise exception 'Phone number ownership and identity cannot be transferred or altered directly.';
      end if;
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_enforce_phone_number_ownership_and_signalwire on public.phone_numbers;
create trigger trg_enforce_phone_number_ownership_and_signalwire
  before insert or update on public.phone_numbers
  for each row execute function public.enforce_phone_number_ownership_and_signalwire();

-- 3. Protect user_wallets from direct tampering by authenticated clients outside SECURITY DEFINER RPCs
create or replace function public.protect_user_wallet_direct_mutation()
returns trigger
language plpgsql
as $$
begin
  if current_user in ('authenticated', 'anon') then
    raise exception 'Wallet balances can only be updated by server billing functions or direct database administration.';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_protect_user_wallet_direct_mutation on public.user_wallets;
create trigger trg_protect_user_wallet_direct_mutation
  before insert or update or delete on public.user_wallets
  for each row execute function public.protect_user_wallet_direct_mutation();

-- 4. Update set_user_active_phone_number to strictly require SignalWire ownership by auth.uid()
create or replace function public.set_user_active_phone_number(
  p_workspace_id uuid,
  p_phone_number text,
  p_provider text default 'signalwire'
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
    and pn.telephony_provider = 'signalwire'
    and pn.owner_user_id = v_uid
  limit 1;

  if v_owned is null then
    raise exception 'You can only select an active SignalWire phone number that you own';
  end if;

  perform public.ensure_user_wallet(p_workspace_id, v_uid);

  update public.user_wallets
  set active_phone_number = v_owned.phone_number,
      active_telephony_provider = 'signalwire',
      updated_at = now()
  where workspace_id = p_workspace_id
    and user_id = v_uid;

  return jsonb_build_object(
    'ok', true,
    'active_phone_number', v_owned.phone_number,
    'active_telephony_provider', 'signalwire'
  );
end;
$$;

-- 5. Per-user active voice RPC (prevents User A from changing User B's selected voice)
create or replace function public.set_user_active_voice(
  p_workspace_id uuid,
  p_voice_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_voice record;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  perform public.ensure_user_wallet(p_workspace_id, v_uid);

  if p_voice_id is not null then
    select * into v_voice
    from public.cloned_voices cv
    where cv.id = p_voice_id
      and cv.workspace_id = p_workspace_id
      and cv.owner_id = v_uid
    limit 1;

    if v_voice is null then
      raise exception 'You can only select a voice owned by your account';
    end if;

    if v_voice.verification_status <> 'verified' or v_voice.consent_accepted is not true then
      raise exception 'Voice must be verified with recorded consent before selection';
    end if;
  end if;

  update public.user_wallets
  set active_voice_doc_id = p_voice_id,
      updated_at = now()
  where workspace_id = p_workspace_id
    and user_id = v_uid;

  return jsonb_build_object('ok', true, 'active_voice_doc_id', p_voice_id);
end;
$$;

-- 6. Tighten debit_user_wallet and refund_user_wallet so authenticated users can ONLY debit/refund their OWN wallet
create or replace function public.debit_user_wallet(
  p_workspace_id uuid,
  p_user_id uuid,
  p_amount_cents numeric,
  p_event_type text,
  p_provider text default 'signalwire',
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

  if v_caller is not null and v_caller <> p_user_id then
    raise exception 'Not authorized to debit another user wallet';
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
    coalesce(p_provider, 'signalwire'),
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

create or replace function public.refund_user_wallet(
  p_workspace_id uuid,
  p_user_id uuid,
  p_amount_cents integer,
  p_provider text default 'signalwire',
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
    raise exception 'Not authorized to refund another user wallet';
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
    coalesce(p_provider, 'signalwire'), coalesce(p_reference_id, ''), coalesce(p_description, 'Automatic refund'),
    coalesce(v_caller, p_user_id)
  );

  return jsonb_build_object(
    'ok', true,
    'balance_cents', v_new_balance,
    'balance_usd', round((v_new_balance::numeric / 100.0), 4)
  );
end;
$$;

-- 7. Strict Per-User Row Level Security across contacts, scripts, SMS, phone_numbers, and members
-- Contacts: User A can ONLY read/insert/update/delete User A's own contacts
drop policy if exists "contacts_member_select" on public.contacts;
create policy "contacts_own_select" on public.contacts
  for select to authenticated
  using (public.is_active_member(workspace_id) and created_by = auth.uid());

drop policy if exists "contacts_member_insert" on public.contacts;
create policy "contacts_own_insert" on public.contacts
  for insert to authenticated
  with check (public.is_active_member(workspace_id) and created_by = auth.uid());

drop policy if exists "contacts_member_update" on public.contacts;
create policy "contacts_own_update" on public.contacts
  for update to authenticated
  using (public.is_active_member(workspace_id) and created_by = auth.uid())
  with check (public.is_active_member(workspace_id) and created_by = auth.uid());

drop policy if exists "contacts_member_delete" on public.contacts;
create policy "contacts_own_delete" on public.contacts
  for delete to authenticated
  using (public.is_active_member(workspace_id) and created_by = auth.uid());

-- Voice scripts: User A can ONLY read/insert/update/delete User A's own scripts
drop policy if exists "voice_scripts_member_select" on public.voice_scripts;
create policy "voice_scripts_own_select" on public.voice_scripts
  for select to authenticated
  using (public.is_active_member(workspace_id) and created_by = auth.uid());

drop policy if exists "voice_scripts_member_insert" on public.voice_scripts;
create policy "voice_scripts_own_insert" on public.voice_scripts
  for insert to authenticated
  with check (public.is_active_member(workspace_id) and created_by = auth.uid());

drop policy if exists "voice_scripts_member_update" on public.voice_scripts;
create policy "voice_scripts_own_update" on public.voice_scripts
  for update to authenticated
  using (public.is_active_member(workspace_id) and created_by = auth.uid())
  with check (public.is_active_member(workspace_id) and created_by = auth.uid());

drop policy if exists "voice_scripts_member_delete" on public.voice_scripts;
create policy "voice_scripts_own_delete" on public.voice_scripts
  for delete to authenticated
  using (public.is_active_member(workspace_id) and created_by = auth.uid());

-- SMS messages: User A can ONLY read/insert SMS owned by User A
drop policy if exists "sms_messages_member_select" on public.sms_messages;
create policy "sms_messages_own_select" on public.sms_messages
  for select to authenticated
  using (
    public.is_active_member(workspace_id)
    and (
      owner_user_id = auth.uid()
      or (owner_user_id is null and handled_by_uid = auth.uid())
    )
  );

drop policy if exists "sms_messages_member_insert" on public.sms_messages;
create policy "sms_messages_own_insert" on public.sms_messages
  for insert to authenticated
  with check (
    public.is_active_member(workspace_id)
    and owner_user_id = auth.uid()
    and (handled_by_uid is null or handled_by_uid = auth.uid())
  );

-- Workspace members: regular users only see their own membership row; owners/admins manage team
drop policy if exists "members_workspace_select" on public.workspace_members;
create policy "members_own_or_admin_select" on public.workspace_members
  for select to authenticated
  using (
    user_id = auth.uid()
    or public.has_workspace_role(workspace_id, array['owner', 'admin'])
  );

-- Phone numbers: strictly SignalWire and strictly owner-only mutations
drop policy if exists "phone_numbers_owner_insert" on public.phone_numbers;
create policy "phone_numbers_owner_insert" on public.phone_numbers
  for insert to authenticated
  with check (
    public.is_active_member(workspace_id)
    and purchased_by = auth.uid()
    and owner_user_id = auth.uid()
    and telephony_provider = 'signalwire'
  );

drop policy if exists "phone_numbers_owner_update" on public.phone_numbers;
create policy "phone_numbers_owner_update" on public.phone_numbers
  for update to authenticated
  using (
    public.is_active_member(workspace_id)
    and owner_user_id = auth.uid()
  )
  with check (
    public.is_active_member(workspace_id)
    and owner_user_id = auth.uid()
    and telephony_provider = 'signalwire'
  );
