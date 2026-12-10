-- Staging only. No customer-facing schema or service-role access.
create schema wood_verification;
revoke all on schema wood_verification from public, anon, authenticated, service_role;

create table wood_verification.snapshots (
  id text primary key,
  workbook_backup text not null,
  total_charge_rows integer not null check(total_charge_rows > 0),
  source_case_count integer not null check(source_case_count > 0),
  as_of date not null
);
create table wood_verification.pilot (
  snapshot_id text not null references wood_verification.snapshots,
  case_number text not null,
  source_file text not null,
  source_line integer not null check(source_line > 0),
  message_id text not null,
  workbook_row integer not null check(workbook_row > 1),
  identity_hold text,
  date_warning text,
  processed_at timestamptz not null default now(),
  primary key(snapshot_id, case_number),
  unique(snapshot_id, source_file, source_line)
);
create table wood_verification.observations (
  snapshot_id text not null,
  case_number text not null,
  field text not null check(field in ('case_number','charge_description','reported_degree','reported_statute','reported_charge_outcome','reported_charge_outcome_date','reported_case_termination_date','case_filing_date')),
  original text,
  observed text,
  status text not null check(status in ('missing','source_match','source_only','discrepancy')),
  primary key(snapshot_id,case_number,field),
  foreign key(snapshot_id,case_number) references wood_verification.pilot
);
alter table wood_verification.snapshots enable row level security;
alter table wood_verification.pilot enable row level security;
alter table wood_verification.observations enable row level security;
revoke all on all tables in schema wood_verification from public, anon, authenticated, service_role;

create view wood_verification.manual_review with (security_invoker=true) as
select p.*, coalesce(p.identity_hold,p.date_warning,'journal and final discharge evidence outstanding') as review_reason
from wood_verification.pilot p;
create view wood_verification.admin_summary with (security_invoker=true) as
select s.id,s.total_charge_rows,s.source_case_count,
  count(p.case_number) as cases_sampled,
  count(p.case_number) filter(where p.identity_hold is null) as identity_and_source_line_matched,
  count(p.identity_hold) as identity_holds,count(p.date_warning) as disposition_date_warnings,
  (select count(*) from wood_verification.observations o where o.snapshot_id=s.id and o.status='missing' and o.field like '%date') as missing_source_date_observations,
  (select count(*) from wood_verification.observations o where o.snapshot_id=s.id and o.status='discrepancy') as field_discrepancies
from wood_verification.snapshots s left join wood_verification.pilot p on p.snapshot_id=s.id
group by s.id;
revoke all on wood_verification.manual_review,wood_verification.admin_summary from public,anon,authenticated,service_role;
