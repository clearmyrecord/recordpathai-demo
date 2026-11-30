// Central, server-side filing method policy. A browser may request an option,
// but this module determines the method from the court profile, verified case
// outcomes and independently approved court-fee decision.
import { findCourtProfile } from "./court-profiles.js";
export const WOOD_COURT_PROFILE = "oh-wood-common-pleas";
export const WOOD_CLERK_FILING_EMAIL = "clerkofcourts@woodcountyohio.gov";
export const PERSONAL_PREPARATION_CENTS = 5000;
export const WOOD_CONVICTION_FEE_CENTS = 10000;
export const PROFESSIONAL_MAILING_CENTS = 1000;

const normalize = value => String(value ?? "").trim().toLowerCase().replace(/[ _-]+/g, " ");
const DISMISSED = new Set(["dismissed", "dismissal"]);
const NOT_GUILTY = new Set(["not guilty", "acquitted", "acquittal"]);
const CONVICTED = new Set(["convicted", "conviction", "guilty", "pleaded guilty", "plea of guilty"]);

export function classifyVerifiedDisposition(charges = []) {
  if (!Array.isArray(charges) || charges.length === 0) return { kind: "unknown", reason: "A complete charge inventory is required." };
  const outcomes = charges.map(charge => normalize(
    charge?.final_disposition || charge?.flags?.recordPathIntake?.final_disposition ||
    charge?.disposition || charge?.flags?.recordPathIntake?.disposition
  ));
  if (outcomes.some(value => !value || value === "mixed")) return { kind: "unknown", reason: "Every charge needs a verified final disposition." };
  if (outcomes.every(value => DISMISSED.has(value))) return { kind: "dismissed", outcomes };
  if (outcomes.every(value => NOT_GUILTY.has(value))) return { kind: "not_guilty", outcomes };
  if (outcomes.every(value => CONVICTED.has(value))) return { kind: "conviction", outcomes };
  return { kind: "mixed_or_unverified", outcomes, reason: "Mixed or unsupported dispositions require manual court-rule review." };
}

const reviewedNoFeeApplication = review => Boolean(
  review?.status === "approved" &&
  review?.form_type === "sealing-dismissal" &&
  review?.approved_court_fee_cents === 0 &&
  review?.fee_payment_method === "no_fee" &&
  review?.accepted_fee_waiver !== true &&
  review?.identity_verified === true &&
  review?.official_docket_verified === true &&
  review?.all_charges_verified === true &&
  review?.filing_instructions_verified === true &&
  review?.exact_court_form_verified === true &&
  review?.applicant_signature_verified === true &&
  review?.filing_authorization_verified === true &&
  review?.no_pending_proceedings_verified === true &&
  review?.no_fee_eligibility_verified === true
);

export function determineFilingMethod({
  state, county, courtType, caseId, caseNumber, charges, review,
  applicantFinalReview = null,
  accountType = "personal", professionalEntitled = false,
  applicantAuthorization = null, requestedMethod = null
} = {}) {
  const exactWoodCommonPleas = normalize(state).replaceAll(" ", "") === "oh" || normalize(state) === "ohio";
  const exactCounty = normalize(county).replace(/ county$/, "") === "wood";
  const exactCourt = ["court of common pleas", "common pleas", "common pleas court"].includes(normalize(courtType));
  const profile=findCourtProfile({state,county,courtType});
  if (!exactWoodCommonPleas || !exactCounty || !exactCourt || profile?.id!==WOOD_COURT_PROFILE ||
      review?.court_profile_id && review.court_profile_id !== WOOD_COURT_PROFILE)
    return { supported: false, method: "unsupported", reason: "Only the verified Wood County Court of Common Pleas profile is supported." };
  if (!caseId || !caseNumber || !Array.isArray(charges) || charges.length === 0)
    return { supported: false, method: "blocked", reason: "A saved case number and complete charge inventory are required." };

  const disposition = classifyVerifiedDisposition(charges);
  if (disposition.kind === "dismissed" || disposition.kind === "not_guilty") {
    if (!profile.noFeeEmailFiling?.enabled || !profile.noFeeEmailFiling.dispositions.includes(disposition.kind))
      return { supported: false, method: "blocked", disposition: disposition.kind,
        reason: "This disposition is outside the clerk-confirmed no-fee email filing scope." };
    const finalApplicantReview = accountType === "personal" &&
      applicantFinalReview?.confirmed === true &&
      applicantFinalReview?.caseId === caseId &&
      applicantFinalReview?.formType === "sealing-dismissal" &&
      applicantFinalReview?.allChargesConfirmed === true &&
      applicantFinalReview?.noPendingProceedings === true &&
      /^[a-f0-9]{64}$/.test(String(applicantFinalReview?.signedPdfSha || "")) &&
      /^[a-f0-9]{64}$/.test(String(applicantFinalReview?.caseSnapshotSha || ""));
    if (!reviewedNoFeeApplication(review) && !finalApplicantReview)
      return { supported: false, method: "blocked", disposition: disposition.kind, courtFeeCents: 0,
        reason: "Review the complete saved case and exact signed application before checkout." };
    if (requestedMethod && !["electronic", "electronic_email"].includes(requestedMethod))
      return { supported: false, method: "blocked", disposition: disposition.kind, courtFeeCents: 0,
        reason: "Qualifying no-fee cases use the court-confirmed electronic email route." };
    const professional = accountType === "professional";
    if (professional && !professionalEntitled)
      return { supported: false, method: "blocked", disposition: disposition.kind, courtFeeCents: 0,
        reason: "An active Professional subscription or approved entitlement is required." };
    if (!applicantAuthorization?.confirmed || applicantAuthorization?.caseId !== caseId ||
        !applicantAuthorization?.authorizedAt || applicantAuthorization?.scope !== "submit_to_court")
      return { supported: false, method: "blocked", disposition: disposition.kind, courtFeeCents: 0,
        reason: "The applicant's explicit authorization to submit this case is required." };
    return { supported: true, method: "electronic_email", disposition: disposition.kind,
      courtFeeCents: 0, serviceFeeCents: professional ? 0 : PERSONAL_PREPARATION_CENTS,
      mailingFeeCents: 0, totalCents: professional ? 0 : PERSONAL_PREPARATION_CENTS,
      lobRequired: false, clerkEmail: profile.noFeeEmailFiling.recipient,
      status: "ready_for_electronic_filing" };
  }

  if (disposition.kind === "conviction") {
    if (review?.status !== "approved" || review?.form_type !== "sealing-conviction" ||
        review?.approved_court_fee_cents !== WOOD_CONVICTION_FEE_CENTS ||
        review?.fee_payment_method !== "lob_check")
      return { supported: false, method: "blocked", disposition: "conviction", courtFeeCents: WOOD_CONVICTION_FEE_CENTS,
        reason: "Conviction filings require an approved court-specific physical filing plan and court fee." };
    return { supported: true, method: "physical_mail", disposition: "conviction",
      courtFeeCents: WOOD_CONVICTION_FEE_CENTS,
      serviceFeeCents: accountType === "professional" ? 0 : PERSONAL_PREPARATION_CENTS,
      mailingFeeCents: accountType === "professional" ? PROFESSIONAL_MAILING_CENTS : 0,
      totalCents: accountType === "professional" ? WOOD_CONVICTION_FEE_CENTS + PROFESSIONAL_MAILING_CENTS : WOOD_CONVICTION_FEE_CENTS + PERSONAL_PREPARATION_CENTS,
      lobRequired: true, status: "awaiting_physical_filing" };
  }
  return { supported: false, method: "blocked", disposition: disposition.kind,
    reason: disposition.reason || "No legally verified filing method or court fee is available for this disposition." };
}

export function verifyFilingPayment(session, { userId, caseId, expectedAmountCents, expectedLiveMode = true } = {}) {
  const metadata = session?.metadata || {};
  return Boolean(session?.id && session.status === "complete" && session.payment_status === "paid" &&
    session.livemode === expectedLiveMode && session.currency === "usd" &&
    Number.isSafeInteger(session.amount_total) && session.amount_total === expectedAmountCents &&
    metadata.productType === "record-sealing-packet" && metadata.userId === userId &&
    (metadata.saved_case_id || metadata.case_id) === caseId);
}

export function electronicSubmissionEnabled(env = {}) {
  return env.RECORDPATH_WOOD_EFILING_LIVE_ENABLED === "true" &&
    env.RECORDPATH_EFILING_SENDER_VERIFIED === "true" &&
    Boolean(env.RESEND_API_KEY && env.RECORDWATCH_EMAIL_FROM);
}

export const ELECTRONIC_FILING_STATUSES = Object.freeze([
  "application_prepared", "awaiting_payment_or_authorization", "ready_for_electronic_filing",
  "electronic_submission_pending", "submitted_by_email", "email_delivered",
  "awaiting_court_acknowledgment", "court_receipt_confirmed", "additional_information_required",
  "submission_failed", "court_decision_pending", "completed"
]);

export function courtFilingEmail({ caseNumber }) {
  const safeCase = String(caseNumber || "").trim();
  if (!safeCase || safeCase.length > 45 || /[\r\n]/.test(safeCase)) throw new Error("Valid case number required");
  return {
    to: WOOD_CLERK_FILING_EMAIL,
    subject: `Application for Sealing of Record — Case No. ${safeCase}`,
    text: `Dear Wood County Clerk of Courts,\n\nPlease find attached the completed and signed Application for Sealing of Record and Address Verification form for the referenced case.\n\nCase Number: ${safeCase}\n\nThis application is being submitted on behalf of the authorized applicant and qualifies for filing without a court filing fee.\n\nPlease confirm receipt and advise if any additional documentation is required.\n\nThank you for your assistance,\n\nRecordPathAI Filing Services\nhttps://recordpathai.com`
  };
}

export function validFinalDocuments(documents = []) {
  if (!Array.isArray(documents) || documents.length < 2) return false;
  const required = new Set(["application", "address_verification"]);
  for (const doc of documents) {
    if (!doc || !required.has(doc.kind) && doc.required !== false) return false;
    if (!doc.privatePath || !/^[a-f0-9]{64}$/i.test(String(doc.sha256 || "")) ||
        doc.watermarked === true || doc.caseNumberPresent !== true) return false;
    if (required.has(doc.kind)) required.delete(doc.kind);
  }
  return required.size === 0;
}

export function projectElectronicFiling(job = null) {
  const status = ELECTRONIC_FILING_STATUSES.includes(job?.status) ? job.status : "application_prepared";
  const delivered = status === "email_delivered" || status === "awaiting_court_acknowledgment" ||
    status === "court_receipt_confirmed" || status === "additional_information_required" ||
    status === "court_decision_pending" || status === "completed";
  const accepted = ["court_receipt_confirmed", "additional_information_required", "court_decision_pending", "completed"].includes(status);
  return {
    status,
    email_delivered: delivered,
    court_receipt_confirmed: accepted,
    court_acceptance_confirmed: ["court_decision_pending", "completed"].includes(status),
    summary: job?.court_acknowledgment_status === "rejected"
      ? "The Clerk reported that the submission was rejected. Review the court's response before taking further action."
      : accepted
      ? "The Clerk has acknowledged receipt. The court's filing status and decision are tracked separately."
      : delivered
        ? "The email provider reported delivery. This does not confirm court receipt or acceptance."
        : status === "submission_failed"
          ? "Electronic submission needs support review. Do not resubmit this case; support will reconcile the delivery record."
          : "The application is in the electronic filing workflow. Court submission is not yet confirmed."
  };
}
