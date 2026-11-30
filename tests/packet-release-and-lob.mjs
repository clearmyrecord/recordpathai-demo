import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { caseReviewFingerprint, evaluatePacketRelease } from "../src/packet-release.js";
import { buildCourtCheckRequest, buildCourtLetterRequest, requireLobLiveDispatch } from "../src/lob-checks.js";

const userId="11111111-1111-4111-8111-111111111111";
const caseId="22222222-2222-4222-8222-222222222222";
const savedCase={
  id:caseId,user_id:userId,case_state:"OH",county:"Wood",
  court_name:"Wood County Court of Common Pleas",
  court_type:"court-of-common-pleas",case_number:"TEST-001",
  primary_charge:"SAMPLE",outcome:"conviction",
  disposition_date:"2020-01-01",final_discharge_date:"2021-01-01",
  metadata:{source:"synthetic"}
};
const charges=[{id:"a",charge_name:"SAMPLE",offense_code:"TEST",offense_level:"F5",flags:{}}];
const proof="a".repeat(64);
const booleans=[
  "identity_verified","official_docket_verified","all_charges_verified",
  "final_discharge_verified","statutory_exclusions_reviewed",
  "filing_instructions_verified","exact_court_form_verified",
  "applicant_signature_verified","filing_authorization_verified"
];
const review={
  case_id:caseId,user_id:userId,status:"approved",form_type:"sealing-conviction",
  case_snapshot_sha256:caseReviewFingerprint(savedCase,charges),
  signed_pdf_sha256:proof,
  signed_pdf_private_path:"private/packets/"+caseId+"/prepared.pdf",
  reviewer_evidence_links:["https://example.invalid/synthetic-review"],reviewer_id:"synthetic-operator",reviewed_at:new Date().toISOString(),
  approved_court_fee_cents:10000,fee_payment_method:"lob_check",
  verified_check_payee:"Wood County Clerk of Courts",
  verified_filing_address:"One Courthouse Square, Bowling Green, OH 43402",
  ...Object.fromEntries(booleans.map(k=>[k,true]))
};
const runtime={stripeLiveEnabled:true,lobLiveEnabled:true,lobVerifiedBank:true,
  onlineCourtPaymentVerified:false};
test("approved Wood County case with verified funding can enter $150 checkout",()=>{
  const result=evaluatePacketRelease({userId,caseId,savedCase,charges,review,runtime});
  assert.equal(result.ready,true);
  assert.equal(result.quote.totalCents,15000);
  assert.equal(result.fulfillmentMode,"lob_check");
  assert.deepEqual(result.missing,[]);
});
test("unverified cases and any change to charge/date are blocked",()=>{
  for(const [reason,opts] of [
    ["no review",{review:null}],
    ["mismatched owner",{review:{...review,user_id:"33333333-3333-4333-8333-333333333333"}}],
    ["changed date",{savedCase:{...savedCase,final_discharge_date:"2021-02-01"}}],
    ["changed charge",{charges:[{...charges[0],charge_name:"CHANGED"}]}],
    ["no reviewer",{review:{...review,reviewer_id:""}}],
    ["missing signature",{review:{...review,applicant_signature_verified:false}}],
    ["missing check payee",{review:{...review,verified_check_payee:""}}],
    ["incorrect court fee",{review:{...review,approved_court_fee_cents:9999}}],
    ["no court funding",{runtime:{...runtime,lobVerifiedBank:false}}],
    ["no Stripe release",{runtime:{...runtime,stripeLiveEnabled:false}}],
    ["stale approval",{review:{...review,reviewed_at:"2020-01-01T00:00:00.000Z"}}]
  ]) {
    const result=evaluatePacketRelease({userId,caseId,savedCase,charges,review,runtime,...opts});
    assert.equal(result.ready,false,reason);
    assert.ok(result.missing.length,reason);
  }
});
test("unmapped dismissal cannot charge despite nonconviction $0 fee",()=>{
  const result=evaluatePacketRelease({userId,caseId,savedCase,charges,
    review:{...review,form_type:"sealing-dismissal",approved_court_fee_cents:0,fee_payment_method:"no_fee"},runtime});
  assert.equal(result.ready,false);
});
test("an approved dismissal can use digital delivery while no-fee mailing is unavailable",()=>{
  const dismissedCase={...savedCase,outcome:"dismissed"};
  const dismissalReview={...review,form_type:"sealing-dismissal",approved_court_fee_cents:0,
    fee_payment_method:"no_fee",accepted_fee_waiver:false,
    case_snapshot_sha256:caseReviewFingerprint(dismissedCase,charges)};
  const input={userId,caseId,savedCase:dismissedCase,charges,review:dismissalReview,runtime};
  const mail=evaluatePacketRelease(input);
  assert.equal(mail.ready,false);
  assert.equal(mail.quote.totalCents,5000);
  assert.match(mail.missing.join(" "),/Automated mailing for filings without a court fee is unavailable/);
  const enabled=evaluatePacketRelease({...input,runtime:{...runtime,lobLettersEnabled:true}});
  assert.equal(enabled.ready,true);
  assert.equal(enabled.fulfillmentMode,"no_fee");
  assert.equal(enabled.quote.courtFeeCents,0);
  const digital=evaluatePacketRelease({...input,deliveryMode:"digital"});
  assert.equal(digital.ready,true);
  assert.equal(digital.quote.totalCents,5000);
});
test("Lob check builder enforces the approved Wood County payee, amount, memo and attachment",()=>{
  const from={name:"RecordPathAI",address_line1:"123 Sender Lane",
    address_city:"Test City",address_state:"OH",address_zip:"43000"};
  const payload={
    profileInput:{state:"OH",county:"Wood",courtType:"court-of-common-pleas"},
    review,from,bankAccount:"bank_TEST123",
    attachmentUrl:"https://example.supabase.co/storage/v1/object/sign/sample?token=synthetic",
    attachmentPages:2,caseReference:"TEST-001",approvedCourtFeeCents:10000
  };
  assert.equal(buildCourtCheckRequest(payload).amount,100);
  for(const caseNumber of ["2026 CR 001234-A","A".repeat(40)])
    assert.equal(buildCourtCheckRequest({...payload,caseReference:" "+caseNumber+" "}).memo,caseNumber);
  for(const caseReference of [undefined,"  ","A".repeat(41),"2026\nCR-001"])
    assert.throws(()=>buildCourtCheckRequest({...payload,caseReference}),/case number/i);
  assert.throws(()=>buildCourtCheckRequest({...payload,review:{...review,verified_check_payee:"other"}}),/payee/i);
  assert.throws(()=>buildCourtCheckRequest({...payload,attachmentPages:4}),/court form pages/i);
  assert.throws(()=>buildCourtCheckRequest({...payload,approvedCourtFeeCents:0}),/amount/i);
});
test("live Lob dispatch is explicitly disabled by default",()=>{
  assert.equal(requireLobLiveDispatch({}),false);
  assert.equal(requireLobLiveDispatch({LOB_LIVE_API_KEY:"test_x",LOB_VERIFIED_BANK_ID:"bank_a",
    LOB_LIVE_CHECKS_ENABLED:"true",RECORDPATH_ENABLE_LIVE_DISPATCH:"true"}),false);
});
test("Stripe webhook never automatically mails and must verify signed paid session",()=>{
  const s=fs.readFileSync(new URL("../server.js",import.meta.url),"utf8");
  const at=s.indexOf('app.post("/api/stripe/webhook"');
  const end=s.indexOf('app.post("/api/packet/private-upload"',at);
  assert.ok(at>0 && end>at);
  const webhook=s.slice(at,end);
  assert.match(webhook,/stripe\.webhooks\.constructEvent/);
  const shared=s.slice(s.indexOf('async function reconcilePaidPacketCheckout'),at);
  assert.match(webhook,/reconcilePaidPacketCheckout\(session,res,event\)/);
  assert.match(shared,/verifiedPacketSession\(current,owner,caseId\)/);
  assert.match(shared,/status:"paid_hold"/);
  assert.match(shared,/stripe\.checkout\.sessions\.retrieve\(session\.id\)/);
  assert.doesNotMatch(webhook+shared,/api\.lob\.com|dispatch-lob/);
  assert.match(s,/app\.post\("\/api\/operator\/stripe-test-checkout"/);
  assert.match(s,/packet-sandbox-simulation/);
  assert.match(s,/requireOperationsKey\(req,res\)/);
});

test("Email-first route never accidentally authorizes old $150 Stripe/Lob checkout",()=>{
  const emailReview={...review,fee_payment_method:"court_online"};
  const result=evaluatePacketRelease({
    userId,caseId,savedCase,charges,review:emailReview,
    runtime:{...runtime,onlineCourtPaymentVerified:true}
  });
  assert.equal(result.ready,false);
  assert.match(result.missing.join(" "),/prepaid e-mail filing is permitted/i);
  assert.equal(result.quote.totalCents,15000);
});

test("Wood County dismissal letter uses the exact court and the two private form pages",()=>{
  const input={
    profileInput:{state:"OH",county:"Wood",courtType:"court-of-common-pleas"},
    review:{...review,form_type:"sealing-dismissal",fee_payment_method:"no_fee",
      approved_court_fee_cents:0,accepted_fee_waiver:false},
    from:{name:"RecordPathAI",address_line1:"123 Sender Lane",address_city:"Test City",
      address_state:"OH",address_zip:"43000"},
    attachmentUrl:"https://example.supabase.co/storage/v1/object/sign/sample?token=synthetic",
    attachmentPages:2
  };
  const letter=buildCourtLetterRequest(input);
  assert.equal(letter.to.name,"Wood County Clerk of Courts");
  assert.equal(letter.file,input.attachmentUrl);
  assert.equal(letter.address_placement,"insert_blank_page");
  assert.equal(letter.bank_account,undefined);
  assert.equal(letter.amount,undefined);
  assert.throws(()=>buildCourtLetterRequest({...input,attachmentPages:4}),/two-page/);
  assert.throws(()=>buildCourtLetterRequest({...input,review}),/no-fee dismissal/);
  assert.throws(()=>buildCourtLetterRequest({...input,review:{...input.review,
    accepted_fee_waiver:true}}),/no-fee dismissal/);
});
