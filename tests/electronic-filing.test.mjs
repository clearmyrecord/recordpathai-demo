import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  classifyVerifiedDisposition, determineFilingMethod, verifyFilingPayment,
  electronicSubmissionEnabled, courtFilingEmail, validFinalDocuments,
  ELECTRONIC_FILING_STATUSES, projectElectronicFiling
} from "../src/electronic-filing.js";
import { createHash } from "node:crypto";
import { sendWoodCourtFilingEmail, validateCourtFilingDocuments } from "../src/court-email-dispatch.js";
import { createHmac } from "node:crypto";
import { verifyResendWebhook, mapResendDeliveryEvent } from "../src/resend-webhook.js";

const common = {
  state: "OH", county: "Wood County", courtType: "Court of Common Pleas",
  caseId: "63ef0478-206b-4470-b4e2-6c847d450421", caseNumber: "2026 CR 0123",
  charges: [{ final_disposition: "dismissed" }],
  review: {
    status: "approved", form_type: "sealing-dismissal", approved_court_fee_cents: 0,
    fee_payment_method: "no_fee", accepted_fee_waiver: false,
    identity_verified: true, official_docket_verified: true, all_charges_verified: true,
    filing_instructions_verified: true, exact_court_form_verified: true,
    applicant_signature_verified: true, filing_authorization_verified: true,
    no_pending_proceedings_verified: true, no_fee_eligibility_verified: true
  },
  applicantAuthorization: {
    confirmed: true, caseId: "63ef0478-206b-4470-b4e2-6c847d450421",
    authorizedAt: "2026-11-30T19:00:00Z", scope: "submit_to_court"
  }
};

test("dismissed and not-guilty Wood Common Pleas applications select electronic filing at $50", () => {
  for (const outcome of ["dismissed", "not guilty"]) {
    const result = determineFilingMethod({ ...common, charges: [{ final_disposition: outcome }] });
    assert.equal(result.supported, true);
    assert.equal(result.method, "electronic_email");
    assert.equal(result.courtFeeCents, 0);
    assert.equal(result.totalCents, 5000);
    assert.equal(result.lobRequired, false);
  }
});

test("professional no-fee filings require active entitlement and have no filing or mailing charge", () => {
  const entitled = determineFilingMethod({ ...common, accountType: "professional", professionalEntitled: true });
  assert.equal(entitled.totalCents, 0);
  assert.equal(entitled.mailingFeeCents, 0);
  assert.equal(determineFilingMethod({ ...common, accountType: "professional" }).supported, false);
});

test("only verified outcomes enter the no-fee route", () => {
  for (const outcome of ["no bill", "pardon", "mixed", "pending", ""]) {
    const result = determineFilingMethod({ ...common, charges: [{ final_disposition: outcome }] });
    assert.equal(result.supported, false, outcome);
  }
  assert.equal(classifyVerifiedDisposition([{ final_disposition: "dismissed" }, { final_disposition: "convicted" }]).kind, "mixed_or_unverified");
});

test("missing reviewer safeguards, applicant authorization, or zero court-fee approval block electronic filing", () => {
  assert.equal(determineFilingMethod({ ...common, review: { ...common.review, no_fee_eligibility_verified: false } }).supported, false);
  assert.equal(determineFilingMethod({ ...common, applicantAuthorization: null }).supported, false);
  assert.equal(determineFilingMethod({ ...common, review: { ...common.review, approved_court_fee_cents: 10000 } }).supported, false);
  assert.equal(determineFilingMethod({ ...common, charges: [] }).supported, false);
});

test("a complete Wood dismissal can pass the personal final-review gate without an operator review",()=>{
  const applicantFinalReview={confirmed:true,caseId:common.caseId,formType:"sealing-dismissal",
    allChargesConfirmed:true,noPendingProceedings:true,signedPdfSha:"a".repeat(64),
    caseSnapshotSha:"b".repeat(64)};
  const result=determineFilingMethod({...common,review:null,applicantFinalReview});
  assert.equal(result.supported,true);
  assert.equal(result.method,"electronic_email");
  assert.equal(result.totalCents,5000);
  assert.equal(result.courtFeeCents,0);
  for(const altered of [
    {...applicantFinalReview,confirmed:false},
    {...applicantFinalReview,noPendingProceedings:false},
    {...applicantFinalReview,allChargesConfirmed:false},
    {...applicantFinalReview,signedPdfSha:"bad"}
  ]) assert.equal(determineFilingMethod({...common,review:null,applicantFinalReview:altered}).supported,false);
  assert.equal(determineFilingMethod({...common,review:null,applicantFinalReview,charges:[
    {final_disposition:"dismissed"},{final_disposition:"convicted"}
  ]}).supported,false);
  assert.equal(determineFilingMethod({...common,review:null,applicantFinalReview,
    accountType:"professional",professionalEntitled:true}).supported,false);
});

test("unsupported jurisdiction and ambiguous or mixed dispositions stay blocked", () => {
  assert.equal(determineFilingMethod({ ...common, county: "Lucas" }).method, "unsupported");
  assert.equal(determineFilingMethod({ ...common, charges: [{ final_disposition: "dismissed" }, { final_disposition: "not guilty" }] }).supported, false);
});

test("convictions retain the physical $150 personal and $110 professional route", () => {
  const review = { status: "approved", form_type: "sealing-conviction", approved_court_fee_cents: 10000, fee_payment_method: "lob_check" };
  const personal = determineFilingMethod({ ...common, charges: [{ final_disposition: "convicted" }], review });
  const professional = determineFilingMethod({ ...common, charges: [{ final_disposition: "convicted" }], review, accountType: "professional", professionalEntitled: true });
  assert.equal(personal.method, "physical_mail");
  assert.equal(personal.totalCents, 15000);
  assert.equal(personal.lobRequired, true);
  assert.equal(professional.totalCents, 11000);
});

test("Stripe fulfillment requires a paid, bound session with the exact expected amount", () => {
  const session = { id: "cs_test_123", status: "complete", payment_status: "paid", livemode: false, currency: "usd", amount_total: 5000,
    metadata: { productType: "record-sealing-packet", userId: "user-a", saved_case_id: common.caseId } };
  assert.equal(verifyFilingPayment(session, { userId: "user-a", caseId: common.caseId, expectedAmountCents: 5000, expectedLiveMode: false }), true);
  assert.equal(verifyFilingPayment({ ...session, payment_status: "unpaid" }, { userId: "user-a", caseId: common.caseId, expectedAmountCents: 5000, expectedLiveMode: false }), false);
  assert.equal(verifyFilingPayment({ ...session, amount_total: 15000 }, { userId: "user-a", caseId: common.caseId, expectedAmountCents: 5000, expectedLiveMode: false }), false);
  assert.equal(verifyFilingPayment(session, { userId: "other", caseId: common.caseId, expectedAmountCents: 5000, expectedLiveMode: false }), false);
});

test("live electronic filing requires two separate explicit operational flags", () => {
  assert.equal(electronicSubmissionEnabled({ RESEND_API_KEY: "key", RECORDWATCH_EMAIL_FROM: "filings@example.com" }), false);
  assert.equal(electronicSubmissionEnabled({ RESEND_API_KEY: "key", RECORDWATCH_EMAIL_FROM: "filings@example.com", RECORDPATH_WOOD_EFILING_LIVE_ENABLED: "true" }), false);
  assert.equal(electronicSubmissionEnabled({ RESEND_API_KEY: "key", RECORDWATCH_EMAIL_FROM: "filings@example.com", RECORDPATH_WOOD_EFILING_LIVE_ENABLED: "true", RECORDPATH_EFILING_SENDER_VERIFIED: "true" }), true);
});

test("court email is fixed to the clerk, has the requested subject and no sensitive extras", () => {
  const message = courtFilingEmail({ caseNumber: "2026 CR 0123", applicantName: "Synthetic Applicant" });
  assert.equal(message.to, "clerkofcourts@woodcountyohio.gov");
  assert.match(message.subject, /Case No\. 2026 CR 0123/);
  assert.match(message.text, /qualifies for filing without a court filing fee/);
  assert.doesNotMatch(message.text, /\$50|invoice|marketing|check number|date of birth/i);
  assert.throws(() => courtFilingEmail({ caseNumber: "2026 CR\nBcc: x@example.com", applicantName: "A" }));
});

test("final documents require both unwatermarked case-specific forms", () => {
  const docs = [
    { kind: "application", privatePath: "private/app.pdf", sha256: "a".repeat(64), watermarked: false, caseNumberPresent: true },
    { kind: "address_verification", privatePath: "private/address.pdf", sha256: "b".repeat(64), watermarked: false, caseNumberPresent: true }
  ];
  assert.equal(validFinalDocuments(docs), true);
  assert.equal(validFinalDocuments([{ ...docs[0], watermarked: true }, docs[1]]), false);
  assert.equal(validFinalDocuments([docs[0]]), false);
});

test("Wood's official source order is validated, then delivered as application plus address form",()=>{
  const server=fs.readFileSync(new URL("../server.js",import.meta.url),"utf8");
  const dispatch=server.slice(server.indexOf("async function sendPaidPersonalElectronicFiling("),
    server.indexOf("async function reconcilePaidPacketCheckout("));
  assert.match(dispatch,/sourcePage:1,kind:"application"/);
  assert.match(dispatch,/sourcePage:0,kind:"address_verification"/);
  assert.match(dispatch,/parsed\[application\].*normalizedCase/s);
  assert.match(dispatch,/isOfficialWoodDismissalFormPair\(\[parsed\[address\],parsed\[application\]\]\)/);
});

test("status vocabulary separates provider delivery from court acceptance", () => {
  assert.ok(ELECTRONIC_FILING_STATUSES.includes("email_delivered"));
  assert.ok(ELECTRONIC_FILING_STATUSES.includes("court_receipt_confirmed"));
  assert.notEqual(ELECTRONIC_FILING_STATUSES.indexOf("email_delivered"), ELECTRONIC_FILING_STATUSES.indexOf("court_receipt_confirmed"));
  assert.equal(projectElectronicFiling({ status: "email_delivered" }).court_receipt_confirmed, false);
  assert.equal(projectElectronicFiling({ status: "court_receipt_confirmed" }).court_receipt_confirmed, true);
  assert.equal(projectElectronicFiling({ status: "submission_failed" }).court_acceptance_confirmed, false);
});

test("Resend adapter sends only required validated attachments to the controlled test inbox in tests", async () => {
  const pdf = text => Buffer.from(`%PDF-1.7\n${text}\n%%EOF`);
  const make = (kind, caseNumber) => {
    const bytes = pdf(kind + " " + caseNumber);
    return { kind, bytes, sha256: createHash("sha256").update(bytes).digest("hex"), watermarked: false, caseNumberPresent: true, caseNumber };
  };
  const documents = [make("application", "2026 CR 0123"), make("address_verification", "2026 CR 0123")];
  assert.equal(validateCourtFilingDocuments(documents, "2026 CR 0123"), true);
  let sent;
  const result = await sendWoodCourtFilingEmail({ jobId: "9b92b159-7418-4d1c-a1aa-7ddc58b55fb7", caseNumber: "2026 CR 0123", documents,
    env: { NODE_ENV: "test", RECORDPATH_EFILING_TEST_MODE: "true", RECORDPATH_EFILING_TEST_RECIPIENT: "controlled@example.test",
      RECORDPATH_WOOD_EFILING_LIVE_ENABLED: "true", RECORDPATH_EFILING_SENDER_VERIFIED: "true",
      RESEND_API_KEY: "synthetic", RECORDWATCH_EMAIL_FROM: "filings@example.test" },
    fetchFn: async (url, request) => { sent = { url, request, body: JSON.parse(request.body) }; return { ok: true, json: async () => ({ id: "email_message_123456" }) }; }
  });
  assert.equal(result.status, "submitted_by_email");
  assert.equal(sent.body.to[0], "controlled@example.test");
  assert.equal(sent.body.attachments.length, 2);
  assert.equal(sent.body.attachments[0].filename, "Application-for-Sealing.pdf");
  assert.equal(sent.body.attachments[1].filename, "Address-Verification.pdf");
  assert.match(sent.request.headers["Idempotency-Key"], /9b92b159/);
});

test("email adapter fails closed and does not allow recipient override outside explicit test mode", async () => {
  await assert.rejects(() => sendWoodCourtFilingEmail({ jobId: "9b92b159-7418-4d1c-a1aa-7ddc58b55fb7", caseNumber: "2026 CR 0123", documents: [], env: {} }));
  const bytes = Buffer.from("%PDF-1.7\nsynthetic\n%%EOF");
  const doc = kind => ({ kind, bytes, sha256: createHash("sha256").update(bytes).digest("hex"), watermarked: false, caseNumberPresent: true, caseNumber: "2026 CR 0123" });
  let recipient;
  await sendWoodCourtFilingEmail({ jobId: "9b92b159-7418-4d1c-a1aa-7ddc58b55fb7", caseNumber: "2026 CR 0123", documents: [doc("application"), doc("address_verification")],
    env: { NODE_ENV: "production", RECORDPATH_EFILING_TEST_MODE: "true", RECORDPATH_EFILING_TEST_RECIPIENT: "controlled@example.test",
      RECORDPATH_WOOD_EFILING_LIVE_ENABLED: "true", RECORDPATH_EFILING_SENDER_VERIFIED: "true", RESEND_API_KEY: "synthetic", RECORDWATCH_EMAIL_FROM: "filings@example.test" },
    fetchFn: async (_, request) => { recipient = JSON.parse(request.body).to[0]; return { ok: true, json: async () => ({ id: "email_message_123456" }) }; }
  });
  assert.equal(recipient, "clerkofcourts@woodcountyohio.gov");
});

test("Resend delivery events require fresh Svix signatures and remain distinct from court acknowledgment", () => {
  const raw = Buffer.from('{"type":"email.delivered","data":{"email_id":"email_message_123456"}}');
  const secret = "whsec_" + Buffer.from("synthetic webhook key").toString("base64");
  const id = "msg_abcdefgh1234";
  const timestamp = String(Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
    .update(id + "." + timestamp + ".").update(raw).digest("base64");
  assert.equal(verifyResendWebhook(raw, { "svix-id": id, "svix-timestamp": timestamp, "svix-signature": "v1," + sig }, secret), true);
  assert.equal(verifyResendWebhook(raw, { "svix-id": id, "svix-timestamp": timestamp, "svix-signature": "v1,bad" }, secret), false);
  assert.equal(mapResendDeliveryEvent("email.delivered"), "email_delivered");
  assert.equal(mapResendDeliveryEvent("email.bounced"), "submission_failed");
  assert.equal(mapResendDeliveryEvent("email.sent"), "submitted_by_email");
  assert.equal(mapResendDeliveryEvent("email.delayed"), null);
});
