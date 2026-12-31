-- 1. Paying during the free trial keeps the remaining free days.
-- 2. New-property notifications only reach CasaDireta members (core.profiles is
--    shared, so users of the other apps were being notified too).
-- 3. The contact number typed in the listing form is kept.

create or replace function casadireta.access_base(p_user_id uuid, p_cycle_id uuid)
returns timestamptz
language sql
stable
security definer
set search_path to ''
as $fn$
  select greatest(
    now(),
    (select max(c.period_ends_at) from casadireta.subscription_cycles c
      where c.user_id = p_user_id and c.id <> p_cycle_id and c.status in ('paid', 'active')),
    (select case
        when p.metadata->>'trial_ends_at' ~ '^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}'
          then (p.metadata->>'trial_ends_at')::timestamptz
        else u.created_at + interval '15 days' end
      from auth.users u left join core.profiles p on p.user_id = u.id
      where u.id = p_user_id));
$fn$;
revoke all on function casadireta.access_base(uuid, uuid) from public, anon, authenticated;
grant execute on function casadireta.access_base(uuid, uuid) to service_role;

do $mig$
declare v_def text; v_new text;
begin
  v_def := pg_get_functiondef('casadireta.settle_subscription_payment(text,bigint,text,text,jsonb)'::regprocedure);
  v_new := replace(v_def,
    'greatest(now(), (select max(c.period_ends_at) from casadireta.subscription_cycles c where c.user_id = v_cycle.user_id and c.id <> v_cycle.id and c.status in (''paid'', ''active'')))',
    'casadireta.access_base(v_cycle.user_id, v_cycle.id)');
  if v_new = v_def then raise exception 'settle: period clause not found'; end if;
  execute v_new;
end
$mig$;

create or replace function casadireta.notify_new_property()
returns trigger
language plpgsql
security definer
set search_path to 'casadireta', 'core', 'public'
as $fn$
begin
  insert into casadireta.notifications (user_id, type, title, body, property_id)
  select p.user_id,
    case when coalesce(p.metadata->>'zone','') <> '' and lower(p.metadata->>'zone') = lower(new.bairro) then 'nearby_property' else 'new_property' end,
    case when coalesce(p.metadata->>'zone','') <> '' and lower(p.metadata->>'zone') = lower(new.bairro) then 'Nova casa perto de si' else 'Nova casa publicada' end,
    concat(case new.type when 'quarto' then 'Quarto Individual' when 'dep' then 'Dependência' when 't1' then 'Tipo 1' when 't2' then 'Tipo 2' when 't3' then 'Tipo 3+' else new.type end,
      ' em ', new.bairro, ' por ', new.price_mzn, ' MT/mês'),
    new.id
  from core.profiles p
  join core.user_app_memberships m on m.user_id = p.user_id and m.membership_status = 'active'
  join core.apps a on a.id = m.app_id and a.slug = 'casadireta'
  where p.user_id <> new.owner_user_id
    and coalesce(p.metadata->>'account_status','active') <> 'deleted'
    and coalesce(p.metadata->>'role','inquilino') = 'inquilino';
  return new;
end;
$fn$;

create or replace function casadireta.snapshot_property_owner()
returns trigger
language plpgsql
security definer
set search_path to 'casadireta', 'core', 'public'
as $fn$
begin
  select coalesce(p.display_name, p.full_name, ''),
         coalesce(nullif(new.owner_phone, ''), p.primary_phone, '')
    into new.owner_name, new.owner_phone
  from core.profiles p where p.user_id = new.owner_user_id;
  return new;
end;
$fn$;
