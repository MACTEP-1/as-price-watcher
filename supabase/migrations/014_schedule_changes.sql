-- Schedule changes on pinned flights (user's request 2026-12-11).
--
-- Alaska changed its March 2027 schedule around 12/05: SEA→LAS lost AS 96
-- and AS 2018 altogether, and LAS→PAE's AS 2024 moved to 4:38 pm, after AS
-- 1368 leaves San Diego. Both pinned watches went blank for a week and
-- nothing said why — and a failed search would have looked the same.
--
-- price_checks.cash_status  'ok' (priced) | 'not_listed' (the search worked:
--                           no fare, or the pinned flights weren't there)
--                           | 'error' (the search itself failed). NULL on
--                           older rows.
-- price_checks.sightings    pinned watches, not listed: where each pinned
--                           flight DID appear that day ([{flight, from, to,
--                           dep, arr}], all null = nowhere).
-- price_checks.return_legs  pinned round trips: the pinned return's legs
--                           with times (legs keeps the outbound).
-- alerts.alert_type         + 'schedule_change'
-- alerts.details            what changed (lib/schedule.ts).
--
-- Leg times themselves need no column: price_checks.legs is jsonb and gains
-- dep/arr keys.
--
-- ORDER: apply BEFORE the code ships — the new code writes these columns,
-- so on the old schema every check insert would fail. Deployed code never
-- reads or writes them, so applying first is safe.
--
-- Contains DROP CONSTRAINT (recreated right after): run it in the Supabase
-- SQL editor (the connector can't run destructive SQL).
--
-- GRANTS: new columns follow their tables' existing grants (authenticated
-- can SELECT price_checks and alerts — RLS still limits the rows).

begin;

alter table price_checks
  add column if not exists cash_status text,
  add column if not exists sightings   jsonb,
  add column if not exists return_legs jsonb;

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.price_checks'::regclass
                    and conname = 'price_checks_cash_status_check') then
    alter table price_checks add constraint price_checks_cash_status_check
      check (cash_status is null or cash_status in ('ok', 'not_listed', 'error'));
  end if;
end $$;

-- The alert_type check's name isn't guaranteed (see migration 002): find it.
do $$
declare
  c text;
begin
  select con.conname into c
    from pg_constraint con
   where con.conrelid = 'public.alerts'::regclass
     and con.contype = 'c'
     and pg_get_constraintdef(con.oid) like '%alert_type%';
  if c is not null then
    execute format('alter table alerts drop constraint %I', c);
  end if;
end $$;

alter table alerts add constraint alerts_alert_type_check
  check (alert_type in ('drop_10pct', 'new_low', 'cumulative_drop', 'schedule_change'));

alter table alerts add column if not exists details jsonb;

commit;

notify pgrst, 'reload schema';

-- Verify:
-- select pg_get_constraintdef(oid) from pg_constraint where conname in ('alerts_alert_type_check', 'price_checks_cash_status_check');
-- select column_name from information_schema.columns where table_name in ('price_checks','alerts') and column_name in ('cash_status','sightings','return_legs','details');
