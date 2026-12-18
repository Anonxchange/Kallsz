-- 007_tenant_subdomains_and_branding.sql
-- Adds per-tenant subdomains and white-label personal branding so every user
-- experiences the shared server as their own private branded portal.

-- 1. Add subdomain & white-label branding columns to public.workspaces
alter table public.workspaces
  add column if not exists subdomain_slug text,
  add column if not exists brand_name text not null default '',
  add column if not exists brand_tagline text not null default '',
  add column if not exists brand_logo_url text not null default '',
  add column if not exists brand_accent_color text not null default 'teal',
  add column if not exists personal_greeting text not null default '';

-- Normalize accent color constraint
do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'workspaces_brand_accent_color_check'
  ) then
    alter table public.workspaces
      add constraint workspaces_brand_accent_color_check
      check (brand_accent_color in ('teal', 'indigo', 'emerald', 'blue', 'violet', 'rose', 'amber', 'slate'));
  end if;
end $$;

-- 2. Backfill existing workspaces with clean unique subdomain slugs and brand names
do $$
declare
  r record;
  v_base text;
  v_candidate text;
  v_suffix integer;
begin
  for r in
    select id, name, owner_name
    from public.workspaces
    where subdomain_slug is null or trim(subdomain_slug) = ''
  loop
    v_base := lower(regexp_replace(coalesce(nullif(trim(r.name), ''), nullif(trim(r.owner_name), ''), 'portal'), '[^a-z0-9]+', '-', 'g'));
    v_base := trim(both '-' from left(v_base, 24));
    if length(v_base) < 3 or v_base in ('www', 'app', 'api', 'admin', 'mail', 'auth', 'login', 'portal', 'dashboard', 'support', 'billing', 'kall', 'relaytone') then
      v_base := 'space-' || left(replace(r.id::text, '-', ''), 6);
    end if;

    v_candidate := v_base;
    v_suffix := 2;
    while exists (
      select 1 from public.workspaces w
      where lower(w.subdomain_slug) = lower(v_candidate)
        and w.id <> r.id
    ) loop
      v_candidate := left(v_base, 24) || '-' || v_suffix::text;
      v_suffix := v_suffix + 1;
    end loop;

    update public.workspaces
    set subdomain_slug = v_candidate,
        brand_name = case when trim(coalesce(brand_name, '')) = '' then coalesce(nullif(trim(name), ''), 'My Voice Portal') else brand_name end
    where id = r.id;
  end loop;
end $$;

-- Case-insensitive unique index on subdomain_slug
create unique index if not exists idx_workspaces_subdomain_slug_unique
  on public.workspaces (lower(subdomain_slug))
  where subdomain_slug is not null and trim(subdomain_slug) <> '';

-- 3. Public read-only RPC to resolve white-label branding for a subdomain login page
-- Returns ONLY non-sensitive display fields (never workspace_id, owner_id, email, or phone numbers).
create or replace function public.get_public_portal_branding(p_slug text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_slug text := lower(trim(coalesce(p_slug, '')));
  v_ws record;
begin
  if v_slug = '' or length(v_slug) > 32 or v_slug !~ '^[a-z0-9]([a-z0-9-]{1,30}[a-z0-9])?$' then
    return jsonb_build_object('matched', false);
  end if;

  select
    subdomain_slug,
    coalesce(nullif(trim(brand_name), ''), name) as resolved_brand_name,
    brand_tagline,
    brand_logo_url,
    brand_accent_color,
    personal_greeting
  into v_ws
  from public.workspaces
  where lower(subdomain_slug) = v_slug
  limit 1;

  if v_ws is null then
    return jsonb_build_object('matched', false);
  end if;

  return jsonb_build_object(
    'matched', true,
    'slug', v_ws.subdomain_slug,
    'brandName', v_ws.resolved_brand_name,
    'tagline', coalesce(v_ws.brand_tagline, ''),
    'logoUrl', coalesce(v_ws.brand_logo_url, ''),
    'accentColor', coalesce(nullif(v_ws.brand_accent_color, ''), 'teal'),
    'personalGreeting', coalesce(v_ws.personal_greeting, '')
  );
end;
$$;

grant execute on function public.get_public_portal_branding(text) to anon, authenticated;

-- 4. RPC to check if a subdomain slug is available
create or replace function public.is_subdomain_available(
  p_slug text,
  p_exclude_workspace_id uuid default null
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_slug text := lower(trim(coalesce(p_slug, '')));
begin
  if v_slug = '' or length(v_slug) < 3 or length(v_slug) > 32 or v_slug !~ '^[a-z0-9]([a-z0-9-]{1,30}[a-z0-9])?$' then
    return false;
  end if;

  return not exists (
    select 1
    from public.workspaces w
    where lower(w.subdomain_slug) = v_slug
      and (p_exclude_workspace_id is null or w.id <> p_exclude_workspace_id)
  );
end;
$$;

grant execute on function public.is_subdomain_available(text, uuid) to authenticated;

-- 5. Upgrade create_workspace RPC to assign a unique personal subdomain and brand settings
create or replace function public.create_workspace(
  workspace_name text default null,
  p_subdomain_slug text default null,
  p_brand_name text default null,
  p_accent_color text default 'teal'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_email text;
  v_name text;
  v_existing_ws uuid;
  v_ws_id uuid;
  v_clean_name text;
  v_brand_name text;
  v_accent text;
  v_slug text;
  v_suffix integer := 2;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  select wm.workspace_id into v_existing_ws
  from public.workspace_members wm
  where wm.user_id = v_uid
  limit 1;

  if v_existing_ws is not null then
    return jsonb_build_object('workspace_id', v_existing_ws, 'already_member', true);
  end if;

  select
    coalesce(u.email, ''),
    coalesce(u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name', split_part(coalesce(u.email, ''), '@', 1), 'Owner')
  into v_email, v_name
  from auth.users u
  where u.id = v_uid;

  v_clean_name := coalesce(nullif(trim(workspace_name), ''), split_part(v_name, ' ', 1) || '''s Studio');
  v_brand_name := coalesce(nullif(trim(p_brand_name), ''), v_clean_name);
  v_accent := case
    when p_accent_color in ('teal', 'indigo', 'emerald', 'blue', 'violet', 'rose', 'amber', 'slate') then p_accent_color
    else 'teal'
  end;

  v_slug := lower(regexp_replace(coalesce(nullif(trim(p_subdomain_slug), ''), v_brand_name), '[^a-z0-9]+', '-', 'g'));
  v_slug := trim(both '-' from left(v_slug, 28));
  if length(v_slug) < 3 or v_slug in ('www', 'app', 'api', 'admin', 'mail', 'auth', 'login', 'portal', 'dashboard', 'support', 'billing', 'kall', 'relaytone') then
    v_slug := 'voice-' || left(replace(v_uid::text, '-', ''), 6);
  end if;

  while exists (
    select 1 from public.workspaces w where lower(w.subdomain_slug) = lower(v_slug)
  ) loop
    v_slug := left(v_slug, 24) || '-' || v_suffix::text;
    v_suffix := v_suffix + 1;
  end loop;

  insert into public.workspaces (
    name,
    owner_id,
    owner_name,
    subdomain_slug,
    brand_name,
    brand_accent_color
  )
  values (
    left(v_clean_name, 120),
    v_uid,
    left(v_name, 120),
    v_slug,
    left(v_brand_name, 80),
    v_accent
  )
  returning id into v_ws_id;

  insert into public.workspace_members (workspace_id, user_id, email, display_name, role, active)
  values (v_ws_id, v_uid, lower(v_email), left(v_name, 120), 'owner', true);

  return jsonb_build_object(
    'workspace_id', v_ws_id,
    'role', 'owner',
    'subdomain_slug', v_slug,
    'brand_name', left(v_brand_name, 80)
  );
end;
$$;

grant execute on function public.create_workspace(text, text, text, text) to authenticated;
