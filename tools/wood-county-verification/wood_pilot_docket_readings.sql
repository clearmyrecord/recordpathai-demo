create table wood_verification.docket_readings (
 snapshot_id text not null, case_number text not null, reading_id text not null,
 observed_at timestamptz not null default now(), evidence jsonb not null,
 primary key(snapshot_id,case_number,reading_id),
 foreign key(snapshot_id,case_number) references wood_verification.pilot,
 check(evidence ?& array['case_number','source','file_date','identity_status','case_dispositions']),
 check(case_number=evidence->>'case_number'),
 check(evidence->>'identity_status' in ('name_and_dob_match','review','not_checked')),
 check(jsonb_typeof(evidence->'case_dispositions')='array')
);
alter table wood_verification.docket_readings enable row level security;
revoke all on wood_verification.docket_readings from public,anon,authenticated,service_role;
create view wood_verification.docket_progress with (security_invoker=true) as
 select snapshot_id,reading_id,count(*) as case_headers_checked,
 count(*) filter(where evidence->>'identity_status'='name_and_dob_match') as identity_matches,
 count(*) filter(where evidence->>'identity_status'='review') as identity_holds,
 count(*) filter(where evidence->>'identity_status'='not_checked') as identity_pending,
 count(*) filter(where jsonb_array_length(evidence->'case_dispositions')>0) as cases_with_disposition_entries,
 count(*) filter(where evidence->>'prior_extract_filing'<>evidence->>'file_date') as extract_filing_conflicts
 from wood_verification.docket_readings group by snapshot_id,reading_id;
revoke all on wood_verification.docket_progress from public,anon,authenticated,service_role;