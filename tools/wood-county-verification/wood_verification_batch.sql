-- Run as the staging database administrator, inside an explicit transaction.
create function wood_verification.record_result(snapshot text, result jsonb)
returns void language plpgsql security invoker set search_path=pg_catalog as $$
declare
  prior wood_verification.pilot%rowtype;
  v record;
  prior_events jsonb;
begin
  if jsonb_typeof(result->'events') is distinct from 'array'
     or nullif(result->>'case_number','') is null
     or ((result->>'hold' is null) <> (jsonb_array_length(result->'events')=8))
     or (result->>'hold' is not null and jsonb_array_length(result->'events')<>0)
     then raise exception 'Invalid pilot result'; end if;

  perform pg_advisory_xact_lock(hashtextextended(snapshot || '/' || (result->>'case_number'),0));
  select * into prior from wood_verification.pilot
    where snapshot_id=snapshot and case_number=result->>'case_number';
  if found then
    select coalesce(jsonb_agg(jsonb_build_object('field',field,'status',status,
      'original',original,'observed',observed) order by field),'[]'::jsonb)
    into prior_events from wood_verification.observations
    where snapshot_id=snapshot and case_number=prior.case_number;
    if (prior.source_file,prior.message_id,prior.source_line,prior.workbook_row,
        prior.identity_hold,prior.date_warning) is distinct from
       (result->>'source_file',result->>'message_id',(result->>'source_line')::integer,
        (result->>'workbook_row')::integer,result->>'hold',result->>'date_warning')
       or not (prior_events @> (result->'events') and prior_events <@ (result->'events'))
       then raise exception 'Conflicting replay; submit a new source snapshot for review'; end if;
    return;
  end if;

  insert into wood_verification.pilot
    (snapshot_id,case_number,source_file,source_line,message_id,workbook_row,identity_hold,date_warning)
    values(snapshot,result->>'case_number',result->>'source_file',(result->>'source_line')::integer,
      result->>'message_id',(result->>'workbook_row')::integer,result->>'hold',result->>'date_warning');
  for v in select * from jsonb_to_recordset(result->'events')
    as t(field text, original text, observed text, status text)
  loop
    insert into wood_verification.observations values(snapshot,result->>'case_number',
      v.field,v.original,v.observed,v.status);
  end loop;
end;
$$;
revoke all on function wood_verification.record_result(text,jsonb) from public,anon,authenticated,service_role;
