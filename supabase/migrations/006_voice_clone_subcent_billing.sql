-- 006_voice_clone_subcent_billing.sql
-- 1. Remove voice verification requirement from set_user_active_voice so users can clone and use voices immediately.
-- 2. Enable exact 4-decimal USD ($0.0001 precision) sub-cent billing on user_wallets.balance_usd
--    so $0.004 extra voice clones and $0.012 SMS segments deduct accurately from prepaid balances.

-- Allow users to select any voice they own without requiring live verification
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
  end if;

  update public.user_wallets
  set active_voice_doc_id = p_voice_id,
      updated_at = now()
  where workspace_id = p_workspace_id
    and user_id = v_uid;

  return jsonb_build_object('ok', true, 'active_voice_doc_id', p_voice_id);
end;
$$;

-- Preserve 4-decimal balance_usd precision when updated via sub-cent RPCs or direct DB edits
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
      new.balance_usd := round(greatest(0, new.balance_usd), 4);
      new.balance_cents := greatest(0, floor(new.balance_usd * 100)::integer);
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

  if new.balance_usd is distinct from old.balance_usd and new.balance_cents = old.balance_cents then
    new.balance_usd := round(greatest(0, new.balance_usd), 4);
    new.balance_cents := greatest(0, floor(new.balance_usd * 100)::integer);
  elsif new.balance_cents is distinct from old.balance_cents and new.balance_usd = old.balance_usd then
    new.balance_cents := greatest(0, new.balance_cents);
    new.balance_usd := round((new.balance_cents::numeric / 100.0), 4);
  else
    new.balance_usd := round(greatest(0, coalesce(new.balance_usd, 0)), 4);
    new.balance_cents := greatest(0, floor(new.balance_usd * 100)::integer);
  end if;

  v_delta := new.balance_cents - old.balance_cents;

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

-- Support exact fractional-cent debits (e.g. 0.4 cents = $0.004 for extra voice clones, 1.2 cents = $0.012 for SMS)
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
  v_charge_cents numeric(12, 4);
  v_charge_usd numeric(12, 4);
  v_actual_debit_cents numeric(12, 4);
  v_actual_debit_usd numeric(12, 4);
  v_new_balance_usd numeric(12, 4);
  v_new_balance_cents integer;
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

  v_charge_cents := round(p_amount_cents::numeric, 4);
  v_charge_usd := round((v_charge_cents / 100.0), 4);

  perform public.ensure_user_wallet(p_workspace_id, p_user_id);

  select * into v_wallet
  from public.user_wallets
  where workspace_id = p_workspace_id
    and user_id = p_user_id
  for update;

  if v_charge_usd <= 0 then
    return jsonb_build_object(
      'ok', true,
      'debited_cents', 0,
      'balance_cents', v_wallet.balance_cents,
      'balance_usd', v_wallet.balance_usd,
      'low_balance_threshold_cents', v_wallet.low_balance_threshold_cents,
      'low_balance', v_wallet.balance_cents <= v_wallet.low_balance_threshold_cents,
      'exhausted', v_wallet.balance_usd <= 0,
      'just_triggered_low_alert', false
    );
  end if;

  if v_wallet.balance_usd < v_charge_usd then
    if not p_allow_partial_clamp then
      return jsonb_build_object(
        'ok', false,
        'error', 'insufficient_balance',
        'required_cents', v_charge_cents,
        'balance_cents', v_wallet.balance_cents,
        'balance_usd', v_wallet.balance_usd,
        'low_balance_threshold_cents', v_wallet.low_balance_threshold_cents,
        'low_balance', v_wallet.balance_cents <= v_wallet.low_balance_threshold_cents,
        'exhausted', v_wallet.balance_usd <= 0
      );
    end if;
    v_actual_debit_usd := v_wallet.balance_usd;
    v_actual_debit_cents := round(v_actual_debit_usd * 100.0, 4);
  else
    v_actual_debit_usd := v_charge_usd;
    v_actual_debit_cents := v_charge_cents;
  end if;

  v_new_balance_usd := greatest(0, round(v_wallet.balance_usd - v_actual_debit_usd, 4));
  v_new_balance_cents := greatest(0, floor(v_new_balance_usd * 100)::integer);
  v_was_low := v_wallet.low_balance_notified;
  v_is_low := v_new_balance_cents <= v_wallet.low_balance_threshold_cents;
  v_exhausted := v_new_balance_usd <= 0;

  if v_is_low and not v_was_low then
    v_just_triggered_low := true;
  end if;

  perform set_config('app.skip_wallet_audit_trigger', 'on', true);

  update public.user_wallets
  set balance_usd = v_new_balance_usd,
      balance_cents = v_new_balance_cents,
      total_spent_cents = total_spent_cents + v_actual_debit_cents,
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
    -v_actual_debit_cents,
    v_new_balance_cents,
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
      'Your prepaid balance has reached $0.00. Outbound calls, SMS, and purchases are paused until your balance is topped up.'
    );
  elsif v_just_triggered_low then
    insert into public.user_notifications (
      workspace_id, user_id, kind, title, message
    ) values (
      p_workspace_id,
      p_user_id,
      'low_balance',
      format('Low Balance Alert ($%s left)', to_char(v_new_balance_usd, 'FM999999990.00')),
      format(
        'Your balance has reached $%s (at or below your $%s alert threshold). Request a top-up now so your calling and SMS stay active.',
        to_char(v_new_balance_usd, 'FM999999990.00'),
        to_char(v_wallet.low_balance_threshold_cents::numeric / 100.0, 'FM999999990.00')
      )
    );
  end if;

  return jsonb_build_object(
    'ok', true,
    'debited_cents', v_actual_debit_cents,
    'balance_cents', v_new_balance_cents,
    'balance_usd', v_new_balance_usd,
    'low_balance_threshold_cents', v_wallet.low_balance_threshold_cents,
    'low_balance', v_is_low,
    'exhausted', v_exhausted,
    'just_triggered_low_alert', v_just_triggered_low
  );
end;
$$;
