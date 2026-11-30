import { findCourtProfile } from "./court-profiles.js";

const HTTPS=/^https:\/\/[a-zA-Z0-9.-]+(?::443)?\//;
const BANK=/^bank_[a-zA-Z0-9]+$/;
export function buildCourtCheckRequest({profileInput,review,from,bankAccount,attachmentUrl,attachmentPages,caseReference,approvedCourtFeeCents}={}){
  const profile=findCourtProfile(profileInput);
  if(!profile)throw new Error("Exact court shipping profile is not verified.");
  // Defense in depth: no caller can create a live court check from a
  // profile that still awaits clerk confirmation, even with valid banking.
  if(profile.lobChecksAuthorized!==true)
    throw new Error("Court mailing and combined filing-check acceptance is not authorized.");
  if(review?.status!=="approved"||review?.fee_payment_method!=="lob_check"||
     review.verified_check_payee!==profile.courtFeePayee || !review?.verified_filing_address)
    throw new Error("Human-verified filing check payee and address are required.");
  const amount=Number(approvedCourtFeeCents);
  if(!Number.isSafeInteger(amount)||amount!==10000||review.approved_court_fee_cents!==amount||review.form_type!=="sealing-conviction")
    throw new Error("Court check amount is not approved.");
  const caseNumber=typeof caseReference==="string" ? caseReference.trim() : "";
  if(!caseNumber || caseNumber.length>40 || /[\x00-\x1f\x7f\u2028\u2029]/u.test(caseNumber))
    throw new Error("The complete case number must fit on the 40-character check memo line.");
  if(!BANK.test(bankAccount||""))throw new Error("Verified Lob bank account ID required.");
  if(!HTTPS.test(attachmentUrl||"")||new URL(attachmentUrl).username||new URL(attachmentUrl).password)
    throw new Error("Private signed court PDF needs a temporary HTTPS attachment URL.");
  if(!Number.isInteger(attachmentPages)||attachmentPages<1||attachmentPages>profile.maxAttachmentPages ||
     (profile.requiredAttachmentPages && attachmentPages!==profile.requiredAttachmentPages))
    throw new Error("Lob check attachment must contain exactly the approved court form pages, excluding eligibility guidance.");
  const fields=["name","address_line1","address_city","address_state","address_zip"];
  if(!from || fields.some(k=>!String(from[k]||"").trim()))
    throw new Error("Verified RecordPathAI return mailing address is required.");
  return {
    bank_account:bankAccount,
    amount:amount/100,
    to:{...profile.postalAddress,name:review.verified_check_payee},
    from:{name:from.name,address_line1:from.address_line1,
      ...(from.address_line2?{address_line2:from.address_line2}:{}),
      address_city:from.address_city,address_state:from.address_state,
      address_zip:from.address_zip},
    attachment:attachmentUrl,
    mail_type:"usps_first_class",
    message:"Court filing deposit and attached application",
    memo:caseNumber,
    use_type:"operational"
  };
}
export function requireLobLiveDispatch(env={}){
  return env.RECORDPATH_ENABLE_LIVE_DISPATCH==="true" &&
    env.LOB_LIVE_CHECKS_ENABLED==="true" &&
    env.LOB_CHECK_ATTACHMENTS_APPROVED==="true" &&
    String(env.LOB_LIVE_API_KEY||"").startsWith("live_") &&
    BANK.test(String(env.LOB_VERIFIED_BANK_ID||""));
}

// Keep postal window printing off the official court forms. Lob supplies
// the address sheet and the private application remains exactly two pages.
export function buildCourtLetterRequest({profileInput,review,from,attachmentUrl,attachmentPages}={}) {
  const profile=findCourtProfile(profileInput);
  if(!profile?.dismissalMailingAccepted || review?.status!=="approved" ||
     review.form_type!=="sealing-dismissal" || review.fee_payment_method!=="no_fee" ||
     review.approved_court_fee_cents!==0 || review.accepted_fee_waiver!==false ||
     !review.verified_filing_address)
    throw new Error("An approved no-fee dismissal and verified court address are required.");
  if(attachmentPages!==profile.requiredAttachmentPages || !HTTPS.test(attachmentUrl||"") ||
     new URL(attachmentUrl).username || new URL(attachmentUrl).password)
    throw new Error("The private two-page dismissal application is required.");
  const fields=["name","address_line1","address_city","address_state","address_zip"];
  if(!from || fields.some(field=>typeof from[field]!=="string" || !from[field].trim()))
    throw new Error("Verified RecordPathAI return mailing address is required.");
  const returnAddress=Object.fromEntries([...fields,"address_line2"]
    .filter(field=>typeof from[field]==="string" && from[field].trim())
    .map(field=>[field,from[field]]));
  return {
    to:{...profile.postalAddress},from:returnAddress,file:attachmentUrl,
    address_placement:"insert_blank_page",color:false,double_sided:false,
    mail_type:"usps_first_class",use_type:"operational"
  };
}
