-- Additive audit and fulfillment schema for Wood County no-fee email filings.
-- Live sending remains disabled in application configuration until separately approved.
alter table public.packet_releases
  add column if not exists no_pending_proceedings_verified boolean not null default false,
  add column if not exists no_fee_eligibility_verified boolean not null default false;

create table if not exists public.applicant_filing_authorizations (
  id uuid primary key default gen_random_uuid(),
  account_type text not null check (account_type in ('personal','professional')),
  user_id uuid not null references auth.users(id),
  case_id uuid not null,
  organization_id uuid,
  authorized_by uuid not null references auth.users(id),
  authorization_scope text not null check (authorization_scope = 'submit_to_court'),
  statement_version text not null,
  retained_signed_original boolean not null check (retained_signed_original),
  client_authorization_retained boolean not null default false,
  authorized_at timestamptz not null default now(),
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  unique(account_type, case_id),
  check ((account_type = 'personal' and user_id = authorized_by and organization_id is null)
      or (account_type = 'professional' and organization_id is not null and client_authorization_retained))
);
alter table public.applicant_filing_authorizations enable row level security;
revoke all on public.applicant_filing_authorizations from anon, authenticated;
grant select, insert, update on public.applicant_filing_authorizations to service_role;

create table if not exists public.court_email_filing_jobs (
  id uuid primary key default gen_random_uuid(),
  account_type text not null check (account_type in ('personal','professional')),
  user_id uuid not null references auth.users(id),
  case_id uuid not null,
  organization_id uuid,
  court_profile_id text not null check (court_profile_id = 'oh-wood-common-pleas'),
  jurisdiction jsonb not null check (jsonb_typeof(jurisdiction) = 'object'),
  case_number text not null check (length(trim(case_number)) between 1 and 45),
  disposition text not null check (disposition in ('dismissed','not_guilty')),
  filing_method text not null default 'electronic_email' check (filing_method = 'electronic_email'),
  status text not null default 'application_prepared' check (status in (
    'application_prepared','awaiting_payment_or_authorization','ready_for_electronic_filing',
    'electronic_submission_pending','submitted_by_email','email_delivered',
    'awaiting_court_acknowledgment','court_receipt_confirmed','additional_information_required',
    'submission_failed','court_decision_pending','completed'
  )),
  court_fee_cents integer not null default 0 check (court_fee_cents = 0),
  service_fee_cents integer not null check (service_fee_cents in (0,5000)),
  mailing_fee_cents integer not null default 0 check (mailing_fee_cents = 0),
  applicant_authorized_by uuid not null references auth.users(id),
  applicant_authorized_at timestamptz not null,
  authorization_scope text not null check (authorization_scope = 'submit_to_court'),
  authorization_version text not null,
  authorization_evidence jsonb not null check (jsonb_typeof(authorization_evidence) = 'object'),
  stripe_session_id text unique,
  stripe_verified_at timestamptz,
  professional_entitlement_reference text,
  professional_entitlement_verified_at timestamptz,
  final_document_refs jsonb not null check (jsonb_typeof(final_document_refs) = 'array'),
  fulfillment_job_id uuid references public.packet_fulfillment_jobs(id),
  email_provider text not null default 'resend' check (email_provider = 'resend'),
  email_provider_message_id text,
  email_submitted_at timestamptz,
  email_delivered_at timestamptz,
  court_acknowledgment_status text not null default 'pending' check (court_acknowledgment_status in ('pending','received','needs_information','accepted','rejected')),
  court_acknowledged_at timestamptz,
  court_acknowledgment_reference text,
  failure_reason text,
  attempt_count integer not null default 0 check (attempt_count >= 0),
  retry_history jsonb not null default '[]'::jsonb check (jsonb_typeof(retry_history) = 'array'),
  last_attempt_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(account_type, case_id),
  check ((account_type = 'personal' and service_fee_cents = 5000 and stripe_session_id is not null)
      or (account_type = 'professional' and service_fee_cents = 0 and professional_entitlement_verified_at is not null))
);

create index if not exists court_email_filing_jobs_user_created_idx
  on public.court_email_filing_jobs (user_id, created_at desc);
create index if not exists court_email_filing_jobs_status_idx
  on public.court_email_filing_jobs (status, updated_at);

create table if not exists public.court_email_filing_events (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.court_email_filing_jobs(id) on delete cascade,
  event_key text not null,
  status text not null,
  actor_type text not null check (actor_type in ('system','provider','court','operator')),
  provider_event_id text,
  event_details jsonb not null default '{}'::jsonb check (jsonb_typeof(event_details) = 'object'),
  created_at timestamptz not null default now(),
  unique(job_id, event_key)
);

alter table public.court_email_filing_jobs enable row level security;
alter table public.court_email_filing_events enable row level security;
revoke all on public.court_email_filing_jobs, public.court_email_filing_events from anon, authenticated;
grant select, insert, update on public.court_email_filing_jobs, public.court_email_filing_events to service_role;

-- One-way claim. If the provider call times out after accepting a message,
-- keep it pending for operator reconciliation; never auto-send the same case again.
create or replace function public.claim_court_email_filing(p_job_id uuid)
returns setof public.court_email_filing_jobs
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if p_job_id is null then return; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_job_id::text, 74121));
  return query
    update public.court_email_filing_jobs j
       set status = 'electronic_submission_pending',
           attempt_count = attempt_count + 1,
           last_attempt_at = now(), updated_at = now()
     where j.id = p_job_id
       and j.status = 'ready_for_electronic_filing'
       and j.email_provider_message_id is null
     returning j.*;
end;
$$;
revoke all on function public.claim_court_email_filing(uuid) from public, anon, authenticated;
grant execute on function public.claim_court_email_filing(uuid) to service_role;

create or replace function public.set_court_email_filing_updated_at()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin new.updated_at = now(); return new; end;
$$;
drop trigger if exists court_email_filing_jobs_updated_at on public.court_email_filing_jobs;
create trigger court_email_filing_jobs_updated_at before update on public.court_email_filing_jobs
for each row execute function public.set_court_email_filing_updated_at();
