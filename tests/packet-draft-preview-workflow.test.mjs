import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const server=fs.readFileSync(new URL("../server.js",import.meta.url),"utf8");
const html=fs.readFileSync(new URL("../packet.html",import.meta.url),"utf8");

test("The packet UI follows actual customer steps rather than exposing a locked preview first",()=>{
  const first=html.indexOf('id="packetSubmitStep"');
  const second=html.indexOf('id="approvedPreviewPanel"');
  const third=html.indexOf('id="packetPaymentStep"');
  assert.ok(first>0 && first<second && second<third);
  assert.ok(html.indexOf('id="prepareSignedReviewBtn"')<html.indexOf('id="openApprovedPreviewBtn"'));
  assert.ok(html.indexOf('id="openApprovedPreviewBtn"')<html.indexOf('id="generateSealingBtn"'));
  assert.match(html,/Step 1 — Prepare and Submit Your Real Signed Packet/);
  assert.match(html,/Step 2 — Preview Your Actual Application/);
  assert.match(html,/Step 3 — Final Review, Payment and Filing/);
});

test("Authenticated pending draft may be viewed as watermarked images, never unwatermarked PDF",()=>{
  const funcs=server.split('async function savedDraftPreviewForCase(userId,caseId)')[1]
    ?.split('async function previewHasConfirmation(',1)[0];
  assert.ok(funcs);
  assert.match(funcs,/getSavedCaseReviewFacts\(userId,caseId\)/);
  assert.match(funcs,/supabaseRest\("packet_drafts"/);
  assert.match(funcs,/caseReviewFingerprint\(facts.savedCase,facts.charges\)/);
  assert.match(funcs,/private_review_signature_mode!=="drawn"/);
  assert.match(funcs,/path!=="private\/packets\/"\+caseId\+"\/"\+sha\+"\.pdf"/);
  assert.match(funcs,/stage:"draft"/);
  assert.match(funcs,/approvedPreviewForCase\(userId,caseId\)/);
  assert.match(funcs,/stage:"approved"/);
  const preview=server.split('app.get("/api/packet/preview-manifest"')[1]
    ?.split('app.post("/api/packet/confirm-preview"',1)[0];
  assert.ok(preview);
  assert.match(preview,/customerPreviewForCase\(user.id,caseId\)/);
  assert.match(preview,/renderWatermarkedPreviewPage\(original,page,source.pageCount\)/);
  assert.match(preview,/Content-Type","image\/png"/);
  assert.doesNotMatch(preview,/Content-Type","application\/pdf"/);
  assert.match(preview,/reviewStatus:source.stage/);
});

test("Draft stage cannot confirm or buy; approval is still checked by the server",()=>{
  const confirm=server.split('app.post("/api/packet/confirm-preview"')[1]
    ?.split('// This endpoint never returns applicant data',1)[0];
  assert.ok(confirm);
  assert.match(confirm,/approvedPreviewForCase\(user.id,caseId\)/);
  assert.doesNotMatch(confirm,/customerPreviewForCase\(user.id,caseId\)/);
  const readiness=server.split('app.get("/api/packet/checkout-readiness"')[1]
    ?.split('app.get("/api/packet/preview-manifest"',1)[0];
  assert.match(readiness,/previewHasConfirmation\(user.id,caseId\)/);
  const checkout=server.split('app.post("/api/create-checkout-session"')[1]
    ?.split('app.get("/api/find-packet"',1)[0];
  assert.match(checkout,/previewHasConfirmation\(checkoutUser.id,savedCaseId,source\)/);
  const client=html.split('async function openApprovedPacketPreview()')[1]
    ?.split('async function confirmApprovedPacketPreview()',1)[0];
  assert.ok(client);
  assert.match(client,/const approved=manifest.reviewStatus==="approved"/);
  assert.match(client,/approvedPreviewConsentLabel"\)\.hidden=!approved/);
  assert.match(client,/confirmApprovedPreviewBtn"\)\.hidden=!approved/);
  assert.match(client,/Draft preview ready/);
  assert.doesNotMatch(client,/\.download\s*=/);
  const confirmation=html.split('async function confirmApprovedPacketPreview()')[1]
    ?.split('async function downloadApprovedPacket()',1)[0];
  assert.match(confirmation,/approvedPreviewState.stage!=="approved"/);
});

test("No draft is a guided Step 1 state, not a checkout error",()=>{
  assert.match(server,/No signed packet has been submitted yet\. First draw your signature/);
  const preview=html.split('async function openApprovedPacketPreview()')[1]
    ?.split('async function confirmApprovedPacketPreview()',1)[0];
  const catchBlock=preview.split('}catch(error){')[1]||"";
  assert.doesNotMatch(catchBlock,/setCheckoutError\(msg\)/);
  const submit=html.split('async function prepareSignedReviewPdf()')[1]
    ?.split('async function generateSealingPdf()',1)[0];
  assert.ok(submit);
  assert.match(submit,/if\(!response\.ok\|\|result\.ok!==true\)throw/);
  assert.match(submit,/await openApprovedPacketPreview\(\)/);
  assert.ok(submit.indexOf('result.ok!==true') < submit.indexOf('await openApprovedPacketPreview()'));
  assert.match(html,/Your signed packet was received\./);
});

test("a complete applicant-final-review case can proceed without an operator release",()=>{
 const status=server.split('async function packetReleaseStatus(')[1]?.split('function previewFailure(',1)[0];
 assert.ok(status);
 assert.match(status,/if\(!review && !customerNoFeeFinalReviewAllowed\(facts\)\)/);
 assert.match(status,/reviewBasis:"applicant_final_review"/);
 assert.match(status,/previewHasConfirmation\(userId,caseId,finalPreview\)/);
 assert.match(status,/applicant_filing_authorizations/);
 assert.match(status,/Authorize RecordPathAI to submit this case/);
 const readiness=server.split('app.get("/api/packet/checkout-readiness"')[1]?.split('app.get("/api/packet/preview-manifest"',1)[0];
 assert.match(readiness,/reviewBasis:result\.reviewBasis\|\|null/);
 assert.match(status,/await savedDraftPreviewForCase\(userId,caseId\)/);
 assert.match(status,/ready:false,reviewState:"pending_review"/);
 assert.match(status,/reviewState:error\?\.httpStatus===409\?"draft_required":"unavailable"/);
 assert.match(status,/return evaluatePacketRelease/);
 assert.match(html,/This is my final review of the exact watermarked proof/);
 assert.match(html,/final review is recorded\. Payment stays locked/);
 assert.match(html,/Recheck filing requirements/);
 assert.match(html,/review.reviewState==="pending_review"/);
});
test("consumer operator review queue and PDF are private, unchanged and cannot create approval",()=>{
 const queue=server.split('app.get("/api/operator/packet/review-queue"')[1]?.split('app.post("/api/operator/packet/release"',1)[0];
 assert.ok(queue);
 assert.equal((queue.match(/requireOperationsKey\(req,res\)/g)||[]).length,2);
 assert.match(queue,/savedDraftPreviewForCase/);
 assert.match(queue,/fetchExactApprovedPreviewPdf\(source\)/);
 assert.match(queue,/fresh.signedPdfSha!==source.signedPdfSha/);
 assert.match(queue,/fresh.caseSnapshotSha!==source.caseSnapshotSha/);
 assert.doesNotMatch(queue,/method:"POST"|stripe\.checkout|api\.lob\.com/);
});
