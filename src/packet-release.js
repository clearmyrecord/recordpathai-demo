import { createHash } from "node:crypto";
import { quotePacketPricing } from "./packet-pricing.js";
import { courtFilingPlan } from "./court-profiles.js";

const REQUIRED_REVIEWS = Object.freeze([
  "identity_verified","official_docket_verified","all_charges_verified",
  "final_discharge_verified","statutory_exclusions_reviewed",
  "filing_instructions_verified","exact_court_form_verified",
  "applicant_signature_verified","filing_authorization_verified"
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA = /^[a-f0-9]{64}$/;
export function validCaseId(value){return UUID.test(String(value||""));}
function stable(value) {
  if(Array.isArray(value)) return value.map(stable);
  if(value && typeof value==="object"){
    return Object.fromEntries(Object.keys(value).sort().map(k=>[k,stable(value[k])]));
  }
  return value;
}
// Case fingerprint includes source metadata, charge rows and dates, but excludes
// mutable bookkeeping and contact data. Never return actual criminal record fields.
export function caseReviewFingerprint(savedCase,charges=[]) {
  if(!savedCase || !Array.isArray(charges)) return "";
  const keys=["id","user_id","case_number","case_state","county","court_name","court_type",
    "relief_type","primary_charge","offense_code","offense_level","outcome",
    "disposition_date","sentence_completion_date","probation_completed_date",
    "discharge_date","final_discharge_date","eligibility_status",
    "eligibility_date","metadata"];
  const row=Object.fromEntries(keys.map(k=>[k,savedCase[k]??null]));
  const counts=charges.map(c=>({
    id:c.id,charge_name:c.charge_name,offense_code:c.offense_code,
    offense_level:c.offense_level,offense_date:c.offense_date,
    ...(c.final_disposition ? {final_disposition:c.final_disposition} : {}),
    ...(c.disposition_date ? {disposition_date:c.disposition_date} : {}),
    flags:c.flags||{}
  })).sort((a,b)=>String(a.id).localeCompare(String(b.id)));
  return createHash("sha256").update(JSON.stringify(stable({case:row,charges:counts}))).digest("hex");
}
export function savedChargeOutcome(charge) {
  const intake=charge?.flags?.recordPathIntake;
  return String(charge?.final_disposition || intake?.final_disposition || charge?.disposition || intake?.disposition || "").trim().toLowerCase();
}
export function expectedFormType(savedCase,charges=[]) {
  const outcomes=charges.map(savedChargeOutcome);
  if(charges.length===1 && !outcomes[0])outcomes[0]=String(savedCase?.outcome||"").trim().toLowerCase();
  if(!outcomes.length || outcomes.some(outcome=>outcome==="mixed")) return "";
  if(outcomes.every(outcome=>["dismissed","dismissal","not guilty","acquittal","acquitted","no bill"].includes(outcome)))
    return "sealing-dismissal";
  if(outcomes.every(outcome=>["convicted","conviction","guilty","pleaded guilty","plea of guilty"].includes(outcome)))
    return "sealing-conviction";
  return "";
}
export function evaluatePacketRelease({userId,caseId,savedCase,charges,review,now=new Date(),runtime={},deliveryMode="mail"}={}) {
  const missing=[];
  if(!["mail","digital","electronic"].includes(deliveryMode))missing.push("Unknown packet delivery mode.");
  const mailing=deliveryMode==="mail";
  const electronic=deliveryMode==="electronic";
  if(!validCaseId(caseId)||!validCaseId(userId)||!savedCase||
    savedCase.id!==caseId||savedCase.user_id!==userId)missing.push("Case must belong to the authenticated account.");
  if(!Array.isArray(charges)||!charges.length)missing.push("A reviewed charge inventory is required.");
  const profileInput={
    state:savedCase?.case_state,county:savedCase?.county,
    courtType:savedCase?.court_type,
    formType:review?.form_type || expectedFormType(savedCase,charges)
  };
  const quote=quotePacketPricing(profileInput);
  const filing=courtFilingPlan(profileInput);
  if(!filing.supported || quote.totalCents===null)missing.push("An exact mapped court and final form type are required.");
  const outcomeFormType=expectedFormType(savedCase,charges);
  if(review && outcomeFormType && review.form_type!==outcomeFormType)
    missing.push("The approved court form does not match the saved final charge outcomes.");
  if(!review||review.status!=="approved")missing.push("A court-specific reviewer release has not been approved.");
  if(review?.user_id!==userId || review?.case_id!==caseId)missing.push("Reviewer release is not bound to this saved case.");
  const fingerprint=caseReviewFingerprint(savedCase,charges);
  if(!SHA.test(review?.case_snapshot_sha256||"")||review.case_snapshot_sha256!==fingerprint)
    missing.push("Case details have changed or no verified case snapshot was approved.");
  if(!SHA.test(review?.signed_pdf_sha256||"") ||
    !/^private\/packets\/[0-9a-f-]+\/[A-Za-z0-9_-]+\.pdf$/.test(review?.signed_pdf_private_path||""))
    missing.push("An approved signed packet in private storage is required.");
  if(!review?.reviewer_id || !review?.reviewed_at ||
    !Number.isFinite(Date.parse(review.reviewed_at)) ||
    new Date(review.reviewed_at)>now ||
    now-new Date(review.reviewed_at)>30*86400*1000)
    missing.push("A dated, current reviewer decision is required.");
  for(const field of REQUIRED_REVIEWS)if(review?.[field]!==true)missing.push("Unverified court/reviewer requirement: "+field.replaceAll("_"," ")+".");
  let courtFeeCents=quote.courtFeeCents;
  if(review?.accepted_fee_waiver===true){
    if(!review?.fee_waiver_evidence)missing.push("Fee-waiver evidence is required.");
    courtFeeCents=0;
  }
  if(!Number.isSafeInteger(courtFeeCents)||courtFeeCents<0 ||
    review?.approved_court_fee_cents!==courtFeeCents)
    missing.push("The court filing amount has not been independently approved.");
  if(mailing && courtFeeCents===0){
    if(!runtime.lobLettersEnabled)
      missing.push("Automated mailing for filings without a court fee is unavailable. Select digital delivery to file the packet yourself.");
    if(review?.form_type!=="sealing-dismissal" || review?.fee_payment_method!=="no_fee" ||
       review?.accepted_fee_waiver!==false || !review?.verified_filing_address)
      missing.push("No-fee mailing requires an approved dismissal and verified filing address.");
  }
  if(electronic){
    const outcomes=charges.map(savedChargeOutcome);
    const noFeeOutcome=outcomes.length>0 && outcomes.every(value=>
      ["dismissed","dismissal","not guilty","acquittal","acquitted"].includes(value));
    if(!noFeeOutcome || filing.profileId!=="oh-wood-common-pleas" || review?.form_type!=="sealing-dismissal")
      missing.push("Electronic filing is limited to verified Wood County dismissal or not-guilty applications.");
    if(courtFeeCents!==0 || review?.fee_payment_method!=="no_fee" || review?.accepted_fee_waiver===true)
      missing.push("Electronic filing requires a reviewer-approved $0 court-fee application; fee waivers are not included.");
    if(review?.no_pending_proceedings_verified!==true || review?.no_fee_eligibility_verified!==true)
      missing.push("A reviewer must verify the no-fee filing eligibility and pending-proceedings check.");
    if(runtime.electronicFilingEnabled!==true)
      missing.push("Wood County electronic submission is not enabled for live use.");
    if(runtime.applicantFilingAuthorizationVerified!==true || runtime.physicallySignedOriginalAttested!==true)
      missing.push("The applicant's explicit submission authorization and signed-original retention attestation are required.");
  }
  if(courtFeeCents>0 && mailing){
    if(review?.fee_payment_method!=="lob_check" && review?.fee_payment_method!=="court_online")
      missing.push("A permitted court-fee payment method must be selected.");
    if(review?.fee_payment_method==="lob_check"){
      // A verified payee and funding bank do not establish that this court
      // accepts a signed application and check in one mailed envelope.
      // Court-by-court authorization is independent of Lob/Stripe switches.
      if(!filing.mailReady)
        missing.push(filing.clerkMailingAcceptanceConfirmed
          ? "Live mailed filing and check issuance remain disabled pending payment evidence, reviewer approval, and operator authorization."
          : "The clerk has not confirmed acceptance of this mailed filing and check. Live court-fee collection remains disabled.");
      if(review?.verified_check_payee!==filing.courtFeePayee)missing.push("The clerk's actual check payee has not been verified.");
      if(!Array.isArray(review?.reviewer_evidence_links)||!review.reviewer_evidence_links.length)missing.push("Independent review evidence is required before court-fee checkout.");
      if(!review?.verified_filing_address)missing.push("The clerk's mailing destination has not been verified.");
      if(!runtime.lobLiveEnabled||!runtime.lobVerifiedBank)
        missing.push("Lob live check entitlement and verified funding bank are not available.");
    }
    if(review?.fee_payment_method==="court_online" &&
       !runtime.onlineCourtPaymentVerified)
      missing.push("The court's online payment route has not been verified.");
  }
  // Published Local Rule 3.03 allows an e-mailed sealing application only
  // AFTER the Clerk receives payment, with a physically signed source held by
  // the applicant. The current $150 Stripe/Lob checkout CANNOT be reused for
  // this route: $100 goes directly to the Clerk, not into a second Lob check.
  // A separate receipt-backed $50-only packet/payment workflow is needed.
  if(mailing && review?.fee_payment_method==="court_online")
    missing.push("Prepaid e-mail filing is permitted by the published rule, but this checkout does not yet verify the Clerk's prepayment receipt, a physically signed source, an approved searchable PDF and applicant-authorized filing. Do not collect or send twice.");
  if(runtime.stripeLiveEnabled!==true)
    missing.push("Live Stripe checkout has not been explicitly enabled.");
  return {
    ready:missing.length===0,missing,
    quote:{...quote,courtFeeCents,
      courtFeeCollectedCents:mailing?courtFeeCents:0,
      totalCents:Number.isSafeInteger(courtFeeCents)?5000+(mailing?courtFeeCents:0):null,
      directCourtPaymentRequired:!mailing && courtFeeCents>0},
    profileId:filing.profileId,
    caseFingerprint:fingerprint,
    // The applicant's signature and private PDF never appear in this result.
    fulfillmentMode:electronic?"electronic_email":mailing?(review?.fee_payment_method||"not_approved"):"digital_only"
  };
}
