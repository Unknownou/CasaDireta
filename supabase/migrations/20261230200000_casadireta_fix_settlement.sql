-- CasaDireta: every confirmed payment failed to settle.
--  * ON CONFLICT did not match the partial unique index on payments.idempotency_keys.
--  * The reversal reused provider_reference, which is unique per provider.
--  * Paying early now extends the current paid period instead of overwriting it.
do $mig$
declare
  v_def text;
  v_new text;
begin
  v_def := pg_get_functiondef('casadireta.settle_subscription_payment(text,bigint,text,text,jsonb)'::regprocedure);
  v_new := replace(v_def,
    'on conflict (scope_name, idempotency_key) do nothing',
    'on conflict (app_id, scope_name, idempotency_key) where app_id is not null do nothing');
  if v_new = v_def then raise exception 'settle: conflict clause not found'; end if;
  v_def := v_new;
  v_new := replace(v_def,
    'period_started_at = now(), period_ends_at = now() + interval ''30 days''',
    'period_started_at = now(), period_ends_at = greatest(now(), (select max(c.period_ends_at) from casadireta.subscription_cycles c where c.user_id = v_cycle.user_id and c.id <> v_cycle.id and c.status in (''paid'', ''active''))) + interval ''30 days''');
  if v_new = v_def then raise exception 'settle: period clause not found'; end if;
  execute v_new;

  v_def := pg_get_functiondef('casadireta.reverse_subscription_payment(text,text,jsonb)'::regprocedure);
  v_new := replace(v_def,
    'on conflict (scope_name,idempotency_key) do nothing',
    'on conflict (app_id, scope_name, idempotency_key) where app_id is not null do nothing');
  if v_new = v_def then raise exception 'reverse: conflict clause not found'; end if;
  v_def := v_new;
  v_new := regexp_replace(v_def,
    '(''refund'',''reversed'',''refunded'',v_original\.amount_minor,0,v_original\.provider,\s*)v_original\.provider_reference',
    '\1null');
  if v_new = v_def then raise exception 'reverse: provider reference not found'; end if;
  execute v_new;
end
$mig$;
