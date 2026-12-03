create table wood_verification.pilot_followup (
 snapshot_id text not null, case_number text not null, reading_id text not null, identity_finding text check(identity_finding in ('suffix_and_dob_match','source_dob_missing')), entry_date date, effective_date date, finding text, basis text, reviewed_at timestamptz not null default now(),
 primary key(snapshot_id,case_number,reading_id), foreign key(snapshot_id,case_number,reading_id) references wood_verification.docket_readings,
 check(effective_date is null or entry_date is not null)
);
alter table wood_verification.pilot_followup enable row level security;
revoke all on wood_verification.pilot_followup from public,anon,authenticated,service_role;
create view wood_verification.pilot_corrected_dates with (security_invoker=true) as
select d.snapshot_id,d.case_number,d.reading_id,coalesce(f.identity_finding,d.evidence->>'identity_status') as identity_result,
(d.evidence->>'prior_extract_filing')::date as original_extract_filing,(d.evidence->>'file_date')::date as court_file_date,
case when d.evidence->>'identity_status'='name_and_dob_match' or f.identity_finding='suffix_and_dob_match' then (d.evidence->>'file_date')::date end as matched_filing_date,
f.entry_date as reviewed_journal_date,f.effective_date as case_supervision_end,
case when d.evidence->>'identity_status'='name_and_dob_match' or f.identity_finding='suffix_and_dob_match' then f.effective_date end as matched_supervision_end,
f.finding,f.basis from wood_verification.docket_readings d left join wood_verification.pilot_followup f using(snapshot_id,case_number,reading_id) where d.snapshot_id='wc-20261129-pilot' and d.reading_id='courtview-pilot-03';
revoke all on wood_verification.pilot_corrected_dates from public,anon,authenticated,service_role;