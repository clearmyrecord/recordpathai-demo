// Court-specific operational facts: checked against official sources.
// Adding a profile never authorizes eligibility, collecting money or mailing.
const clean = value => String(value ?? "").trim().toLowerCase().replace(/[\s_]+/g, "-");
export const normalizeCourtState = value => ["oh","ohio"].includes(clean(value)) ? "OH" : clean(value).toUpperCase();
export const normalizeCourtType = value => {
  const c=clean(value);
  return ["court-of-common-pleas","common-pleas","common-pleas-court"].includes(c)
    ? "court-of-common-pleas" : c;
};
export const normalizeCourtCounty = value => clean(value).replace(/-county$/,"");
export const normalizeCourtFormType = value => {
  const c=clean(value);
  if(["sealing-conviction","conviction","convicted","sealing-of-conviction"].includes(c)) return "sealing-conviction";
  if(["sealing-dismissal","nonconviction","dismissal","dismissed","acquittal","not-guilty","no-bill"].includes(c)) return "sealing-dismissal";
  return "";
};
const woodCommon = Object.freeze({
  id:"oh-wood-common-pleas",
  state:"OH", county:"wood", courtType:"court-of-common-pleas",
  courtName:"Wood County Court of Common Pleas",
  clerk:"Wood County Clerk of Courts — Legal Office",
  postalAddress: Object.freeze({
    name:"Wood County Clerk of Courts",
    address_line1:"One Courthouse Square",
    address_line2:"Second Floor, Courthouse",
    address_city:"Bowling Green",address_state:"OH",address_zip:"43402"
  }),
  mailingVerifiedDate:"2026-11-07",
  sourceAddress:"https://clerkofcourt.co.wood.oh.us/167/Location-Hours",
  sourceFees:"https://clerkofcourt.co.wood.oh.us/189/Criminal-Division-of-the-Clerk-of-Courts",
  sourceRules:"https://www.co.wood.oh.us/lawlibrary/Common_Plea_CH3.html",
  officialForm:"https://clerkofcourt.co.wood.oh.us/DocumentCenter/View/142/Application-for-Sealing-295332-Conviction-PDF",
  officialForms:Object.freeze({
    "sealing-conviction":"https://clerkofcourt.co.wood.oh.us/DocumentCenter/View/142/Application-for-Sealing-295332-Conviction-PDF",
    "sealing-dismissal":"https://clerkofcourt.co.wood.oh.us/DocumentCenter/View/143/Application-for-Sealing-295333-Dismissal-PDF"
  }),
  electronicSealingAccepted:false, // No general criminal e-filing portal; see the narrow no-fee email exception below.
  // Rule 3.03(A)(4)(p)*: sealing applications MAY be e-mailed/faxed
  // ONLY after the court deposit was paid to the Clerk in advance.
  preferredFilingRoute:"email-searchable-pdf-after-court-prepayment",
  submissionMethod:"paper-mail-or-prepaid-email-fax",
  emailFiling:Object.freeze({
    allowedAfterCourtPrepayment:true,
    address:"clerkofcourts@woodcountyohio.gov",
    fax:"419-354-9241",
    maxPdfBytes:25*1024*1024,
    searchableUneditablePdfRequired:true,
    physicallySignedSourceRequired:true,
    originalSourceRetainedUntilCaseClosed:true,
    officialReceiptRequired:true, // RecordPathAI requires proof as a conservative release gate.
    fileStampOrDocketConfirmationRequired:true,
    ruleCitation:"Wood County Common Pleas Local Rule 3.03(A)(4)(p), (B), (D), (F), (H)",
    ruleSource:"https://www.woodcountyohio.gov/DocumentCenter/View/2790/Wood-County-Rules-of-Practice-General-Division-of-the-Common-Pleas-of-Wood-County-Ohio-PDF",
    paymentSource:"https://clerkofcourt.co.wood.oh.us/166/Make-a-Payment"
  }),
  noFeeEmailFiling:Object.freeze({
    enabled:true,
    confirmedAt:"2026-11-30",
    recipient:"clerkofcourts@woodcountyohio.gov",
    dispositions:["dismissed","not_guilty"],
    completeDocumentsRequired:true,
    confirmationReference:"Wood County Clerk email, November 30, 2026"
  }),
  courtFeePayee:"Wood County Clerk of Courts", // Official Clerk payment page, verified 2026-11-11.
  payeeSource:"https://clerkofcourt.co.wood.oh.us/166/Make-a-Payment",
  // Deputy Clerk Heidi Cully confirmed on 2026-11-18 that the signed forms
  // and fee check may be mailed together, payable to the Clerk, with the case
  // number on the documents and check. Email filing instead requires online
  // credit-card prepayment; a Lob check cannot fund that separate route.
  clerkMailingAcceptanceConfirmed:true,
  clerkMailingAcceptanceDate:"2026-11-18",
  // Clerk acceptability confirmed by the operator for printed electronic
  // signatures and mailing the two dismissal forms without a fee.
  dismissalMailingAccepted:true,
  lobChecksAuthorized:true, // Operator enabled Wood County on 2026-11-26. Each case still requires signed review and payment.
  mappedApprovedFormTypes:["sealing-conviction","sealing-dismissal"],
  maxAttachmentPages:2, // only address verification + signed application
  requiredAttachmentPages:2, // reject old four-page PDFs including eligibility rules
  trackingGuarantee:false
});

export const courtProfiles = Object.freeze([woodCommon]);

export function findCourtProfile(input={}) {
  const state=normalizeCourtState(input.state||input.caseState||input.case_state);
  const county=normalizeCourtCounty(input.county||input.caseCounty);
  const type=normalizeCourtType(input.courtType||input.court_type);
  return courtProfiles.find(p=>p.state===state && p.county===county && p.courtType===type)||null;
}
export function courtFilingPlan(input={}) {
  const profile=findCourtProfile(input);
  const formType=normalizeCourtFormType(input.formType||input.form_type||input.finalOutcome);
  if(!profile) return {
    supported:false, filingMethod:"unverified", mailReady:false,
    clerkMailingAcceptanceConfirmed:false, onlineFeePaymentReady:false,
    courtFeeCents:null, profileId:null, reason:"No approved court-specific filing profile. Confirm the actual court and current rules."
  };
  const courtFeeCents=formType==="sealing-conviction"?10000:formType==="sealing-dismissal"?0:null;
  return {
    supported:Boolean(formType) && profile.mappedApprovedFormTypes.includes(formType), profileId:profile.id,
    courtName:profile.courtName, address:profile.postalAddress,
    formType,
    officialForm:profile.officialForms?.[formType]||null,
    courtFeeCents, courtFeePayee:profile.courtFeePayee,
    filingMethod:profile.submissionMethod,
    preferredFilingRoute:profile.preferredFilingRoute||null,
    emailFiling:profile.emailFiling||null,
    clerkMailingAcceptanceConfirmed:profile.clerkMailingAcceptanceConfirmed===true,
    // Lob check + attached application in one envelope remains an
    // independently controlled product path; no automatic mail authorization.
    mailReady:profile.clerkMailingAcceptanceConfirmed===true &&
      profile.lobChecksAuthorized===true && Boolean(profile.courtFeePayee),
    onlineFeePaymentReady:false, postalTrackingGuaranteed:profile.trackingGuarantee,
    sourceFees:profile.sourceFees, sourceRules:profile.sourceRules,
    reason:courtFeeCents===null
      ?"All final charge outcomes must be verified before quoting the court deposit."
      :"Court-specific facts identified. Payment, check payee, mailing authorization and legal approval still require verification."
  };
}
