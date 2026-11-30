import {registerProfessionalReviewRoutes} from "./src/professional-signed-review.js";
import {PROFESSIONAL_MAIL_PRODUCT} from "./src/professional-mailing.js";
import { paidSandboxProofSession, createPaidSandboxProof } from "./src/paid-sandbox-proof.js";
import express from "express";
import Stripe from "stripe";
import cors from "cors";
import path from "path";
import dns from "node:dns/promises";
import { PDFDocument } from "pdf-lib";
import { RECORDWATCH_BILLING, recordwatchPlan, assertRecordwatchStripePrice, billingPeriod, verifyRecordwatchSubscription, paidRecordwatchCheckout, recordwatchEntitled } from "./src/recordwatch-billing.js";
import { verifiedPacketSession, verifiedRecordwatchSession, safeCheckoutRedirect, assertFixedPacketAmount, PACKET_PRICE_CENTS } from "./src/payment-security.js";
import { RECORDWATCH_LIFETIME_CENTS, RECORDWATCH_LIFETIME_PRICE_ENV, assertRecordwatchLifetimePrice, paidRecordwatchLifetimeCheckout, lifetimeCaseEntitled, lifetimeCasePurchaseAvailable, lifetimePurchaseGeneration } from "./src/recordwatch-lifetime.js";
import { quotePacketPricing } from "./src/packet-pricing.js";
import { projectPacketFulfillment } from "./src/packet-fulfillment-tracking.js";
import {consumerTrackingSnapshot,checkConsumerTracking} from "./src/consumer-mail-tracking.js";
import { evaluatePacketRelease, caseReviewFingerprint, savedChargeOutcome, expectedFormType, validCaseId } from "./src/packet-release.js";
import { AFFILIATE_COMMISSION_BPS, AFFILIATE_ATTRIBUTION_DAYS, AFFILIATE_HOLD_DAYS, normalizeAffiliateCode, newAffiliateCode, eligibleAffiliatePurchase, affiliateCommissionCents, commissionAvailableAfter } from "./src/affiliate-program.js";
import { affiliatePayoutAmount } from "./src/affiliate-payouts.js";
import { registerAffiliatePayoutRoutes } from "./src/affiliate-payout-service.js";
import { canonicalSmsPhone, validSmsPhone, validAlertEmail, reminderForDate, neutralAlertContent, isPremiumAlertAllowed, validTwilioWebhookSignature, STOP_WORDS } from "./src/recordwatch-alerts.js";
import { providerReadiness, sendPremiumEmail, sendPremiumSms } from "./src/recordwatch-alert-dispatch.js";
import { alertKindEnabled, packetFollowupsForCase, recentVerifiedCourtEvent } from "./src/recordwatch-supplemental-alerts.js";
import { timingSafeEqual, createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { buildCourtCheckRequest, buildCourtLetterRequest, requireLobLiveDispatch } from "./src/lob-checks.js";
import { findCourtProfile, courtFilingPlan } from "./src/court-profiles.js";
import {
  isWoodConvictionFormPair,
  isOfficialWoodConvictionFormPair,
  isOfficialWoodDismissalFormPair
} from "./src/wood-form-pages.js";
import { trustedLobProofUrl, assessLobSandboxProof } from "./src/lob-sandbox-proof-audit.js";
import { renderWatermarkedPreviewPage, confirmedPreviewMatches, MAX_PREVIEW_PAGES } from "./src/packet-preview.js";
import { verifyLivePacketPaymentForLob } from "./src/lob-dispatch-payment-guard.js";
import { validateOfficialPdfSource, readBoundedPdfResponse } from "./src/pdf-source-security.js";
import { runJurisdictionSearch } from "./tools/court-search-core.js";
import { classifyVerifiedDisposition, determineFilingMethod, verifyFilingPayment, electronicSubmissionEnabled, projectElectronicFiling } from "./src/electronic-filing.js";
import { sendWoodCourtFilingEmail } from "./src/court-email-dispatch.js";
import { verifyResendWebhook, mapResendDeliveryEvent } from "./src/resend-webhook.js";

const app = express();
const port = process.env.PORT || 8080;

const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY)
  : null;

// Separate RecordWatch subscription billing from court-packet payments.
// Sandbox prices can be tested without changing the packet-payment provider.
const recordwatchStripe = process.env.STRIPE_RECORDWATCH_SECRET_KEY
  ? new Stripe(process.env.STRIPE_RECORDWATCH_SECRET_KEY)
  : null;

app.use(cors({
  origin: [
    "https://clearmyrecord.github.io",
    "https://recordpathai.com",
    "https://www.recordpathai.com"
  ]
}));

// Private applicant PDF submission; store only to the server's non-public
// Supabase Storage bucket. This does not collect payment, file, or mail.
// Both RecordPathAI Stripe webhook destinations can receive packet checkout events.
// The already-configured RecordWatch destination has its own signing secret;
// both paths must independently verify the signature before calling this routine.
// A completed payment creates paid_hold only. Never dispatch a Lob check here.
async function sendPaidPersonalElectronicFiling(session,fulfillmentJob){
  if(session?.metadata?.fulfillmentMode!=="electronic_email"||
     !electronicSubmissionEnabled(process.env))return {sent:false,reason:"electronic_filing_disabled"};
  const userId=session.metadata.userId,caseId=session.metadata.saved_case_id;
  if(!validCaseId(userId)||!validCaseId(caseId))throw new Error("Invalid electronic filing owner or case");
  const current=await stripe.checkout.sessions.retrieve(session.id,{expand:["payment_intent.latest_charge"]});
  const paymentIntent=current?.payment_intent,charge=paymentIntent?.latest_charge;
  if(!verifyFilingPayment(current,{userId,caseId,expectedAmountCents:5000,expectedLiveMode:true})||
     paymentIntent?.status!=="succeeded"||paymentIntent?.amount!==5000||paymentIntent?.amount_received!==5000||
     charge?.paid!==true||charge?.status!=="succeeded"||charge?.amount_refunded!==0||
     charge?.refunded===true||charge?.disputed===true)
    throw new Error("Filing payment is not current, successful, and refundable-free");
  const authRows=await supabaseRest("applicant_filing_authorizations",{
    query:"?account_type=eq.personal&user_id=eq."+encodeURIComponent(userId)+"&case_id=eq."+encodeURIComponent(caseId)+"&revoked_at=is.null&limit=1"
  });
  const authorization=Array.isArray(authRows)?authRows[0]:null;
  if(!authorization||authorization.authorized_by!==userId||authorization.authorization_scope!=="submit_to_court"||
     authorization.statement_version!=="wood-no-fee-email-v1"||authorization.retained_signed_original!==true)
    throw new Error("Current applicant filing authorization is required");
  const release=await packetReleaseStatus(userId,caseId,"electronic");
  if(!release.ready||release.fulfillmentMode!=="electronic_email")throw new Error("Current electronic filing review is not ready");
  const preview=await customerPreviewForCase(userId,caseId);
  const confirmationRows=await supabaseRest("packet_preview_confirmations",{query:
    "?user_id=eq."+encodeURIComponent(userId)+"&case_id=eq."+encodeURIComponent(caseId)+
    "&select=user_id,case_id,confirmed_at,signed_pdf_sha256,case_snapshot_sha256&limit=1"});
  const finalReviewConfirmation=Array.isArray(confirmationRows)?confirmationRows[0]:null;
  if(!confirmedPreviewMatches(finalReviewConfirmation,preview))throw new Error("Applicant final review confirmation is missing");
  const facts=await getSavedCaseReviewFacts(userId,caseId);
  const reviewRows=await supabaseRest("packet_releases",{
    query:"?user_id=eq."+encodeURIComponent(userId)+"&case_id=eq."+encodeURIComponent(caseId)+"&limit=1"
  });
  const review=Array.isArray(reviewRows)?reviewRows[0]:null;
  const disposition=classifyVerifiedDisposition(facts.charges);
  const method=determineFilingMethod({state:facts.savedCase.case_state,county:facts.savedCase.county,
    courtType:facts.savedCase.court_type,caseId,caseNumber:facts.savedCase.case_number,
    charges:facts.charges,review,accountType:"personal",
    applicantFinalReview:review?null:{confirmed:customerNoFeeFinalReviewAllowed(facts)&&
      await previewHasConfirmation(userId,caseId,preview),caseId,formType:"sealing-dismissal",
      allChargesConfirmed:facts.savedCase.metadata?.recordPathCaseReview?.all_charges_confirmed==="yes",
      noPendingProceedings:facts.savedCase.metadata?.recordPathCaseReview?.proceedings_status==="none",
      signedPdfSha:preview.signedPdfSha,caseSnapshotSha:preview.caseSnapshotSha},
    applicantAuthorization:{confirmed:true,caseId,authorizedAt:authorization.authorized_at,scope:authorization.authorization_scope},
    requestedMethod:"electronic_email"});
  if(!method.supported||method.method!=="electronic_email"||method.courtFeeCents!==0||
     !["dismissed","not_guilty"].includes(disposition.kind))throw new Error("Central filing method policy rejected the case");
  const config=supabaseRestConfig();
  const sourceResponse=await fetch(config.url+"/storage/v1/object/packet-documents/"+preview.path,{
    headers:{apikey:config.key,Authorization:"Bearer "+config.key},signal:AbortSignal.timeout(20000),redirect:"error"
  });
  if(!sourceResponse.ok)throw new Error("Private final application could not be read");
  const sourceBytes=Buffer.from(await sourceResponse.arrayBuffer());
  if(sourceBytes.length>8388608||createHash("sha256").update(sourceBytes).digest("hex")!==preview.signedPdfSha)
    throw new Error("Private final application did not match its approved digest");
  const sourcePdf=await PDFDocument.load(sourceBytes,{throwOnInvalidObject:true});
  if(sourcePdf.getPageCount()!==2)throw new Error("Wood County application must contain exactly the two approved filing pages");
  const documents=[];
  // The official source PDF is ordered Address Verification, then Application.
  // Send the application first and the address form second as separate PDFs.
  for(const item of [{sourcePage:1,kind:"application"},{sourcePage:0,kind:"address_verification"}]){
    const pageDoc=await PDFDocument.create();
    const [page]=await pageDoc.copyPages(sourcePdf,[item.sourcePage]);pageDoc.addPage(page);
    const bytes=Buffer.from(await pageDoc.save());
    documents.push({kind:item.kind,bytes,
      sha256:createHash("sha256").update(bytes).digest("hex"),watermarked:false,
      caseNumberPresent:true,caseNumber:facts.savedCase.case_number});
  }
  const pagesCheck=await (async()=>{
    const {getDocument}=await import("pdfjs-dist/legacy/build/pdf.mjs");
    const parsed=[];
    for(const doc of documents){
      const pdf=await getDocument({data:new Uint8Array(doc.bytes),useSystemFonts:true,isEvalSupported:false}).promise;
      try{const page=await pdf.getPage(1);const text=await page.getTextContent();parsed.push(text.items.map(x=>String(x.str||"")).join(" "));}
      finally{await pdf.destroy();}
    }
    const normalizedCase=String(facts.savedCase.case_number).replace(/\s+/g,"").toLowerCase();
    const application=documents.findIndex(doc=>doc.kind==="application");
    const address=documents.findIndex(doc=>doc.kind==="address_verification");
    return parsed.length===2&&application>=0&&address>=0&&
      parsed[application].replace(/\s+/g,"").toLowerCase().includes(normalizedCase)&&
      isOfficialWoodDismissalFormPair([parsed[address],parsed[application]]);
  })();
  if(!pagesCheck)throw new Error("Final documents do not contain the reviewed case number and official two-form pair");
  const jobId=randomUUID();
  const documentRefs=[];
  for(const doc of documents){
    const objectPath="private/electronic-filings/"+caseId+"/"+jobId+"/"+doc.kind+"-"+doc.sha256+".pdf";
    const saved=await fetch(config.url+"/storage/v1/object/packet-documents/"+objectPath,{
      method:"POST",headers:{apikey:config.key,Authorization:"Bearer "+config.key,
        "Content-Type":"application/pdf","x-upsert":"false"},body:doc.bytes,signal:AbortSignal.timeout(20000)
    });
    if(!saved.ok)throw new Error("Private final document storage failed");
    documentRefs.push({kind:doc.kind,private_path:objectPath,sha256:doc.sha256,watermarked:false,
      case_number_present:true,case_number:facts.savedCase.case_number});
  }
  const now=new Date().toISOString();
  const jobRows=await supabaseRest("court_email_filing_jobs",{
    method:"POST",query:"?on_conflict=account_type,case_id",
    prefer:"resolution=ignore-duplicates,return=representation",
    body:{id:jobId,account_type:"personal",user_id:userId,case_id:caseId,
      court_profile_id:"oh-wood-common-pleas",jurisdiction:{state:"OH",county:"Wood",court:"Court of Common Pleas"},
      case_number:facts.savedCase.case_number,disposition:disposition.kind,
      status:"ready_for_electronic_filing",court_fee_cents:0,service_fee_cents:5000,mailing_fee_cents:0,
      applicant_authorized_by:userId,applicant_authorized_at:authorization.authorized_at,
      authorization_scope:"submit_to_court",authorization_version:authorization.statement_version,
      authorization_evidence:{authorization_id:authorization.id,retained_signed_original:true,
        final_review:{basis:review?"reviewer_approved_applicant_confirmation":"applicant_final_review",
          confirmed_at:finalReviewConfirmation.confirmed_at,
          signed_pdf_sha256:finalReviewConfirmation.signed_pdf_sha256,
          case_snapshot_sha256:finalReviewConfirmation.case_snapshot_sha256}},
      stripe_session_id:current.id,stripe_verified_at:now,final_document_refs:documentRefs,
      fulfillment_job_id:fulfillmentJob?.id||null}
  });
  let job=Array.isArray(jobRows)?jobRows[0]:null;
  if(!job){const existing=await supabaseRest("court_email_filing_jobs",{
    query:"?account_type=eq.personal&case_id=eq."+encodeURIComponent(caseId)+"&limit=1"});job=Array.isArray(existing)?existing[0]:null;}
  if(!job||job.case_id!==caseId||job.user_id!==userId||job.stripe_session_id!==current.id)
    throw new Error("Electronic filing job was not durably recorded");
  if(job.status!=="ready_for_electronic_filing")return {sent:false,status:job.status,duplicate:true};
  const claimed=await supabaseRest("rpc/claim_court_email_filing",{method:"POST",body:{p_job_id:job.id}});
  if(!Array.isArray(claimed)||claimed.length!==1)return {sent:false,status:job.status,duplicate:true};
  try{
    const receipt=await sendWoodCourtFilingEmail({jobId:job.id,caseNumber:facts.savedCase.case_number,documents,env:process.env});
    const saved=await supabaseRest("court_email_filing_jobs",{
      method:"PATCH",query:"?id=eq."+encodeURIComponent(job.id)+"&status=eq.electronic_submission_pending",
      prefer:"return=representation",body:{status:"submitted_by_email",email_provider_message_id:receipt.id,
        email_submitted_at:new Date().toISOString(),court_acknowledgment_status:"pending"}
    });
    if(!Array.isArray(saved)||saved.length!==1)throw new Error("Submission receipt was not durably stored");
    await supabaseRest("court_email_filing_events",{method:"POST",body:{job_id:job.id,
      event_key:"resend:"+receipt.id,status:"submitted_by_email",actor_type:"provider",
      provider_event_id:receipt.id,event_details:{provider:"resend",document_count:2}}});
    return {sent:true,status:"submitted_by_email",messageId:receipt.id};
  }catch(error){
    await supabaseRest("court_email_filing_jobs",{
      method:"PATCH",query:"?id=eq."+encodeURIComponent(job.id)+"&status=eq.electronic_submission_pending",
      body:{status:"submission_failed",failure_reason:"email_provider_or_receipt_persistence_failed",
        retry_history:[...(job.retry_history||[]),{attempted_at:new Date().toISOString(),result:"reconcile_required"}]}
    }).catch(()=>{});
    throw error;
  }
}

async function reconcilePaidPacketCheckout(session,res,verifiedEvent){
  // This receipt is created exclusively after Stripe SDK HMAC verification
  // in either webhook route. A fabricated or sandbox event never qualifies.
  if(session?.metadata?.productType==="record-sealing-packet" &&
     (!verifiedEvent || !/^evt_[A-Za-z0-9_]{1,200}$/.test(String(verifiedEvent.id||"")) ||
      verifiedEvent.livemode!==true ||
      !["checkout.session.completed","checkout.session.async_payment_succeeded"].includes(verifiedEvent.type) ||
      verifiedEvent.data?.object?.id!==session?.id))
    return res.status(400).json({ok:false,error:"Verified live Stripe event required."});
  if(session?.metadata?.productType!=="record-sealing-packet")
    return res.json({received:true,ignored:true});
  if(!stripe||!packetDatabaseReady())
    return res.status(503).json({ok:false,error:"Packet payment verification or private queue unavailable."});
  if(session?.status==="complete" && session?.payment_status!=="paid")
    return res.json({received:true,pending_payment:true});
  if(typeof session?.id!=="string" || !/^cs_live_[A-Za-z0-9]+$/.test(session.id) ||
     session.livemode!==true)
    return res.status(400).json({ok:false,error:"Live packet checkout session required."});
  try{
    // Verify current Stripe state, rather than trusting only the webhook snapshot.
    const current=await stripe.checkout.sessions.retrieve(session.id);
    const owner=current?.metadata?.userId,caseId=current?.metadata?.saved_case_id;
    if(current?.livemode!==true || current?.id!==session.id ||
       !/^cs_live_[A-Za-z0-9]+$/.test(current.id) ||
       !validCaseId(owner)||!validCaseId(caseId) ||
       !verifiedPacketSession(current,owner,caseId))
      return res.status(400).json({ok:false,error:"Session is not a verified paid court packet."});
    const fee=Number(current.metadata.courtFeeCents||0);
    const method=current.metadata.fulfillmentMode||"";
    if(!Number.isSafeInteger(fee)||fee<0||
       !["lob_check","court_online","no_fee","digital_only","electronic_email"].includes(method) ||
       (method==="lob_check" && fee===0) ||
       (method==="no_fee" && fee!==0) ||
       ((method==="digital_only"||method==="electronic_email") && (fee!==0 || current.amount_total!==PACKET_PRICE_CENTS)))
      return res.status(400).json({ok:false,error:"Court-fee settlement metadata missing."});
    await supabaseRest("packet_fulfillment_jobs",{
      method:"POST",query:"?on_conflict=stripe_session_id",
      prefer:"resolution=ignore-duplicates,return=representation",
      body:{user_id:owner,case_id:caseId,stripe_session_id:current.id,
        status:"paid_hold",court_fee_cents:fee,payment_method:method}
    });
    // Read back the actual persisted queue row before storing event evidence.
    // This is distinct from a simulated Stripe checkout or an offline mock.
    const matched=await supabaseRest("packet_fulfillment_jobs",{
      query:"?select=stripe_session_id,user_id,case_id,status,court_fee_cents,payment_method"+
        "&stripe_session_id=eq."+encodeURIComponent(current.id)+"&limit=1"
    });
    const hold=Array.isArray(matched)?matched[0]:null;
    if(!hold || hold.stripe_session_id!==current.id ||
       hold.user_id!==owner || hold.case_id!==caseId ||
       !String(hold.status||"") || Number(hold.court_fee_cents)!==fee ||
       hold.payment_method!==method)
      throw new Error("Paid packet fulfillment write was not confirmed.");
    // Idempotent private audit. The unique Stripe event ID ensures webhook
    // redelivery cannot create duplicate acceptance evidence or mail.
    await supabaseRest("packet_payment_webhook_receipts",{
      method:"POST",query:"?on_conflict=event_id",
      prefer:"resolution=ignore-duplicates,return=representation",
      body:{event_id:verifiedEvent.id,stripe_session_id:current.id,
        event_type:verifiedEvent.type}
    });
    await syncVerifiedPacketPurchaseRecords(current,owner,caseId);
    // Court deposit is passed to the court, not an affiliate commission base.
    await recordAffiliateCommission(current,"packet_preparation",owner,PACKET_PRICE_CENTS);
    let electronic=null;
    if(method==="electronic_email")electronic=await sendPaidPersonalElectronicFiling(current,hold);
    return res.json({received:true,product:"record-sealing-packet",
      status:electronic?.status||"paid_hold",electronic_submission:Boolean(electronic?.sent)});
  }catch(error){
    console.warn("Stripe packet reconciliation unavailable",error?.name||"unknown");
    return res.status(503).json({ok:false,error:"Stripe payment or private fulfillment queue unavailable; delivery will retry."});
  }
}

// Recover the account ledger and saved-case payment marker from a Stripe
// session that has been independently verified by the server. Both writes are
// idempotent, so webhook retries and a later dashboard refresh are safe.
async function syncVerifiedPacketPurchaseRecords(session,userId,caseId){
  if(!verifiedPacketSession(session,userId,caseId) ||
     !validCaseId(userId) || !validCaseId(caseId))
    throw new Error("Verified packet payment required for account reconciliation.");
  const metadata=Object.assign({},session.metadata,{product:"packet_generation",
    idempotency_key:"packet:"+session.id});
  await createLedgerEntry({
    user_id:userId,case_id:caseId,entry_type:"packet_purchase",
    description:"RecordPathAI packet purchase",amount_cents:session.amount_total,
    debit_cents:session.amount_total,credit_cents:0,status:"posted",
    stripe_session_id:session.id,
    stripe_payment_intent_id:typeof session.payment_intent==="string"?session.payment_intent:session.payment_intent?.id||null,
    stripe_customer_id:typeof session.customer==="string"?session.customer:session.customer?.id||null,
    related_packet_id:session.client_reference_id||null,metadata
  },{userId});
  const [ledgerRow]=await supabaseRest("user_ledger_entries",{
    query:"?user_id=eq."+encodeURIComponent(userId)+"&stripe_session_id=eq."+
      encodeURIComponent(session.id)+"&limit=1"
  });
  if(!ledgerRow || ledgerRow.status!=="posted")
    throw new Error("Verified packet purchase was not persisted to the account ledger.");
  const caseQuery="?id=eq."+encodeURIComponent(caseId)+"&user_id=eq."+encodeURIComponent(userId)+
    "&select=id,packet_status,packet_paid_at&limit=1";
  const [savedCase]=await supabaseRest("saved_cases",{query:caseQuery});
  if(!savedCase||savedCase.id!==caseId)
    throw new Error("Verified packet payment was not linked to the saved case.");
  if(!savedCase.packet_paid_at){
    const now=new Date().toISOString();
    const rows=await supabaseRest("saved_cases",{
      method:"PATCH",query:caseQuery,
      body:{packet_status:"paid",packet_paid_at:now,updated_at:now},
      prefer:"return=representation"
    });
    if(!Array.isArray(rows)||!rows.some(row=>row.id===caseId))
      throw new Error("Verified packet payment was not linked to the saved case.");
  }
  return {ledger_recorded:true,case_payment_recorded:true,duplicate:false};
}

// Stripe requires the original raw body for signature verification.
// Payment completion creates a persistent paid-but-NOT-mailed job only.
// Dedicated RecordWatch Stripe Billing webhook. Sandbox and live endpoints
// sign with separate secrets and MUST never be mistaken for packet payments.
app.post("/api/recordwatch/stripe-webhook",express.raw({type:"application/json",limit:"256kb"}),async(req,res)=>{
  const secret=process.env.STRIPE_RECORDWATCH_WEBHOOK_SECRET||"";
  if(!recordwatchStripe||!secret||!packetDatabaseReady())
    return res.status(503).json({ok:false,error:"RecordWatch Stripe webhook is not ready."});
  let event;
  try {
    event=recordwatchStripe.webhooks.constructEvent(req.body,req.get("stripe-signature"),secret);
  }catch{
    return res.status(400).json({ok:false,error:"Invalid RecordWatch Stripe signature."});
  }
  try {
    // Refunds and disputes revoke only the affected Stripe-verified case purchase.
    if(["charge.refunded","charge.dispute.created"].includes(event.type)){
      const charge=event.type==="charge.refunded" ? event.data?.object : null;
      const dispute=event.type==="charge.dispute.created" ? event.data?.object : null;
      const piId=typeof (charge?.payment_intent||dispute?.payment_intent)==="string"
        ? (charge?.payment_intent||dispute?.payment_intent)
        : (charge?.payment_intent||dispute?.payment_intent)?.id;
      if(!piId?.startsWith("pi_"))return res.json({received:true});
      const rows=await supabaseRest("recordwatch_lifetime_cases",{
        query:"?stripe_payment_intent_id=eq."+encodeURIComponent(piId)+"&limit=1"
      });
      // Packet purchases use the same signed endpoint; reverse any packet
      // affiliate commission even if this payment has no RecordWatch row.
      if(!Array.isArray(rows)||!rows[0]){
        await voidAffiliateCommission(piId,dispute?"dispute":"refund");
        return res.json({received:true});
      }
      // Match the EXACT refunded payment, not just the reusable case row ID.
      // A delayed refund for an old purchase must never revoke a later repurchase.
      const revoked=await supabaseRest("recordwatch_lifetime_cases",{
        method:"PATCH",query:"?id=eq."+encodeURIComponent(rows[0].id)+
          "&stripe_payment_intent_id=eq."+encodeURIComponent(piId)+
          "&status=eq.active",
        body:{status:dispute?"disputed":"refunded",revoked_at:new Date().toISOString(),updated_at:new Date().toISOString()},
        prefer:"return=representation"
      });
      await voidAffiliateCommission(piId,dispute?"dispute":"refund");
      return res.json({received:true,product:"premium_recordwatch_lifetime",
        revoked:Array.isArray(revoked)&&revoked.length>0});
    }
    if(["customer.subscription.created","customer.subscription.updated","customer.subscription.deleted"].includes(event.type)){
      const raw=event.data?.object;
      if(raw?.metadata?.product!=="premium_recordwatch")return res.json({received:true});
      const sub=event.type==="customer.subscription.deleted" ? raw : await recordwatchStripe.subscriptions.retrieve(raw.id);
      await syncVerifiedRecordwatchStripeSubscription(sub);
      return res.json({received:true,product:"premium_recordwatch"});
    }
    if(["invoice.paid","invoice.payment_failed"].includes(event.type)){
      const invoice=event.data?.object||{};
      const subId=typeof invoice.subscription==="string"?invoice.subscription:
        invoice.subscription?.id||invoice.parent?.subscription_details?.subscription||"";
      if(!subId)return res.json({received:true});
      const sub=await recordwatchStripe.subscriptions.retrieve(subId);
      if(sub?.metadata?.product!=="premium_recordwatch")return res.json({received:true});
      await syncVerifiedRecordwatchStripeSubscription(sub);
      return res.json({received:true,product:"premium_recordwatch"});
    }
    if(!["checkout.session.completed","checkout.session.async_payment_succeeded"].includes(event.type))
      return res.json({received:true});
    const session=event.data?.object;
    if(session?.metadata?.productType===PROFESSIONAL_MAIL_PRODUCT)
      return await professionalMailing.reconcile(session,res,event);
    if(session?.metadata?.productType==="record-sealing-packet")
      return await reconcilePaidPacketCheckout(session,res,event);
    if(session?.metadata?.product==="premium_recordwatch_lifetime"){
      const verified=await verifiedRecordwatchLifetimeSession(session.id,
        session.metadata.user_id,session.metadata.saved_case_id);
      const entitlement=await upsertRecordwatchLifetimeCase(verified);
      if(entitlement.stripe_checkout_session_id===verified.id && lifetimeCaseEntitled(entitlement,entitlement.saved_case_id)){
        await createRecordwatchLedgerEntryFromSession(verified.metadata.user_id,verified,"lifetime_case");
        await recordAffiliateCommission(verified,"recordwatch_lifetime",verified.metadata.user_id,RECORDWATCH_LIFETIME_CENTS);
      }
      return res.json({received:true,product:"premium_recordwatch_lifetime",case_id:entitlement.saved_case_id});
    }
    if(session?.metadata?.product!=="premium_recordwatch")return res.json({received:true});
    if(!paidRecordwatchCheckout(session,session.metadata.user_id))
      return res.status(400).json({ok:false,error:"RecordWatch payment is not verified."});
    const subId=typeof session.subscription==="string"?session.subscription:session.subscription?.id;
    const sub=await recordwatchStripe.subscriptions.retrieve(subId);
    const plan=verifyRecordwatchSubscription(sub,process.env,session.metadata.user_id);
    if(plan!==session.metadata.plan)
      return res.status(400).json({ok:false,error:"RecordWatch subscription plan mismatch."});
    await syncVerifiedRecordwatchStripeSubscription(sub,session.id);
    await createRecordwatchLedgerEntryFromSession(session.metadata.user_id,session,plan);
    return res.json({received:true,product:"premium_recordwatch"});
  }catch(error){
    console.warn("RecordWatch webhook reconciliation failed",error?.name||"unknown");
    return res.status(503).json({ok:false,error:"Could not reconcile Stripe event; delivery will retry."});
  }
});

// The original packet webhook remains independent, preserving paid-hold
// fulfillment for court packets and refusing RecordWatch subscription events.
// Professional routes are independent of the consumer raw Stripe webhook.
const professionalMailing=registerProfessionalReviewRoutes(app,{express,publicSupabaseConfig,supabaseRestConfig,requireApiUser,getBearerToken,mailing:{rest:supabaseRest,config:supabaseRestConfig,stripe,requireOperationsKey,lobBankVerified}});

app.post("/api/stripe/webhook",express.raw({type:"application/json",limit:"256kb"}),async(req,res)=>{
  const secret=process.env.STRIPE_WEBHOOK_SECRET||"";
  if(!stripe||!secret||!packetDatabaseReady())
    return res.status(503).json({ok:false,error:"Verified Stripe webhook persistence unavailable."});
  let event;
  try{
    event=stripe.webhooks.constructEvent(req.body,req.get("stripe-signature"),secret);
  }catch{return res.status(400).json({ok:false,error:"Invalid Stripe signature."});}
  if(["charge.refunded","charge.dispute.created"].includes(event.type)){
    const raw=event.data?.object||{};
    const pi=typeof raw.payment_intent==="string" ? raw.payment_intent : raw.payment_intent?.id;
    try { await voidAffiliateCommission(pi,event.type==="charge.refunded"?"refund":"dispute"); }
    catch { return res.status(503).json({received:false,error:"Affiliate refund reconciliation will retry."}); }
    return res.json({received:true});
  }
  if(!["checkout.session.completed","checkout.session.async_payment_succeeded"].includes(event.type))
    return res.json({received:true});
  const session=event.data?.object;
  if(session?.metadata?.productType===PROFESSIONAL_MAIL_PRODUCT)return await professionalMailing.reconcile(session,res,event);
  return await reconcilePaidPacketCheckout(session,res,event);
});

app.post("/api/packet/private-upload",express.raw({type:"application/pdf",limit:"8mb"}),async(req,res)=>{
  const user=await requireApiUser(req,res);
  if(!user)return;
  const caseId=safe(req.get("x-recordpath-case-id"));
  if(!validCaseId(caseId))return res.status(400).json({ok:false,error:"Saved case ID required."});
  // Only the signed-in case owner can upload, and only after explicitly
  // authorizing preparation/private review of their drawn signature.
  // This consent never authorizes a Stripe charge or a court filing.
  if(req.get("x-recordpath-private-review-consent")!=="yes" ||
     req.get("x-recordpath-signature-mode")!=="drawn")
    return res.status(400).json({ok:false,error:
      "Explicit authorization to prepare and privately review this drawn-signature PDF is required."});
  if(!packetDatabaseReady())return res.status(503).json({ok:false,error:"Private packet storage has not been configured."});
  const bytes=req.body;
  if(!Buffer.isBuffer(bytes)||bytes.length<500 || bytes.length>8388608 ||
     bytes.subarray(0,8).toString("ascii").indexOf("%PDF-")!==0 ||
     !bytes.subarray(Math.max(0,bytes.length-2048)).toString("latin1").includes("%%EOF"))
    return res.status(400).json({ok:false,error:"A valid PDF under 8 MB is required."});
  try {
    // Validate PDF structure and page count before accepting the signed review
    // copy. Lob checks support up to 6 PDF attachment pages.
    const {getDocument}=await import("pdfjs-dist/legacy/build/pdf.mjs");
    const parser=getDocument({data:new Uint8Array(bytes),useSystemFonts:true});
    const document=await parser.promise;
    const pdfPages=document.numPages;
    if(!Number.isInteger(pdfPages)||pdfPages<1||pdfPages>6) {
      await document.destroy();
      return res.status(400).json({ok:false,error:"Signed court PDF must contain 1 to 6 pages for check attachment."});
    }
    const facts=await getSavedCaseReviewFacts(user.id,caseId);
    const woodCourt=findCourtProfile({state:facts.savedCase.case_state,
      county:facts.savedCase.county,courtType:facts.savedCase.court_type});
    if(woodCourt?.id==="oh-wood-common-pleas") {
      // The clerk's published PDF contains two eligibility-guide pages followed
      // by TWO required filing forms. Only the two forms may enter private review.
      if(pdfPages!==2) {
        await document.destroy();
        return res.status(400).json({ok:false,error:
          "Wood County filing PDF must contain exactly two completed form pages, without eligibility rules."});
      }
      const pageText=[];
      for(let i=1;i<=2;i++){
        const page=await document.getPage(i);
        const content=await page.getTextContent();
        pageText.push(content.items.map(item=>String(item.str||"")).join(""));
      }
      await document.destroy();
      const formType=expectedFormType(facts.savedCase,facts.charges);
      if(!formType)return res.status(409).json({ok:false,error:"Verify the final disposition for every count in Record Details."});
      const allDismissed=formType==="sealing-dismissal";
      const officialPair=allDismissed
        ? isOfficialWoodDismissalFormPair(pageText)
        : isOfficialWoodConvictionFormPair(pageText);
      if(!officialPair) {
        return res.status(400).json({ok:false,error:
          allDismissed
            ? "Wood County dismissal packets must use the official Clerk address-verification and R.C. 2953.33 dismissal-application pages."
            : "Wood County conviction packets must use the official Clerk address-verification and conviction-application pages, not a synthetic test form."});
      }
    } else await document.destroy();
    const sha=createHash("sha256").update(bytes).digest("hex");
    const objectPath="private/packets/"+caseId+"/"+sha+".pdf";
    const config=supabaseRestConfig();
    const response=await fetch(config.url+"/storage/v1/object/packet-documents/"+objectPath,{
      method:"POST",headers:{
        apikey:config.key,Authorization:"Bearer "+config.key,
        "Content-Type":"application/pdf","x-upsert":"true"
      },body:bytes,signal:AbortSignal.timeout(20000)
    });
    if(!response.ok)throw new Error("Private PDF storage unavailable.");
    const snapshot=caseReviewFingerprint(facts.savedCase,facts.charges);
    await supabaseRest("packet_drafts",{
      method:"POST",query:"?on_conflict=case_id",
      prefer:"resolution=merge-duplicates,return=representation",
      body:{case_id:caseId,user_id:user.id,case_snapshot_sha256:snapshot,
        signed_pdf_sha256:sha,signed_pdf_private_path:objectPath,pdf_pages:pdfPages,
        private_review_authorized_at:new Date().toISOString(),
        private_review_signature_mode:"drawn"}
    });
    res.setHeader("Cache-Control","no-store, private");
    return res.json({ok:true,storedFor:"private_review",case_id:caseId,
      signed_pdf_sha256:sha,case_snapshot_sha256:snapshot,
      note:"Review copy received. This is not a filing, payment, or mailing."});
  }catch(error){
    console.warn("Private packet upload failed",error?.name||"unknown");
    return res.status(503).json({ok:false,error:"Unable to save signed review PDF. No payment or mail was created."});
  }
});

app.post("/api/packet/sandbox-stripe-webhook",express.raw({type:"application/json",limit:"256kb"}),async(req,res)=>{
  const key=process.env.STRIPE_TEST_SECRET_KEY||"";
  const secret=process.env.STRIPE_TEST_PACKET_WEBHOOK_SECRET||"";
  if(!key.startsWith("sk_test_") || !secret.startsWith("whsec_"))
    return res.status(503).json({error:"Packet sandbox webhook is not configured."});
  let event;
  try{
    event=new Stripe(key).webhooks.constructEvent(req.body,req.get("stripe-signature"),secret);
  }catch{return res.status(400).json({error:"Invalid sandbox webhook signature."});}
  const object=event.data?.object;
  if(event.livemode!==false || !["checkout.session.completed","checkout.session.async_payment_succeeded"].includes(event.type) ||
    object?.livemode!==false || object?.metadata?.productType!=="packet-sandbox-simulation" ||
    object?.metadata?.lobProof!=="wood-conviction-v1" || object.payment_status!=="paid")
    return res.json({received:true,ignored:true});
  return reconcileSandboxProof(object.id,res,event.id);
});

app.post("/api/webhooks/resend/court-filing",express.raw({type:"application/json",limit:"256kb"}),async(req,res)=>{
  const secret=process.env.RESEND_COURT_FILING_WEBHOOK_SECRET||"";
  const headers={"svix-id":req.get("svix-id"),"svix-timestamp":req.get("svix-timestamp"),"svix-signature":req.get("svix-signature")};
  if(!secret||!verifyResendWebhook(req.body,headers,secret))
    return res.status(400).json({ok:false,error:"Invalid or expired Resend webhook signature."});
  let event;
  try{event=JSON.parse(req.body.toString("utf8"));}catch{return res.status(400).json({ok:false,error:"Invalid provider event."});}
  const target=mapResendDeliveryEvent(event?.type);
  if(!target)return res.json({received:true,ignored:true});
  const messageId=String(event?.data?.email_id||event?.data?.id||"");
  if(!/^[-a-z0-9]{8,200}$/i.test(messageId))return res.status(400).json({ok:false,error:"Provider message reference is invalid."});
  try{
    const rows=await supabaseRest("court_email_filing_jobs",{
      query:"?email_provider_message_id=eq."+encodeURIComponent(messageId)+"&select=id,status,email_delivered_at&limit=1"
    });
    const job=Array.isArray(rows)?rows[0]:null;
    if(!job)return res.json({received:true,unmatched:true});
    const eventId=safe(headers["svix-id"]);
    await supabaseRest("court_email_filing_events",{method:"POST",query:"?on_conflict=job_id,event_key",
      prefer:"resolution=ignore-duplicates,return=minimal",body:{job_id:job.id,event_key:"resend-event:"+eventId,
        status:target,actor_type:"provider",provider_event_id:messageId,
        event_details:{provider:"resend",event_type:event.type}}});
    const body=target==="email_delivered"
      ? {status:"email_delivered",email_delivered_at:job.email_delivered_at||new Date().toISOString()}
      : target==="submission_failed"
        ? {status:"submission_failed",failure_reason:"email_provider_reported_non_delivery"}
        : {status:"submitted_by_email"};
    await supabaseRest("court_email_filing_jobs",{method:"PATCH",
      query:"?id=eq."+encodeURIComponent(job.id)+"&status=in.(submitted_by_email,email_delivered,awaiting_court_acknowledgment)",body});
    return res.json({received:true});
  }catch{
    return res.status(503).json({ok:false,error:"Provider delivery event could not be recorded."});
  }
});

// Clerk receipt and decisions are recorded by an authorized operator only.
// Provider delivery remains separate from court receipt or acceptance.
app.post("/api/operator/court-email-filings/:jobId/acknowledgment",express.json({limit:"4kb"}),async(req,res)=>{
  if(!requireOperationsKey(req,res))return;
  const jobId=safe(req.params.jobId),status=req.body?.status;
  const reference=typeof req.body?.reference==="string"?req.body.reference.trim():"";
  if(!validCaseId(jobId)||!['received','needs_information','accepted','rejected'].includes(status)||reference.length>120||/[\r\n]/.test(reference))
    return res.status(400).json({ok:false,error:"Valid court acknowledgment is required."});
  const jobStatus=status==="received"?"court_receipt_confirmed":status==="needs_information"||status==="rejected"?"additional_information_required":"court_decision_pending";
  try{
    const rows=await supabaseRest("court_email_filing_jobs",{method:"PATCH",
      query:"?id=eq."+encodeURIComponent(jobId)+"&status=in.(submitted_by_email,email_delivered,awaiting_court_acknowledgment,court_receipt_confirmed,additional_information_required,court_decision_pending)",
      prefer:"return=representation",body:{status:jobStatus,court_acknowledgment_status:status,
        court_acknowledged_at:new Date().toISOString(),court_acknowledgment_reference:reference||null}});
    const job=Array.isArray(rows)?rows[0]:null;if(!job)return res.status(409).json({ok:false,error:"No eligible electronic filing job was updated."});
    await supabaseRest("court_email_filing_events",{method:"POST",query:"?on_conflict=job_id,event_key",
      prefer:"resolution=ignore-duplicates,return=minimal",body:{job_id:job.id,event_key:"court-ack:"+status+":"+(reference||"no-reference"),
        status:jobStatus,actor_type:"operator",event_details:{court_acknowledgment_status:status,reference:reference||null}}});
    return res.json({ok:true,status:jobStatus,court_acknowledgment_status:status,
      summary:projectElectronicFiling(job).summary});
  }catch(error){return res.status(503).json({ok:false,error:"Court acknowledgment could not be recorded."});}
});

app.use(express.json());
 
// Anonymous Wood County public marketing counters only; no account or case association.
// Infrastructure request logging is separate; never log submitted payloads or identifiers here.
app.post("/api/marketing/wood-county/event",(req,res)=>{
  const channels=new Set(["google","social","library","court","probation","reentry","workforce","bgsu","legal-aid","staffing","local-media","community","poster","direct"]);
  const events=new Set(["landing_view","eligibility_click"]);
  const body=req.body;
  if(!body || typeof body!=="object" || Array.isArray(body) || Object.keys(body).length!==2 ||
     !channels.has(body.channel) || !events.has(body.event))return res.status(400).end();
  console.info(JSON.stringify({type:"wood_county_public_campaign",channel:body.channel,event:body.event}));
  return res.status(204).end();
});


function publicSupabaseConfig() {
  // All three supported names must agree with supabaseRestConfig, otherwise
  // RecordWatch can have a connected backend but broken public sign-in.
  return {
    url: process.env.RECORDPATH_SUPABASE_URL || process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL || "",
    anonKey: process.env.RECORDPATH_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || process.env.PUBLIC_SUPABASE_ANON_KEY || ""
  };
}

// Public pricing information only; this endpoint accepts no names, signatures or case numbers.
function digitalCheckoutConfigured(){
  return process.env.RECORDPATH_DIGITAL_PACKET_CHECKOUT_ENABLED==="true" &&
    (process.env.STRIPE_SECRET_KEY||"").startsWith("sk_live_") &&
    (process.env.STRIPE_WEBHOOK_SECRET||"").startsWith("whsec_") && packetDatabaseReady();
}

app.get("/api/packet/quote", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const quote = quotePacketPricing({
    state: req.query.state,
    county: req.query.county,
    courtType: req.query.courtType,
    formType: req.query.formType
  });
  return res.json({ ok: true, quote, digitalCheckoutConfigured:digitalCheckoutConfigured() });
});


// Case-owner only. Connects the real, server-verified packet/Stripe/Lob
// workflow to RecordWatch without disclosing applicant or charge details.
// GET only; NEVER issues a Stripe charge, check or mailing.
app.get("/api/packet/filing-status",async(req,res)=>{
  const user=await requireApiUser(req,res);
  if(!user)return;
  const caseId=safe(req.query?.case_id);
  if(!validCaseId(caseId))
    return res.status(400).json({ok:false,error:"Select a saved case to view filing progress."});
  if(!packetDatabaseReady())
    return res.status(503).json({ok:false,error:"Private filing status is temporarily unavailable."});
  try{
    await getSavedCaseReviewFacts(user.id,caseId);
    const identity="case_id=eq."+encodeURIComponent(caseId)+
      "&user_id=eq."+encodeURIComponent(user.id);
    const electronicJobsPromise=electronicSubmissionEnabled(process.env)?supabaseRest("court_email_filing_jobs",{
      query:"?account_type=eq.personal&case_id=eq."+encodeURIComponent(caseId)+
        "&user_id=eq."+encodeURIComponent(user.id)+"&select=id,status,filing_method,court_fee_cents,service_fee_cents,"+
        "email_provider_message_id,email_submitted_at,email_delivered_at,court_acknowledgment_status,court_acknowledged_at,"+
        "court_acknowledgment_reference,failure_reason,created_at,updated_at&limit=1"
    }):Promise.resolve([]);
    const [drafts,reviews,jobs,electronicJobs]=await Promise.all([
      supabaseRest("packet_drafts",{
        query:"?"+identity+"&select=signed_pdf_sha256,signed_pdf_private_path,pdf_pages,private_review_authorized_at&limit=1"
      }),
      supabaseRest("packet_releases",{
        query:"?"+identity+"&select=status,signed_pdf_sha256,signed_pdf_private_path&limit=1"
      }),
      supabaseRest("packet_fulfillment_jobs",{
        query:"?"+identity+
        "&select=id,user_id,case_id,status,stripe_session_id,created_at,updated_at,court_fee_cents,payment_method,lob_check_id,lob_letter_id,mailed_at"+
        "&order=created_at.desc&limit=1"
      }),
      electronicJobsPromise
    ]);
    const latest=(rows)=>Array.isArray(rows)?rows[0]||null:null;
    let job=latest(jobs);
    // A signed Stripe webhook may have fulfilled the email while the browser
    // missed the success-page ledger call. Reconcile that exact session when
    // the account opens its own filing status; never trust a client payment flag.
    if(job?.stripe_session_id && job.status!=="cancelled" && stripe){
      try{
        const [receipt]=await supabaseRest("packet_payment_webhook_receipts",{
          query:"?stripe_session_id=eq."+encodeURIComponent(job.stripe_session_id)+
            "&event_type=in.(checkout.session.completed,checkout.session.async_payment_succeeded)&limit=1"
        });
        if(receipt){
          const paidSession=await stripe.checkout.sessions.retrieve(job.stripe_session_id);
          if(paidSession?.livemode===true && paidSession.metadata?.userId===user.id &&
             paidSession.metadata?.saved_case_id===caseId &&
             paidSession.metadata?.productType==="record-sealing-packet" &&
             verifiedPacketSession(paidSession,user.id,caseId)){
            await syncVerifiedPacketPurchaseRecords(paidSession,user.id,caseId);
            job={...job,status:"paid_hold"};
          }
        }
      }catch(error){
        console.warn("Verified packet dashboard reconciliation unavailable",error?.name||"unknown");
      }
    }
    const electronicJob=latest(electronicJobs);
    const timeline=projectPacketFulfillment({
      draft:latest(drafts),review:latest(reviews),job
    });
    if(job&&(job.user_id!==user.id||job.case_id!==caseId))throw Error("Order scope mismatch");
    if(electronicJob&&(electronicJob.user_id!==user.id||electronicJob.case_id!==caseId))throw Error("Electronic filing scope mismatch");
    const mailingTracking=req.query?.live==="1"?await checkConsumerTracking(timeline,job,{stripe}):consumerTrackingSnapshot(timeline);
    if(req.query?.live==="1")await getSavedCaseReviewFacts(user.id,caseId);
    res.setHeader("Cache-Control","no-store, private");
    res.setHeader("X-Content-Type-Options","nosniff");
    return res.json({ok:true,case_id:caseId,source:"verified_private_records",
      ...timeline,mailing_tracking:mailingTracking,packet_library:{
        generated:timeline.signed_pdf_uploaded,
        generated_at:latest(drafts)?.private_review_authorized_at||null,
        page_count:latest(drafts)?.pdf_pages||null,
        paid_download_job:timeline.packet_payment_verified&&/^cs_live_[A-Za-z0-9]+$/.test(latest(jobs)?.stripe_session_id||"")?latest(jobs).id:null
      },electronic_filing:projectElectronicFiling(electronicJob),
      note:"Email delivery, court receipt, filing acceptance, and sealing decisions are distinct statuses."});
  }catch(error){
    console.warn("Private packet filing status unavailable",error?.name||"unknown");
    return res.status(503).json({ok:false,
      error:"Filing status cannot be verified. No charge or mailing was created by this request."});
  }
});

app.post("/api/packet/filing-authorization",express.json({limit:"4kb"}),async(req,res)=>{
  const user=await requireApiUser(req,res);if(!user)return;
  if(!electronicSubmissionEnabled(process.env))return res.status(503).json({ok:false,error:"Electronic filing is not enabled yet."});
  const caseId=safe(req.body?.case_id);
  if(!validCaseId(caseId)||req.body?.authorized!==true||req.body?.retain_signed_original!==true||
     req.body?.authorization_version!=="wood-no-fee-email-v1")
    return res.status(400).json({ok:false,error:"Explicit case-specific filing authorization and signed-original retention confirmation are required."});
  try{
    const facts=await getSavedCaseReviewFacts(user.id,caseId);
    const profile=findCourtProfile({state:facts.savedCase.case_state,county:facts.savedCase.county,courtType:facts.savedCase.court_type});
    const disposition=classifyVerifiedDisposition(facts.charges);
    if(profile?.id!=="oh-wood-common-pleas"||!facts.savedCase.case_number||
       !["dismissed","not_guilty"].includes(disposition.kind)||
       expectedFormType(facts.savedCase,facts.charges)!=="sealing-dismissal")
      return res.status(409).json({ok:false,error:"Only a saved Wood County no-fee dismissal or not-guilty application can be authorized for email filing."});
    const draft=await savedDraftPreviewForCase(user.id,caseId);
    const now=new Date().toISOString();
    const rows=await supabaseRest("applicant_filing_authorizations",{
      method:"POST",query:"?on_conflict=account_type,case_id",
      prefer:"resolution=merge-duplicates,return=representation",
      body:{account_type:"personal",user_id:user.id,case_id:caseId,authorized_by:user.id,
        authorization_scope:"submit_to_court",statement_version:"wood-no-fee-email-v1",
        retained_signed_original:true,client_authorization_retained:false,authorized_at:now,
        revoked_at:null}
    });
    if(!Array.isArray(rows)||!rows[0]||rows[0].user_id!==user.id||rows[0].case_id!==caseId||rows[0].revoked_at)
      throw new Error("Applicant authorization could not be persisted");
    res.setHeader("Cache-Control","no-store, private");
    return res.json({ok:true,authorized:true,case_id:caseId,authorized_at:now});
  }catch(error){
    console.warn("Court filing authorization failed",error?.name||"unknown");
    return res.status(503).json({ok:false,error:"Filing authorization could not be saved. No court submission was made."});
  }
});

app.get("/api/packet/checkout-readiness",async(req,res)=>{
  const user=await requireApiUser(req,res);
  if(!user)return;
  const caseId=safe(req.query.case_id);
  if(!validCaseId(caseId))return res.status(400).json({ok:false,error:"Saved case ID required."});
  const deliveryMode=req.query.delivery==="electronic"?"electronic":req.query.delivery==="digital"?"digital":"mail";
  const result=await packetReleaseStatus(user.id,caseId,deliveryMode);
  let confirmed=false;
  if(result.ready){
    try{confirmed=await previewHasConfirmation(user.id,caseId);}
    catch{confirmed=false;}
  }
  const ready=result.ready && confirmed;
  const missing=[...(result.missing||[])];
  if(result.ready&&!confirmed)missing.push("Review and confirm the exact watermarked approved packet before paying.");
  res.setHeader("Cache-Control","no-store, private");
  return res.status(ready?200:409).json({
    ok:ready,ready,
    missing,quote:result.quote,
    previewConfirmed:confirmed,
    reviewBasis:result.reviewBasis||null,
    reviewState:ready?"ready":result.ready?"preview_required":result.reviewState||"blocked",
    profileId:result.profileId||null
  });
});
// No unwatermarked PDF and no public or signed object URL is ever sent here.
// The only prepayment visual is a visibly watermarked, flattened PNG.
app.get("/api/packet/preview-manifest",async(req,res)=>{
  const user=await requireApiUser(req,res);if(!user)return;
  const caseId=safe(req.query.case_id);
  if(!validCaseId(caseId))
    return res.status(400).json({ok:false,error:"Select a saved case first."});
  try{
    const source=await customerPreviewForCase(user.id,caseId);
    const confirmed=source.stage==="approved" ?
      await previewHasConfirmation(user.id,caseId,source) : false;
    res.setHeader("Cache-Control","private, no-store, max-age=0");
    res.setHeader("X-Content-Type-Options","nosniff");
    return res.json({ok:true,pageCount:source.pageCount,
      pdfSha256:source.signedPdfSha,confirmed,
      reviewStatus:source.stage,reviewBasis:source.reviewBasis,
      note:source.stage==="approved" ?
        "Approved application: confirm this exact watermarked document before checkout." :
        "Signed DRAFT awaiting independent review. Preview is view-only; checkout and confirmation remain locked."});
  }catch(error){return previewResponseError(res,error);}
});
app.get("/api/packet/preview-page",async(req,res)=>{
  const user=await requireApiUser(req,res);if(!user)return;
  const caseId=safe(req.query.case_id);
  const page=Number(req.query.page);
  if(!validCaseId(caseId)||!Number.isInteger(page)||page<1||page>MAX_PREVIEW_PAGES)
    return res.status(400).json({ok:false,error:"Invalid preview request."});
  try{
    const source=await customerPreviewForCase(user.id,caseId);
    if(page>source.pageCount)
      return res.status(400).json({ok:false,error:"Preview page is out of range."});
    const original=await fetchExactApprovedPreviewPdf(source);
    const png=await renderWatermarkedPreviewPage(original,page,source.pageCount);
    res.setHeader("Cache-Control","private, no-store, max-age=0");
    res.setHeader("Pragma","no-cache");
    res.setHeader("Content-Type","image/png");
    res.setHeader("Content-Disposition","inline");
    res.setHeader("X-Content-Type-Options","nosniff");
    res.setHeader("Content-Security-Policy","default-src 'none'; sandbox");
    return res.status(200).send(png);
  }catch(error){return previewResponseError(res,error);}
});
app.post("/api/packet/confirm-preview",async(req,res)=>{
  const user=await requireApiUser(req,res);if(!user)return;
  const caseId=safe(req.body?.case_id);
  if(!validCaseId(caseId)||req.body?.confirmed!==true ||
     !/^[a-f0-9]{64}$/.test(safe(req.body?.pdf_sha256)))
    return res.status(400).json({ok:false,error:"Review both watermarked pages and explicitly confirm the document."});
  try{
    const source=await approvedPreviewForCase(user.id,caseId);
    if(source.signedPdfSha!==req.body.pdf_sha256)
      return res.status(409).json({ok:false,error:"The reviewed packet changed. Please reopen the preview."});
    await supabaseRest("packet_preview_confirmations",{
      method:"POST",query:"?on_conflict=user_id,case_id",
      prefer:"resolution=merge-duplicates,return=representation",
      body:{user_id:user.id,case_id:caseId,
        signed_pdf_sha256:source.signedPdfSha,
        case_snapshot_sha256:source.caseSnapshotSha,
        confirmed_at:new Date().toISOString()}
    });
    res.setHeader("Cache-Control","private, no-store");
    return res.json({ok:true,confirmed:true,note:"Exact approved packet reviewed. Checkout still requires separate payment authorization."});
  }catch(error){return previewResponseError(res,error);}
});

// This endpoint never returns applicant data and never creates a release.
// Operations key is server-only; it must not be placed in the browser.
app.get("/api/operator/packet/fingerprint",async(req,res)=>{
  if(!requireOperationsKey(req,res))return;
  const userId=safe(req.query.user_id),caseId=safe(req.query.case_id);
  try{
    const facts=await getSavedCaseReviewFacts(userId,caseId);
    res.setHeader("Cache-Control","no-store, private");
    return res.json({ok:true,userId,caseId,
      caseFingerprint:caseReviewFingerprint(facts.savedCase,facts.charges),
      chargeCount:facts.charges.length});
  }catch(error){return res.status(409).json({ok:false,error:"Saved case cannot be reviewed."});}
});
// Private operator queue: locate submitted, unchanged PDFs that require review.
// A queue entry is not a legal eligibility decision or payment authorization.
app.get("/api/operator/packet/review-queue",async(req,res)=>{
  if(!requireOperationsKey(req,res))return;
  res.setHeader("Cache-Control","no-store, private");
  try{
    const drafts=await supabaseRest("packet_drafts",{query:"?select=case_id,user_id,private_review_authorized_at&order=private_review_authorized_at.desc&limit=100"});
    const pending=[];
    for(const d of Array.isArray(drafts)?drafts:[]){
      try{
        const source=await savedDraftPreviewForCase(d.user_id,d.case_id);
        const rows=await supabaseRest("packet_releases",{query:"?case_id=eq."+encodeURIComponent(d.case_id)+"&user_id=eq."+encodeURIComponent(d.user_id)+"&select=status,signed_pdf_sha256,case_snapshot_sha256&limit=1"});
        const release=Array.isArray(rows)?rows[0]:null;
        if(release?.status==="approved"&&release.signed_pdf_sha256===source.signedPdfSha&&release.case_snapshot_sha256===source.caseSnapshotSha)continue;
        pending.push({caseId:d.case_id,userId:d.user_id,submittedAt:d.private_review_authorized_at,pageCount:source.pageCount,signedPdfSha:source.signedPdfSha,caseSnapshotSha:source.caseSnapshotSha});
      }catch{/* Stale or invalid drafts cannot be released. */}
    }
    return res.json({ok:true,pending});
  }catch{return res.status(503).json({ok:false,error:"Private review queue unavailable."});}
});
app.get("/api/operator/packet/review-pdf",async(req,res)=>{
  if(!requireOperationsKey(req,res))return;
  res.setHeader("Cache-Control","no-store, private");
  res.setHeader("X-Content-Type-Options","nosniff");
  try{
    const userId=safe(req.query.user_id),caseId=safe(req.query.case_id);
    const source=await savedDraftPreviewForCase(userId,caseId);
    const bytes=await fetchExactApprovedPreviewPdf(source);
    const fresh=await savedDraftPreviewForCase(userId,caseId);
    if(fresh.signedPdfSha!==source.signedPdfSha||fresh.caseSnapshotSha!==source.caseSnapshotSha)throw previewFailure("The submitted application changed during review.");
    res.setHeader("Content-Disposition",'attachment; filename="private-review-packet.pdf"');
    return res.type("application/pdf").send(bytes);
  }catch(error){return previewResponseError(res,error);}
});
app.post("/api/operator/packet/release",async(req,res)=>{
  if(!requireOperationsKey(req,res))return;
  const userId=safe(req.body?.user_id),caseId=safe(req.body?.case_id);
  if(!validCaseId(userId)||!validCaseId(caseId))
    return res.status(400).json({ok:false,error:"Valid saved case and owner identifiers required."});
  try {
    const facts=await getSavedCaseReviewFacts(userId,caseId);
    const source=req.body?.review || {};
    const allowed=[
      "status","form_type","case_snapshot_sha256","signed_pdf_sha256",
      "signed_pdf_private_path","reviewer_id","reviewed_at",
      "identity_verified","official_docket_verified","all_charges_verified",
      "final_discharge_verified","statutory_exclusions_reviewed",
      "filing_instructions_verified","exact_court_form_verified",
      "applicant_signature_verified","filing_authorization_verified",
      "no_pending_proceedings_verified","no_fee_eligibility_verified",
      "accepted_fee_waiver","fee_waiver_evidence","approved_court_fee_cents",
      "fee_payment_method","verified_check_payee","verified_filing_address",
      "reviewer_evidence_links"
    ];
    const review={user_id:userId,case_id:caseId};
    for(const key of allowed)if(Object.prototype.hasOwnProperty.call(source,key))review[key]=source[key];
    if(review.status!=="approved"||
      !Array.isArray(review.reviewer_evidence_links)||!review.reviewer_evidence_links.length)
      return res.status(400).json({ok:false,error:"Approved review with evidence references required."});
    const drafts=await supabaseRest("packet_drafts",{
      query:"?case_id=eq."+encodeURIComponent(caseId)+"&user_id=eq."+encodeURIComponent(userId)+"&limit=1"
    });
    const draft=Array.isArray(drafts)?drafts[0]:null;
    const snapshot=caseReviewFingerprint(facts.savedCase,facts.charges);
    if(!draft || draft.case_snapshot_sha256!==snapshot ||
       draft.signed_pdf_sha256!==review.signed_pdf_sha256 ||
       draft.signed_pdf_private_path!==review.signed_pdf_private_path)
      return res.status(409).json({ok:false,error:"Approved signature must match the actual private applicant PDF and unchanged case snapshot."});
    const result=evaluatePacketRelease({
      userId,caseId,...facts,review,deliveryMode:"digital",
      runtime:{stripeLiveEnabled:true,lobLiveEnabled:false,lobVerifiedBank:false,
        onlineCourtPaymentVerified:false}
    });
    if(result.missing.length)return res.status(409).json({ok:false,missing:result.missing});
    await supabaseRest("packet_releases",{
      method:"POST",query:"?on_conflict=case_id",body:review,
      prefer:"resolution=merge-duplicates,return=representation"
    });
    res.setHeader("Cache-Control","no-store, private");
    return res.json({ok:true,status:"review_recorded",
      readyForPayment:false,
      note:"A recorded review does not authorize court filing, court-fee collection, or Lob mailing. Digital-only checkout remains separately gated."});
  }catch(error){
    console.warn("Packet release update failed",error?.name||"unknown");
    return res.status(503).json({ok:false,error:"Unable to store private reviewer release."});
  }
});


// Stripe sandbox exercise for authorized operators only. It is intentionally
// isolated from customer cases, releases and Lob. It never sends real mail.
// Lob TEST environment only: synthetic addresses and a public blank form.
// Does not print, mail, issue live checks, or access applicant data.
app.post("/api/operator/lob-test-check",async(req,res)=>{
  if(!requireOperationsKey(req,res))return;
  const key=process.env.LOB_TEST_API_KEY||"";
  const bank=process.env.LOB_TEST_BANK_ACCOUNT_ID||"";
  if(!key.startsWith("test_")||!/^bank_[A-Za-z0-9]+$/.test(bank))
    return res.status(503).json({ok:false,error:"Lob test API key and test bank are required."});
  // The clerk's original 4-page download includes 2 pages of eligibility
  // guidance. Only a reviewed 2-page form-only fixture may be attached here.
  // No fallback to the 4-page clerk URL, even in Lob sandbox.
  // Public synthetic two-page fixture only. This fallback creates TEST-mode
  // proofs, never live checks, and is independently validated below.
  const testAttachment=process.env.LOB_TEST_2PAGE_FORM_URL||
    "https://recordpathai.com/assets/lob-wood-two-form-TEST-ONLY.pdf";
  let validTestAttachment=false;
  try {
    const parsed=new URL(testAttachment);
    validTestAttachment=parsed.protocol==="https:" &&
      !parsed.username && !parsed.password && !parsed.hash;
  } catch {}
  if(!validTestAttachment)
    return res.status(503).json({ok:false,error:
      "A verified public two-form-page sandbox PDF URL is required. Do not attach the four-page eligibility guide."});
  try {
    const fixture=await fetch(testAttachment,{signal:AbortSignal.timeout(15000),redirect:"error"});
    const length=Number(fixture.headers.get("content-length")||0);
    if(!fixture.ok||length>4194304)
      return res.status(502).json({ok:false,error:"The test form-only PDF fixture is not accessible."});
    const bytes=new Uint8Array(await fixture.arrayBuffer());
    if(bytes.length<500||bytes.length>4194304||
       new TextDecoder().decode(bytes.subarray(0,5))!=="%PDF-")
      return res.status(400).json({ok:false,error:"Invalid two-page sandbox fixture."});
    const {getDocument}=await import("pdfjs-dist/legacy/build/pdf.mjs");
    const pdf=await getDocument({data:bytes,useSystemFonts:true}).promise;
    const count=pdf.numPages;
    const labels=[];
    if(count===2)for(let i=1;i<=2;i++){
      const page=await pdf.getPage(i);
      const content=await page.getTextContent();
      labels.push(content.items.map(item=>String(item.str||"")).join(""));
    }
    await pdf.destroy();
    if(count!==2||!isWoodConvictionFormPair(labels))
      return res.status(400).json({ok:false,error:
        "Sandbox fixture must contain address verification and application only, in that order."});
  }catch(error){
    console.warn("Lob two-page sandbox PDF preflight unavailable",error?.name||"unknown");
    return res.status(502).json({ok:false,error:"Unable to validate the two-page Lob sandbox PDF."});
  }
  const payload={
    bank_account:bank,amount:100,
    to:{name:"Test Court Recipient",address_line1:"One Courthouse Square",
      address_city:"Bowling Green",address_state:"OH",address_zip:"43402"},
    from:{name:"RecordPathAI TEST",address_line1:"210 King St",
      address_city:"San Francisco",address_state:"CA",address_zip:"94107"},
    message:"TEST ONLY - not a real court filing deposit",
    memo:"TEST ONLY",mail_type:"usps_first_class",use_type:"operational",
    attachment:testAttachment
  };
  try{
    const response=await fetch("https://api.lob.com/v1/checks",{
      method:"POST",headers:{
        Authorization:"Basic "+Buffer.from(key+":").toString("base64"),
        "Content-Type":"application/json",
        "Idempotency-Key":"recordpathai-sandbox-"+Date.now()
      },body:JSON.stringify(payload),signal:AbortSignal.timeout(25000)
    });
    const result=await response.json().catch(()=>({}));
    if(!response.ok) {
      return res.status(502).json({ok:false,lobStatus:response.status,
        code:result?.error?.code||null,
        error:"Lob test check API denied the request. Verify checks entitlement and test funding setup with Lob support."});
    }
    res.setHeader("Cache-Control","no-store, private");
    return res.json({ok:true,environment:"test",testCheckId:result.id||null,
      renderStatus:result.status||"processing",proofPdfUrl:result.url||null,
      note:"Lob test-mode creates no mailed check, court payment or filing."});
  }catch(error){
    console.warn("Lob test check transport failed",error?.name||"unknown");
    return res.status(502).json({ok:false,error:"Lob test check transport unavailable."});
  }
});

// Operator-only sandbox attachment upload. Does not accept a customer case,
// change a payment, use live Lob credentials, or mail a real check.
// Use an official blank 2-page fixture in application/pdf; no public URL needed.
app.post("/api/operator/lob-test-check-pdf",
  express.raw({type:"application/pdf",limit:"4mb"}),async(req,res)=>{
  if(!requireOperationsKey(req,res))return;
  const key=process.env.LOB_TEST_API_KEY||"";
  const bank=process.env.LOB_TEST_BANK_ACCOUNT_ID||"";
  if(!key.startsWith("test_")||!/^bank_[A-Za-z0-9]+$/.test(bank))
    return res.status(503).json({ok:false,error:"Sandbox Lob credentials not configured."});
  const bytes=req.body;
  if(!Buffer.isBuffer(bytes)||bytes.length<500||bytes.length>4194304||
     bytes.subarray(0,5).toString("ascii")!=="%PDF-")
    return res.status(400).json({ok:false,error:"Upload a valid blank PDF below 4 MB."});
  try {
    const {getDocument}=await import("pdfjs-dist/legacy/build/pdf.mjs");
    const pdf=await getDocument({data:new Uint8Array(bytes),useSystemFonts:true}).promise;
    const texts=[];
    if(pdf.numPages===2)for(let i=1;i<=2;i++){
      const page=await pdf.getPage(i);
      const content=await page.getTextContent();
      texts.push(content.items.map(item=>String(item.str||"")).join(""));
    }
    const pages=pdf.numPages;
    await pdf.destroy();
    if(pages!==2||!isWoodConvictionFormPair(texts))
      return res.status(400).json({ok:false,
        error:"Sandbox requires only the Wood County address-verification and conviction-application pages in that order."});

    const fields=new FormData();
    const values={
      bank_account:bank,amount:"100",message:"TEST ONLY - NO REAL PAYMENT",
      memo:"TEST ONLY",mail_type:"usps_first_class",use_type:"operational",
      "to[name]":"TEST COURT RECIPIENT",
      "to[address_line1]":"One Courthouse Square",
      "to[address_city]":"Bowling Green","to[address_state]":"OH","to[address_zip]":"43402",
      "from[name]":"RecordPathAI TEST","from[address_line1]":"210 King St",
      "from[address_city]":"San Francisco","from[address_state]":"CA","from[address_zip]":"94107"
    };
    for(const [name,value] of Object.entries(values))fields.append(name,value);
    fields.append("attachment",new Blob([bytes],{type:"application/pdf"}),"wood-forms-only-TEST.pdf");
    // Repeating the same fixture must not create duplicate sandbox checks.
    const idempotency="recordpathai-wood-two-pages-"+createHash("sha256")
      .update(bytes).digest("hex").slice(0,32);
    const lob=await fetch("https://api.lob.com/v1/checks",{
      method:"POST",headers:{
        Authorization:"Basic "+Buffer.from(key+":").toString("base64"),
        "Idempotency-Key":idempotency
      },body:fields,signal:AbortSignal.timeout(30000)
    });
    const result=await lob.json().catch(()=>({}));
    if(!lob.ok)return res.status(502).json({ok:false,
      lobStatus:lob.status,code:result?.error?.code||null,
      error:"Lob sandbox rejected the two-form-page PDF."});
    if(!/^chk_[A-Za-z0-9]+$/.test(result.id||""))
      throw new Error("Lob did not confirm a sandbox check ID");
    res.setHeader("Cache-Control","no-store, private");
    return res.json({ok:true,environment:"test",testCheckId:result.id,
      renderStatus:result.status||"processing",proofPdfUrl:result.url||null,
      formPages:2,note:"Synthetic $100 test check and blank forms only; no bank debit, mail, filing or checkout."});
  } catch(error) {
    console.warn("Lob two-page sandbox upload unavailable",error?.name||"unknown");
    return res.status(502).json({ok:false,error:"Unable to validate or submit blank two-page Lob sandbox PDF."});
  }
});

// Operator-only TEST letter probe. Use blank official court forms only; no customer records.
app.post("/api/operator/lob-test-dismissal-letter-pdf",
  express.raw({type:"application/pdf",limit:"4mb"}),async(req,res)=>{
  if(!requireOperationsKey(req,res))return;
  res.setHeader("Cache-Control","no-store, private");
  const key=process.env.LOB_TEST_API_KEY||"";
  if(!key.startsWith("test_"))
    return res.status(503).json({ok:false,error:"Lob sandbox key not configured."});
  const bytes=req.body;
  if(!Buffer.isBuffer(bytes)||bytes.length<500||bytes.length>4194304||
     bytes.subarray(0,5).toString("ascii")!=="%PDF-")
    return res.status(400).json({ok:false,error:"Upload the blank official two-page dismissal PDF below 4 MB."});
  try {
    const {getDocument}=await import("pdfjs-dist/legacy/build/pdf.mjs");
    const pdf=await getDocument({data:new Uint8Array(bytes),useSystemFonts:true}).promise;
    const texts=[];
    try{
      if(pdf.numPages!==2)return res.status(400).json({ok:false,error:"Exactly two form pages are required."});
      for(let i=1;i<=2;i++){
        const page=await pdf.getPage(i);
        const content=await page.getTextContent();
        texts.push(content.items.map(item=>String(item.str||"")).join(""));
      }
      if(!isOfficialWoodDismissalFormPair(texts))
        return res.status(400).json({ok:false,error:"Only official Wood County address verification and dismissal application pages are accepted."});
    }finally{await pdf.destroy();}
    const fields=new FormData();
    const values={
      address_placement:"insert_blank_page",color:"false",double_sided:"false",
      mail_type:"usps_first_class",use_type:"operational",
      "to[name]":"TEST COURT RECIPIENT",
      "to[address_line1]":"One Courthouse Square","to[address_city]":"Bowling Green",
      "to[address_state]":"OH","to[address_zip]":"43402",
      "from[name]":"RecordPathAI TEST","from[address_line1]":"210 King St",
      "from[address_city]":"San Francisco","from[address_state]":"CA","from[address_zip]":"94107"
    };
    for(const [name,value] of Object.entries(values))fields.append(name,value);
    fields.append("file",new Blob([bytes],{type:"application/pdf"}),"wood-dismissal-blank-TEST.pdf");
    const idempotency="recordpathai-dismissal-test-"+createHash("sha256").update(bytes).digest("hex").slice(0,32);
    const lob=await fetch("https://api.lob.com/v1/letters",{
      method:"POST",headers:{Authorization:"Basic "+Buffer.from(key+":").toString("base64"),
        "Idempotency-Key":idempotency},body:fields,signal:AbortSignal.timeout(30000)
    });
    const result=await lob.json().catch(()=>({}));
    if(!lob.ok)return res.status(502).json({ok:false,lobStatus:lob.status,
      code:result?.error?.code||null,
      requestId:lob.headers.get("x-request-id")||null,
      error:"Lob TEST letter rejected; live dismissal mailing must remain disabled."});
    if(!/^ltr_[A-Za-z0-9]+$/.test(result.id||""))
      throw new Error("Lob did not return a letter ID");
    return res.json({ok:true,environment:"test",testLetterId:result.id,
      proofPdfUrl:result.url||null,formPages:2,courtFeeCents:0,
      note:"TEST only. Inspect the rendered proof before enabling live mailing. No court check or payment."});
  }catch(error){
    console.warn("Lob dismissal sandbox probe unavailable",error?.name||"unknown");
    return res.status(502).json({ok:false,error:"Unable to validate or submit blank dismissal sandbox PDF."});
  }
});

// Read a Lob TEST proof from a trusted signed Lob URL. Validate page count,
// ordered form headings and test check amount. No mail, charge or filing occurs.
async function auditLobSandboxCheckProof(result,id,requireReadableSignedForms=false){
  const unverified={proofContentsVerified:false,proofPages:0,
    checkAmountVerified:Number(result?.amount)===100,
    exactFourPageProof:false,twoFormPagesConfirmed:false,
    officialFormStructureConfirmed:false};
  if(result?.id!==id || result?.status!=="rendered" ||
     !trustedLobProofUrl(result?.url,id))
    return unverified;
  try{
    const response=await fetch(result.url,{
      redirect:"error",signal:AbortSignal.timeout(18000)
    });
    if(!response.ok || Number(response.headers.get("content-length")||0)>12000000)
      return unverified;
    const bytes=new Uint8Array(await response.arrayBuffer());
    if(bytes.length<500 || bytes.length>12000000 ||
       new TextDecoder().decode(bytes.subarray(0,5))!=="%PDF-")
      return unverified;
    const {getDocument}=await import("pdfjs-dist/legacy/build/pdf.mjs");
    const document=await getDocument({data:bytes,useSystemFonts:true}).promise;
    let pageTexts=[];
    try{
      if(document.numPages===4)for(let i=1;i<=4;i++){
        const page=await document.getPage(i);
        const content=await page.getTextContent();
        pageTexts.push(content.items.map(item=>String(item.str||"")).join(""));
      }
    }finally{await document.destroy();}
    return assessLobSandboxProof({
      checkId:id,check:result,proofPageTexts:pageTexts,requireReadableSignedForms
    });
  }catch(error){
    console.warn("Lob test proof PDF content verification unavailable",error?.name||"unknown");
    return unverified;
  }
}

// Authorized test-only proof polling. Read only; never uses live credentials,
// applicant records, customer charges, or Lob creation endpoints.
app.get("/api/operator/lob-test-check-status",async(req,res)=>{
  if(!requireOperationsKey(req,res))return;
  const key=process.env.LOB_TEST_API_KEY||"";
  if(!key.startsWith("test_"))
    return res.status(503).json({ok:false,error:"Lob sandbox key not configured."});
  const id=safe(req.query?.check_id);
  if(!/^chk_[A-Za-z0-9]+$/.test(id))
    return res.status(400).json({ok:false,error:"Valid test check ID required."});
  try {
    const response=await fetch("https://api.lob.com/v1/checks/"+id,{
      headers:{Authorization:"Basic "+Buffer.from(key+":").toString("base64")},
      signal:AbortSignal.timeout(20000)
    });
    const result=await response.json().catch(()=>({}));
    if(!response.ok)return res.status(502).json({ok:false,
      lobStatus:response.status,
      code:result?.error?.code||null,
      error:"Lob sandbox could not retrieve this check proof."});
    if(result.id!==id)throw new Error("Mismatch in retrieved check ID");
    const proofAudit=await auditLobSandboxCheckProof(result,id);
    res.setHeader("Cache-Control","no-store, private");
    return res.json({ok:true,environment:"test",testCheckId:result.id,
      renderStatus:result.status||"processing",
      proofPdfUrl:result.url||null,
      ...proofAudit,
      note:"Read-only TEST proof audit. Structural verification does not replace visual inspection. No check is mailed, cashed or filed."});
  }catch(error){
    console.warn("Lob sandbox proof retrieval failed",error?.name||"unknown");
    return res.status(502).json({ok:false,
      error:"Lob sandbox proof retrieval unavailable."});
  }
});

app.post("/api/operator/stripe-test-checkout",async(req,res)=>{
  if(!requireOperationsKey(req,res))return;
  const key=process.env.STRIPE_TEST_SECRET_KEY||"";
  if(!key.startsWith("sk_test_"))
    return res.status(503).json({ok:false,error:"RecordPathAI Stripe test key not configured."});
  try {
    const testStripe=new Stripe(key);
    const base=getBaseUrl(req);
    const session=await testStripe.checkout.sessions.create({
      mode:"payment",
      // Stripe Dashboard controls eligible payment methods; use hosted default.
      success_url:base+"/stripe-test-success.html?session_id={CHECKOUT_SESSION_ID}",
      cancel_url:base+"/stripe-test-success.html?cancelled=1",
      line_items:[
        {quantity:1,price_data:{currency:"usd",unit_amount:5000,
          product_data:{name:"TEST ONLY - RecordPathAI preparation"}}},
        {quantity:1,price_data:{currency:"usd",unit_amount:10000,
          product_data:{name:"TEST ONLY - simulated court deposit"}}}
      ],
      metadata:{productType:"packet-sandbox-simulation",sandboxOnly:"true",lobProof:"wood-conviction-v1"}
    });
    res.setHeader("Cache-Control","no-store, private");
    return res.json({ok:true,livemode:false,totalCents:15000,
      note:"Stripe sandbox only. No real customer, court filing, check or mailing.",
      checkoutUrl:session.url});
  }catch(error){
    console.warn("Stripe sandbox setup error",error?.name||"unknown");
    return res.status(502).json({ok:false,error:"Unable to create Stripe test checkout session."});
  }
});

// Possession of an operator-created test Checkout Session permits only its
// synthetic proof. Payment, amount, mode and product are rechecked at Stripe.
app.post("/api/packet/sandbox-proof",(req,res)=>reconcileSandboxProof(req.body?.session_id,res));
async function reconcileSandboxProof(sessionId,res,eventId){
  res.setHeader("Cache-Control","private, no-store");
  if(typeof sessionId!=="string" || !/^cs_test_[A-Za-z0-9]{16,180}$/.test(sessionId))
    return res.status(400).json({error:"Test checkout session required."});
  const key=process.env.STRIPE_TEST_SECRET_KEY||"";
  const lobKey=process.env.LOB_TEST_API_KEY||"";
  const bank=process.env.LOB_TEST_BANK_ACCOUNT_ID||"";
  if(!key.startsWith("sk_test_") || !lobKey.startsWith("test_") || !/^bank_[A-Za-z0-9]+$/.test(bank))
    return res.status(503).json({error:"Stripe and Lob sandbox credentials are required."});
  try{
    const sessions=new Stripe(key).checkout.sessions;
    const session=await sessions.retrieve(sessionId);
    if(!paidSandboxProofSession(session,sessionId))
      return res.status(409).json({error:"Stripe has not confirmed a completed $150 test packet payment for this proof."});
    const auth="Basic "+Buffer.from(lobKey+":").toString("base64");
    let checkId=session.metadata.lobTestCheckId;
    if(!checkId){
      // Restrict creation to the first hour, inside Lob's idempotency window.
      if(!Number.isSafeInteger(session.created) || Date.now()/1000-session.created>3600)
        return res.status(410).json({error:"Start a new test checkout to generate a proof."});
      const check=await createPaidSandboxProof({sessionId,bank,auth});
      checkId=check.id;
      await sessions.update(sessionId,{metadata:{lobTestCheckId:checkId}});
    }
    if(!/^chk_[A-Za-z0-9]+$/.test(checkId))throw Error("Invalid test check reference");
    if(eventId){
      await sessions.update(sessionId,{metadata:{lobProofWebhookEvent:eventId}});
      return res.json({received:true,testCheckId:checkId});
    }
    const response=await fetch("https://api.lob.com/v1/checks/"+checkId,{
      headers:{Authorization:auth},signal:AbortSignal.timeout(15000)
    });
    if(!response.ok)throw Error("Lob test check unavailable");
    const check=await response.json();
    if(check.id!==checkId)throw Error("Lob test check mismatch");
    const audit=await auditLobSandboxCheckProof(check,checkId);
    return res.json({testCheckId:checkId,webhookConfirmed:Boolean(session.metadata.lobProofWebhookEvent),renderStatus:check.status,
      proofUrl:audit.proofContentsVerified?check.url:null,...audit});
  }catch(error){
    console.warn("Paid sandbox proof unavailable",error?.name||"unknown");
    return res.status(502).json({error:"Unable to verify the Stripe test session or retrieve its Lob proof. Retry this checkout."});
  }
}

// Staging validates Stripe signatures before inserting an isolated paid hold.
const stagingProofUrl="https://ckrqmlnckhagskpumjbh.supabase.co/functions/v1/packet-sandbox-proof";
app.post("/api/packet/staging-lob-proof",async(req,res)=>{
  res.setHeader("Cache-Control","private, no-store");
  const sessionId=req.body?.session_id;
  if(typeof sessionId!=="string" || !/^cs_test_[A-Za-z0-9]{16,180}$/.test(sessionId))
    return res.status(400).json({error:"A Stripe test session is required."});
  try{
    const receipt=await fetch(stagingProofUrl,{method:"POST",redirect:"error",
      headers:{"Content-Type":"application/json"},body:JSON.stringify({session_id:sessionId,action:"receipt"}),
      signal:AbortSignal.timeout(12000)});
    if(!receipt.ok)return res.status(receipt.status===409?409:503).json({error:"Verified staging payment required."});
    const hold=await receipt.json();
    if(hold.paid!==true)throw Error("Invalid staging receipt");
    const key=process.env.LOB_TEST_API_KEY||"",bank=process.env.LOB_TEST_BANK_ACCOUNT_ID||"";
    if(!key.startsWith("test_")||!/^bank_[A-Za-z0-9]+$/.test(bank))throw Error("Lob test setup incomplete");
    const auth="Basic "+Buffer.from(key+":").toString("base64");
    const id=hold.testCheckId || (await createPaidSandboxProof({sessionId,bank,auth,signedFixture:true})).id;
    if(!/^chk_[A-Za-z0-9]+$/.test(id))throw Error("Invalid test check");
    const response=await fetch("https://api.lob.com/v1/checks/"+id,{headers:{Authorization:auth},
      signal:AbortSignal.timeout(15000)});
    if(!response.ok)throw Error("Lob test check unavailable");
    const check=await response.json();
    if(check.id!==id)throw Error("Lob test check mismatch");
    const audit=await auditLobSandboxCheckProof(check,id,true);
    return res.json({testCheckId:id,webhookConfirmed:true,renderStatus:check.status,
      proofUrl:audit.proofContentsVerified?check.url:null,...audit});
  }catch{return res.status(502).json({error:"Unable to render the paid staging proof."});}
});
app.post("/api/packet/staging-proof-status",async(req,res)=>{
  res.setHeader("Cache-Control","private, no-store");
  try{
    const response=await fetch(stagingProofUrl,{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({action:"render",session_id:req.body?.session_id}),signal:AbortSignal.timeout(60000)});
    return res.status(response.status).json(await response.json());
  }catch{return res.status(503).json({error:"Staging proof temporarily unavailable."});}
});

// Operators may inspect fulfillment status. No applicant or docket data returns.
app.get("/api/operator/packet/fulfillment-status",async(req,res)=>{
  if(!requireOperationsKey(req,res))return;
  const sessionId=safe(req.query.session_id);
  if(!/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId))
    return res.status(400).json({ok:false,error:"Valid Stripe session ID required."});
  try{
    const rows=await supabaseRest("packet_fulfillment_jobs",{
      query:"?stripe_session_id=eq."+encodeURIComponent(sessionId)+"&limit=1"
    });
    const job=Array.isArray(rows)?rows[0]:null;
    if(!job)return res.status(404).json({ok:false,error:"No payment fulfillment record found."});
    res.setHeader("Cache-Control","no-store, private");
    return res.json({ok:true,status:job.status,courtFeeCents:job.court_fee_cents,
      method:job.payment_method,lobCheckId:job.lob_check_id||null});
  }catch{return res.status(503).json({ok:false,error:"Private fulfillment queue unavailable."});}
});

// Read-only operator preflight for the private packet database schema.
// The RPC existence test supplies a test-prefixed session that the SQL function
// explicitly refuses before acquiring a lock or updating any fulfillment row.
// No personal records or database credentials are returned.
app.get("/api/operator/packet/database-readiness",async(req,res)=>{
  if(!requireOperationsKey(req,res))return;
  if(!packetDatabaseReady())
    return res.status(503).json({ok:false,error:"Private packet database credentials not configured."});
  const tables={packet_releases:false,packet_drafts:false,packet_fulfillment_jobs:false};
  // Packet releases and drafts are keyed by case_id, not id.
  const probeColumns={packet_releases:"case_id",packet_drafts:"case_id",packet_fulfillment_jobs:"id"};
  for(const name of Object.keys(tables)){
    try {
      await supabaseRest(name,{query:"?select="+probeColumns[name]+"&limit=0"});
      tables[name]=true;
    } catch {}
  }
  let atomicDispatchFunction=false;
  if(Object.values(tables).every(Boolean)){
    try{
      const checked=await supabaseRest("rpc/reserve_packet_lob_dispatch",{
        method:"POST",body:{
          p_stripe_session_id:"cs_test_schema_preflight_NEVER_CHARGE",
          p_case_id:"11111111-1111-4111-8111-111111111111"
        }
      });
      atomicDispatchFunction=Array.isArray(checked)&&checked.length===0;
    }catch{}
  }
  const ready=Object.values(tables).every(Boolean)&&atomicDispatchFunction;
  res.setHeader("Cache-Control","no-store, private");
  return res.status(ready?200:503).json({ok:ready,tables,atomicDispatchFunction,
    note:ready
      ?"The packet migrations exist; no payment or mail has been made."
      :"Packet schema or atomic dispatch migration is missing or inaccessible. Do not enable live checkout."});
});

// Operator-only launch gate inspection. Does not create Stripe sessions,
// bank transactions, Lob checks, mail pieces, or customer records.
// Deliberately differentiates a provider-accepted Lob TEST check ("processed")
// from its successfully rendered final PDF proof ("rendered").
app.get("/api/operator/packet/launch-readiness",async(req,res)=>{
  if(!requireOperationsKey(req,res))return;
  res.setHeader("Cache-Control","no-store, private");
  const checkId=safe(req.query?.test_check_id);
  if(checkId && !/^chk_[A-Za-z0-9]+$/.test(checkId))
    return res.status(400).json({ok:false,error:"A valid Lob test check ID is required."});
  const flags={
    packetCheckoutEnabled:process.env.RECORDPATH_LIVE_PACKET_CHECKOUT==="true",
    lobLiveChecksEnabled:process.env.LOB_LIVE_CHECKS_ENABLED==="true",
    lobAttachmentsApproved:process.env.LOB_CHECK_ATTACHMENTS_APPROVED==="true",
    liveDispatchEnabled:process.env.RECORDPATH_ENABLE_LIVE_DISPATCH==="true"
  };
  const stripeLiveKeyConfigured=Boolean(stripe) &&
    (process.env.STRIPE_SECRET_KEY||"").startsWith("sk_live_");
  const stripePacketSigningSecretConfigured=(process.env.STRIPE_WEBHOOK_SECRET||"").startsWith("whsec_");
  const tables={packet_releases:false,packet_drafts:false,packet_fulfillment_jobs:false};
  if(packetDatabaseReady()){
    for(const [name,column] of Object.entries({
      packet_releases:"case_id",packet_drafts:"case_id",packet_fulfillment_jobs:"id"
    })){
      try{await supabaseRest(name,{query:"?select="+column+"&limit=0"});tables[name]=true;}
      catch{}
    }
  }
  let atomicDispatchFunction=false;
  if(Object.values(tables).every(Boolean)){
    try{
      const rows=await supabaseRest("rpc/reserve_packet_lob_dispatch",{
        method:"POST",body:{
          p_stripe_session_id:"cs_test_launch_preflight_NEVER_CHARGE",
          p_case_id:"11111111-1111-4111-8111-111111111111"
        }
      });
      atomicDispatchFunction=Array.isArray(rows)&&rows.length===0;
    }catch{}
  }
  const dbReady=Object.values(tables).every(Boolean)&&atomicDispatchFunction;
  let databaseDispatchEnabled=false;
  if(dbReady){
    try{
      const controls=await supabaseRest("packet_dispatch_controls",{
        query:"?select=live_dispatch_enabled&id=eq.true&limit=1"
      });
      databaseDispatchEnabled=Array.isArray(controls)&&
        controls[0]?.live_dispatch_enabled===true;
    }catch{
      // An unreadable or missing database gate is never treated as enabled.
    }
  }
  const lobTestKey=process.env.LOB_TEST_API_KEY||"";
  const lobTestBank=process.env.LOB_TEST_BANK_ACCOUNT_ID||"";
  const sandboxConfigured=lobTestKey.startsWith("test_")&&
    /^bank_[A-Za-z0-9]+$/.test(lobTestBank);
  let testProofStatus="not_checked",testProofRendered=false,proofUrlAvailable=false;
  let testProofContentsVerified=false,testProofPages=0,officialFormStructureConfirmed=false;
  if(checkId){
    testProofStatus=sandboxConfigured?"unavailable":"test_credentials_unavailable";
    if(sandboxConfigured){
      try{
        const check=await fetch("https://api.lob.com/v1/checks/"+checkId,{
          headers:{Authorization:"Basic "+Buffer.from(lobTestKey+":").toString("base64")},
          signal:AbortSignal.timeout(12000)
        });
        if(check.ok){
          const checkData=await check.json();
          if(checkData.id===checkId){
            testProofStatus=String(checkData.status||"unknown");
            testProofRendered=testProofStatus==="rendered";
            proofUrlAvailable=testProofRendered && trustedLobProofUrl(checkData.url,checkId);
            if(testProofRendered && proofUrlAvailable){
              const proofAudit=await auditLobSandboxCheckProof(checkData,checkId);
              testProofContentsVerified=proofAudit.proofContentsVerified;
              testProofPages=proofAudit.proofPages;
              officialFormStructureConfirmed=proofAudit.officialFormStructureConfirmed;
            }
          }
        }
      }catch{}
    }
  }
  const bank=process.env.LOB_VERIFIED_BANK_ID||"";
  const liveKey=process.env.LOB_LIVE_API_KEY||"";
  const lobLiveCredentialsConfigured=liveKey.startsWith("live_")&&
    /^bank_[A-Za-z0-9]+$/.test(bank);
  // The bank API GET is read-only and is allowed even while live dispatch is off.
  let liveBankVerified=false;
  if(lobLiveCredentialsConfigured){
    try{
      const bankResponse=await fetch("https://api.lob.com/v1/bank_accounts/"+bank,{
        headers:{Authorization:"Basic "+Buffer.from(liveKey+":").toString("base64")},
        signal:AbortSignal.timeout(12000)
      });
      if(bankResponse.ok){
        const row=await bankResponse.json();
        liveBankVerified=row.id===bank && row.verified===true;
      }
    }catch{}
  }
  let returnAddressConfigured=false;
  try{
    const from=JSON.parse(process.env.LOB_FROM_ADDRESS_JSON||"null");
    returnAddressConfigured=Boolean(from &&
      ["name","address_line1","address_city","address_state","address_zip"]
        .every(field=>typeof from[field]==="string"&&from[field].trim()));
  }catch{}
  const court=courtFilingPlan({state:"OH",county:"Wood",
    courtType:"court-of-common-pleas",formType:"sealing-conviction"});
  // An actual signed LIVE Stripe event must leave a service-only receipt,
  // a matching private paid packet job, and an independently paid live session.
  // Offline tests and real *sandbox* events are tracked separately and must
  // never be mistaken for successful production payment acceptance.
  let signedEventDeliveryProven=false;
  let signedEventEvidenceAt=null;
  if(dbReady && stripeLiveKeyConfigured){
    try{
      const receipts=await supabaseRest("packet_payment_webhook_receipts",{
        query:"?select=stripe_session_id,received_at&order=received_at.desc&limit=3"
      });
      for(const receipt of Array.isArray(receipts)?receipts:[]){
        if(!/^cs_live_[A-Za-z0-9]+$/.test(receipt.stripe_session_id||""))continue;
        const jobs=await supabaseRest("packet_fulfillment_jobs",{
          query:"?select=stripe_session_id,user_id,case_id,status,court_fee_cents,payment_method"+
            "&stripe_session_id=eq."+encodeURIComponent(receipt.stripe_session_id)+"&limit=1"
        });
        const job=Array.isArray(jobs)?jobs[0]:null;
        if(!job || job.stripe_session_id!==receipt.stripe_session_id ||
           !String(job.status||""))continue;
        const paid=await stripe.checkout.sessions.retrieve(receipt.stripe_session_id);
        if(paid?.livemode===true && paid.payment_status==="paid" &&
           verifiedPacketSession(paid,job.user_id,job.case_id) &&
           Number(job.court_fee_cents)===Number(paid.metadata?.courtFeeCents||0) &&
           job.payment_method===paid.metadata?.fulfillmentMode){
          signedEventDeliveryProven=true;
          signedEventEvidenceAt=receipt.received_at||null;
          break;
        }
      }
    }catch{
      // Unavailable evidence means not proven, never "ready".
    }
  }
  const blockers=[];
  if(!dbReady)blockers.push("private_packet_database_unavailable");
  if(!databaseDispatchEnabled)blockers.push("database_live_dispatch_disabled");
  if(!stripeLiveKeyConfigured||!stripePacketSigningSecretConfigured)
    blockers.push("stripe_webhook_credential_missing");
  if(!sandboxConfigured)blockers.push("lob_sandbox_credentials_missing");
  if(checkId&&!testProofRendered)blockers.push("lob_test_proof_not_yet_rendered");
  if(checkId&&testProofRendered&&!testProofContentsVerified)
    blockers.push("lob_test_proof_content_not_verified");
  if(!checkId)blockers.push("lob_test_proof_not_specified");
  if(!lobLiveCredentialsConfigured||!liveBankVerified||!returnAddressConfigured)
    blockers.push("lob_live_funding_configuration_unverified");
  if(!court.clerkMailingAcceptanceConfirmed)
    blockers.push("wood_county_clerk_mailing_acceptance_unconfirmed");
  if(!court.mailReady)blockers.push("wood_county_live_mail_authorization_disabled");
  // A valid signed Stripe event->database paid_hold trial is not established
  // by testing that a forged signature returns 400.
  if(!signedEventDeliveryProven)blockers.push("signed_stripe_event_to_paid_hold_not_proven");
  if(!Object.values(flags).every(Boolean))blockers.push("live_activation_switches_disabled");
  return res.json({
    ok:true,readyForLiveFiling:false,
    flags,
    stripe:{liveKeyConfigured:stripeLiveKeyConfigured,
      packetWebhookSecretConfigured:stripePacketSigningSecretConfigured,
      signedEventDeliveryProven,signedEventEvidenceAt,evidenceScope:"production_live_paid_packet_only"},
    database:{ready:dbReady,tables,atomicDispatchFunction,
      liveDispatchEnabled:databaseDispatchEnabled},
    lob:{sandboxConfigured,testCheckId:checkId||null,
      testProofStatus,testProofRendered,proofUrlAvailable,
      testProofContentsVerified,testProofPages,officialFormStructureConfirmed,
      liveCredentialsConfigured:lobLiveCredentialsConfigured,
      liveBankVerified,returnAddressConfigured},
    woodCounty:{profileId:court.profileId,
      mailingAcceptedByClerk:court.clerkMailingAcceptanceConfirmed,
      liveMailAuthorized:court.mailReady},
    blockers,
    note:"Read-only operator assessment. No customer payment, Lob check, filing or mailing is created."
  });
});

// Explicit operator action only. Webhooks NEVER send mail. Stripe paid session,
// unchanged case, approved private PDF and verified Lob bank are required.

// Read Lob's actual check status without inventing postal tracking or court
// acceptance. This is an operator check, not an automatic mail send.
app.get("/api/operator/packet/lob-check-status",async(req,res)=>{
  if(!requireOperationsKey(req,res))return;
  const sessionId=safe(req.query.stripe_session_id);
  if(!/^cs_live_[A-Za-z0-9]+$/.test(sessionId))
    return res.status(400).json({ok:false,error:"Live paid Stripe session required."});
  if(!(process.env.LOB_LIVE_API_KEY||"").startsWith("live_"))
    return res.status(503).json({ok:false,error:"Lob live account is not configured."});
  try{
    const rows=await supabaseRest("packet_fulfillment_jobs",{
      query:"?stripe_session_id=eq."+encodeURIComponent(sessionId)+"&limit=1"
    });
    const job=Array.isArray(rows)?rows[0]:null;
    const letter=/^ltr_[A-Za-z0-9]+$/.test(job?.lob_letter_id||"");
    const check=/^chk_[A-Za-z0-9]+$/.test(job?.lob_check_id||"");
    if(!letter&&!check)
      return res.status(404).json({ok:false,error:"No Lob mailing has been submitted for this paid order."});
    const providerPath=letter?"letters/"+job.lob_letter_id:"checks/"+job.lob_check_id;
    const remote=await fetch("https://api.lob.com/v1/"+providerPath,{
      headers:{Authorization:"Basic "+Buffer.from(process.env.LOB_LIVE_API_KEY+":").toString("base64")},
      signal:AbortSignal.timeout(15000)
    });
    if(!remote.ok)return res.status(502).json({ok:false,error:"Cannot confirm current Lob check status."});
    const result=await remote.json();
    const events=Array.isArray(result.tracking_events)?result.tracking_events:[];
    const eventNames=events.map(e=>String(e?.type||e?.event_type||e?.name||"").toLowerCase());
    const delivered=eventNames.some(x=>x.includes("delivered"));
    const mailed=eventNames.some(x=>x.includes("mailed")||x.includes("in_transit"));
    const failed=result.status==="failed" || eventNames.some(x=>x.includes("failed")||x.includes("returned_to_sender"));
    let status=failed?"failed":delivered?"delivered":mailed?"mailed":"processing";
    if(delivered||failed||mailed){
      const patch={};
      if(delivered)patch.status="delivered";
      if(failed)patch.status="failed";
      if(mailed&&!job.mailed_at)patch.mailed_at=new Date().toISOString();
      if(Object.keys(patch).length)await supabaseRest("packet_fulfillment_jobs",{
        method:"PATCH",query:"?stripe_session_id=eq."+encodeURIComponent(sessionId),body:patch
      });
    }
    res.setHeader("Cache-Control","no-store, private");
    return res.json({ok:true,lobCheckId:job.lob_check_id,lobLetterId:job.lob_letter_id,renderStatus:result.status||null,
      postalStatus:status,hasPostalTrackingNumber:Boolean(result.tracking_number),
      trackingNumber:result.tracking_number||null,
      note:"Delivery is not proof of court acceptance or granted record relief."});
  }catch(error){
    console.warn("Lob tracking verification unavailable",error?.name||"unknown");
    return res.status(503).json({ok:false,error:"Unable to verify the Lob check status."});
  }
});

async function dispatchPaidPacketToLob(sessionId,res){
  if(!/^cs_live_[A-Za-z0-9]+$/.test(sessionId))
    return res.status(400).json({ok:false,error:"Verified live Stripe payment ID required."});
  try {
    const rows=await supabaseRest("packet_fulfillment_jobs",{
      query:"?stripe_session_id=eq."+encodeURIComponent(sessionId)+"&limit=1"
    });
    const job=Array.isArray(rows)?rows[0]:null;
    if(!job)return res.status(404).json({ok:false,error:"Paid order not in private fulfillment queue."});
    if(job.lob_check_id || job.lob_letter_id)
      return res.json({ok:true,status:job.status,lobCheckId:job.lob_check_id,
        lobLetterId:job.lob_letter_id,duplicate:true});
    const receipts=await supabaseRest("packet_payment_webhook_receipts",{
      query:"?stripe_session_id=eq."+encodeURIComponent(sessionId)+"&select=event_id&limit=1"
    });
    if(!Array.isArray(receipts) || !/^evt_[A-Za-z0-9_]+$/.test(receipts[0]?.event_id||""))
      return res.status(409).json({ok:false,error:"Waiting for a signed live Stripe payment receipt."});
    const letter=job.payment_method==="no_fee" && job.court_fee_cents===0;
    if(job.status!=="paid_hold" || (!letter && (job.payment_method!=="lob_check" ||
       !Number.isSafeInteger(job.court_fee_cents) || job.court_fee_cents<=0)))
      return res.status(409).json({ok:false,error:"This order is not approved for Lob mailing."});
    if(letter ? !lobLetterDispatchConfigured() : !requireLobLiveDispatch(process.env) || !await lobBankVerified())
      return res.status(503).json({ok:false,error:"The Lob mailing route is not enabled or funding is unavailable."});
    const release=await packetReleaseStatus(job.user_id,job.case_id);
    if(!release.ready)return res.status(409).json({ok:false,missing:release.missing,
      error:"The saved case or live fulfillment requirements are no longer approved."});
    if(release.quote?.courtFeeCents!==job.court_fee_cents)
      return res.status(409).json({ok:false,error:"Paid court amount does not match the approved review."});
    const reviews=await supabaseRest("packet_releases",{
      query:"?case_id=eq."+encodeURIComponent(job.case_id)+"&user_id=eq."+encodeURIComponent(job.user_id)+"&limit=1"
    });
    const drafts=await supabaseRest("packet_drafts",{
      query:"?case_id=eq."+encodeURIComponent(job.case_id)+"&user_id=eq."+encodeURIComponent(job.user_id)+"&limit=1"
    });
    const review=Array.isArray(reviews)?reviews[0]:null;
    const draft=Array.isArray(drafts)?drafts[0]:null;
    if(!review||!draft || review.signed_pdf_sha256!==draft.signed_pdf_sha256 ||
       review.signed_pdf_private_path!==draft.signed_pdf_private_path)
      return res.status(409).json({ok:false,error:"Approved signed PDF differs from the private stored version."});
    const facts=await getSavedCaseReviewFacts(job.user_id,job.case_id);
    const config=supabaseRestConfig();
    const signed=await fetch(config.url+"/storage/v1/object/sign/packet-documents/"+draft.signed_pdf_private_path,{
      method:"POST",headers:{
        apikey:config.key,Authorization:"Bearer "+config.key,
        "Content-Type":"application/json"
      },body:JSON.stringify({expiresIn:259200}),signal:AbortSignal.timeout(15000)
    });
    if(!signed.ok)throw new Error("Private signed attachment URL unavailable");
    const signedResponse=await signed.json();
    const filePath=signedResponse.signedURL||signedResponse.signedUrl||"";
    const signedUrl=filePath.startsWith("https://")?filePath:config.url+
      (filePath.startsWith("/storage/v1")?filePath:"/storage/v1"+filePath);
    if(new URL(signedUrl).origin!==new URL(config.url).origin)
      throw new Error("Invalid private PDF origin");
    const from=JSON.parse(process.env.LOB_FROM_ADDRESS_JSON||"null");
    const filing={
      profileInput:{state:facts.savedCase.case_state,county:facts.savedCase.county,
        courtType:facts.savedCase.court_type},
      review,from,attachmentUrl:signedUrl,attachmentPages:draft.pdf_pages
    };
    const checked=letter ? buildCourtLetterRequest(filing) : buildCourtCheckRequest({
      ...filing,bankAccount:process.env.LOB_VERIFIED_BANK_ID,
      caseReference:facts.savedCase.case_number,
      approvedCourtFeeCents:job.court_fee_cents
    });
    // A paid_hold row is not enough: reread the charge directly from Stripe
    // after reviewer, fee and PDF validation but before any bank-funded check.
    const liveSession=await stripe.checkout.sessions.retrieve(sessionId,{
      expand:["payment_intent.latest_charge"]
    });
    if(liveSession?.metadata?.signedPdfSha!==draft.signed_pdf_sha256 ||
       !verifyLivePacketPaymentForLob(liveSession,job).ok)
      return res.status(409).json({ok:false,error:
        "The live Stripe payment is not safely confirmed (or was refunded/disputed). No check was issued."});
    // Database claim occurs immediately before the irreversible provider call.
    // A network failure intentionally leaves ready_for_dispatch/attempted_at
    // set, blocking resends until the operator reconciles Lob.
    const claimed=await supabaseRest("rpc/reserve_packet_lob_dispatch",{
      method:"POST",body:{p_stripe_session_id:sessionId,p_case_id:job.case_id}
    });
    if(!Array.isArray(claimed)||claimed.length!==1)
      return res.status(409).json({ok:false,error:
        "Dispatch is already claimed or another order exists for this case. Check Lob before retrying."});
    const lob=await fetch(letter?"https://api.lob.com/v1/letters":"https://api.lob.com/v1/checks",{
      method:"POST",
      headers:{
        Authorization:"Basic "+Buffer.from(process.env.LOB_LIVE_API_KEY+":").toString("base64"),
        "Content-Type":"application/json",
        "Idempotency-Key":"recordpathai-"+sessionId
      },body:JSON.stringify(checked),signal:AbortSignal.timeout(30000)
    });
    if(!lob.ok) {
      console.warn("Lob check creation rejected",lob.status);
      return res.status(502).json({ok:false,error:"Lob rejected this check. No retry until account authorization and existing Lob orders are reviewed."});
    }
    const result=await lob.json();
    const idPattern=letter?/^ltr_[A-Za-z0-9]+$/:/^chk_[A-Za-z0-9]+$/;
    const idColumn=letter?"lob_letter_id":"lob_check_id";
    if(!idPattern.test(result.id||""))throw new Error("Lob did not confirm a mailing ID");
    const saved=await supabaseRest("packet_fulfillment_jobs",{
      method:"PATCH",query:"?stripe_session_id=eq."+encodeURIComponent(sessionId)+"&status=eq.ready_for_dispatch",
      body:{status:"submitted_to_lob",[idColumn]:result.id}
    });
    if(!Array.isArray(saved)||saved.length!==1||saved[0][idColumn]!==result.id)
      throw new Error("Lob order accepted but durable fulfillment confirmation failed");
    res.setHeader("Cache-Control","no-store, private");
    return res.json({ok:true,status:"submitted_to_lob",...(letter?{lobLetterId:result.id}:{lobCheckId:result.id}),
      note:"Accepted by Lob for processing; this does not prove USPS mailing or court filing."});
  } catch(error) {
    console.warn("Lob dispatch prevented",error?.name||"unknown");
    return res.status(503).json({ok:false,error:"Lob dispatch could not be verified. Do not resubmit until the Lob dashboard is checked for duplicates."});
  }
}

app.post("/api/operator/packet/dispatch-lob",(req,res)=>{
  if(!requireOperationsKey(req,res))return;
  return dispatchPaidPacketToLob(safe(req.body?.stripe_session_id),res);
});

// This authenticated endpoint is invoked by a scheduler. Stripe webhook
// delivery stays independent of provider latency and mailing failures.
app.post("/api/operator/packet/fulfill-paid",async(req,res)=>{
  if(!requireOperationsKey(req,res))return;
  if(process.env.RECORDPATH_ENABLE_AUTOMATIC_FULFILLMENT!=="true")
    return res.status(503).json({ok:false,error:"Automatic packet fulfillment is disabled."});
  try{
    const jobs=await supabaseRest("packet_fulfillment_jobs",{
      query:"?status=eq.paid_hold&attempted_at=is.null&payment_method=in.(lob_check,no_fee)"+
        "&select=stripe_session_id&order=created_at.asc&limit=3"
    });
    const counts={submitted:0,held:0};
    for(const job of jobs){
      // Capture only the disposition of each dispatch. Keep customer and
      // provider identifiers out of scheduler responses and logs.
      const result={
        code:200,
        status(code){this.code=code;return this;},
        setHeader(){},
        json(body){return this.code===200 && body.ok===true;}
      };
      if(await dispatchPaidPacketToLob(job.stripe_session_id,result))counts.submitted++;
      else counts.held++;
    }
    let professional={submitted:0,held:0};
    try{professional=await professionalMailing.fulfill();}catch{professional={unavailable:true};}
    return res.json({ok:true,...counts,professional});
  }catch(error){
    console.warn("Packet fulfillment scheduler failure",error?.name||"unknown");
    return res.status(503).json({ok:false,error:"Packet fulfillment scheduler could not complete."});
  }
});

app.get("/api/config/supabase", (req, res) => {
  const config = publicSupabaseConfig();
  res.setHeader("Cache-Control", "no-store");
  res.json({
    url: config.url,
    anonKey: config.anonKey,
    configured: Boolean(config.url && config.anonKey)
  });
});

// Check project hostname reachability, not just the presence of a URL and key.
// A paused/deleted/misconfigured Supabase project can return NXDOMAIN while
// both public environment variables are still populated.
let authDnsCache = { hostname: "", expires: 0, resolves: false };
async function authHostnameResolves(rawUrl) {
  let hostname;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:") return false;
    hostname = url.hostname;
  } catch {
    return false;
  }
  const now = Date.now();
  if (authDnsCache.hostname === hostname && authDnsCache.expires > now) return authDnsCache.resolves;
  let timer;
  const resolves = await Promise.race([
    dns.lookup(hostname).then(() => true, () => false),
    new Promise(resolve => { timer = setTimeout(() => resolve(false), 3000); })
  ]);
  clearTimeout(timer);
  authDnsCache = { hostname, expires: now + 30000, resolves };
  return resolves;
}

// Do not return keys, DNS addresses, or applicant data in readiness checks.
app.get("/api/auth/health", async (req, res) => {
  const config = publicSupabaseConfig();
  const configured = /^https:\/\//.test(config.url) && Boolean(config.anonKey);
  const reachable = configured && await authHostnameResolves(config.url);
  const ready = Boolean(configured && reachable);
  res.setHeader("Cache-Control", "no-store");
  return res.status(ready ? 200 : 503).json({
    ready,
    reason: ready ? "configured" : configured ? "project_hostname_unreachable" : "config_missing",
    emailPassword: ready ? "configured_in_app" : "unavailable",
    googleOAuth: ready ? "provider_must_be_verified_in_supabase" : "unavailable",
    message: ready
      ? "RecordPathAI authentication hostname resolves. Provider authentication must be tested separately."
      : configured
        ? "The RecordPathAI authentication project is unreachable. The Supabase project may be paused or its hostname may no longer exist. Please contact RecordPathAI support; your saved browser intake has not been deleted."
        : "RecordPathAI sign-in is temporarily unavailable because the public authentication configuration is missing."
  });
});


const recordwatchMemory = {
  subscriptions: [],
  events: [],
  notifications: [],
  preferences: [],
  courtStatuses: new Map(),
  jobRuns: []
};

const ledgerMemory = {
  entries: []
};

const RECORDWATCH_FROM_EMAIL = "matt@recordpathai.com";
const RECORDWATCH_PLANS = ["free", "premium"];
const RECORDWATCH_PROVIDER_MISSING = "skipped_provider_missing";
const RECORDWATCH_REMINDERS = [
  { days: 180, flag: "reminder_180_sent", type: "eligibility_180_day" },
  { days: 90, flag: "reminder_90_sent", type: "eligibility_90_day" },
  { days: 30, flag: "reminder_30_sent", type: "eligibility_30_day" },
  { days: 7, flag: "reminder_7_sent", type: "eligibility_7_day" },
  { days: 0, flag: "reminder_day_sent", type: "eligibility_reached" }
];
const PACKET_REMINDER_TYPES = {
  eligibility_record_details: { 3: "packet_incomplete_3_day", 7: "packet_incomplete_7_day", 14: "packet_incomplete_14_day" },
  record_details_unpaid: { 3: "packet_incomplete_3_day", 7: "packet_incomplete_7_day", 14: "packet_incomplete_14_day" },
  paid_not_generated: { 1: "packet_incomplete_3_day", 3: "packet_incomplete_3_day", 7: "packet_incomplete_7_day" }
};
const COURT_STATUS_VALUES = [
  "RECEIVED",
  "UNDER_REVIEW",
  "CORRECTION_REQUESTED",
  "ACCEPTED",
  "FILED",
  "HEARING_SCHEDULED",
  "GRANTED",
  "DENIED",
  "CLOSED"
];
const COURT_STATUS_NOTIFICATION_TYPES = {
  RECEIVED: "court_status_received",
  UNDER_REVIEW: "court_status_under_review",
  CORRECTION_REQUESTED: "court_status_correction_requested",
  ACCEPTED: "court_status_accepted",
  FILED: "court_status_filed",
  HEARING_SCHEDULED: "court_status_hearing_scheduled",
  GRANTED: "court_status_granted",
  DENIED: "court_status_denied",
  CLOSED: "court_status_closed"
};
const RECORDWATCH_NOTIFICATION_TYPES = [
  "eligibility_180_day",
  "eligibility_90_day",
  "eligibility_30_day",
  "eligibility_7_day",
  "eligibility_reached",
  "packet_incomplete_3_day",
  "packet_incomplete_7_day",
  "packet_incomplete_14_day",
  ...Object.values(COURT_STATUS_NOTIFICATION_TYPES)
];

function recordwatchId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

function recordwatchDateOnly(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toISOString().slice(0, 10);
}

function daysBetweenDates(from, to) {
  const start = new Date(`${recordwatchDateOnly(from || new Date())}T00:00:00.000Z`);
  const end = new Date(`${recordwatchDateOnly(to)}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
  return Math.round((end - start) / 86400000);
}

function normalizeRecordwatchStatus(status) {
  return String(status || "").trim().toUpperCase().replace(/[\s-]+/g, "_");
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ""));
}

function normalizeRecordwatchPlan(payload = {}) {
  const plan = String(payload.plan_type || payload.planType || "free").trim().toLowerCase();
  return RECORDWATCH_PLANS.includes(plan) ? plan : "free";
}

function normalizePreferences(payload = {}) {
  return {
    eligibility_email: payload.eligibility_email !== false && payload.eligibilityEmail !== false,
    eligibility_sms: Boolean(payload.eligibility_sms || payload.eligibilitySms),
    court_status_updates: payload.court_status_updates !== false && payload.courtStatusUpdates !== false,
    packet_reminders: payload.packet_reminders !== false && payload.packetReminders !== false,
    marketing_emails: Boolean(payload.marketing_emails || payload.marketingEmails)
  };
}

function getMemoryPreferences(userId) {
  return recordwatchMemory.preferences.find((item) => item.user_id === userId) || {
    id: recordwatchId("rwp"),
    user_id: userId,
    eligibility_email: true,
    eligibility_sms: false,
    court_status_updates: true,
    packet_reminders: true,
    marketing_emails: false,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  };
}

function upsertMemoryPreferences(payload = {}) {
  const userId = safe(payload.user_id || payload.userId, "demo-user");
  const existing = recordwatchMemory.preferences.find((item) => item.user_id === userId);
  const row = Object.assign(existing || { id: recordwatchId("rwp"), user_id: userId, created_at: new Date().toISOString() }, normalizePreferences(payload), { updated_at: new Date().toISOString() });
  if (!existing) recordwatchMemory.preferences.push(row);
  return row;
}

function shouldSendChannel({ channel, type, subscription, preferences, adminOverride = false }) {
  // Neither email nor SMS may ever be delivered for a free case, including
  // reminders, court updates, or requests carrying an admin_override flag.
  // premium_active is resolved from Stripe-backed server entitlements.
  if ((channel === "email" || channel === "sms") && subscription.premium_active !== true) return false;
  if (channel === "in_app") return true;
  if (channel === "email") {
    if (type.startsWith("eligibility_")) return preferences.eligibility_email !== false;
    if (type.startsWith("packet_incomplete")) return preferences.packet_reminders !== false;
    if (type.startsWith("court_status_")) return adminOverride || (subscription.premium_active && preferences.court_status_updates !== false);
    return true;
  }
  if (channel === "sms") {
    if (!subscription.premium_active || preferences.eligibility_sms !== true) return false;
    if (type.startsWith("court_status_")) return adminOverride || preferences.court_status_updates !== false;
    return type.startsWith("eligibility_") || type.startsWith("packet_incomplete");
  }
  return false;
}

function recordwatchSubject(type, context = {}) {
  if (type === "eligibility_reached") return "You May Now Be Eligible";
  if (type.startsWith("packet_incomplete")) return "Finish Your RecordPathAI Packet";
  if (type.startsWith("court_status_")) return "RecordPathAI Court Status Update";
  return "RecordPathAI Eligibility Reminder";
}

function recordwatchMessage(type, context = {}) {
  if (type === "eligibility_reached") return "Based on the information provided, your waiting period appears complete. Log in to RecordPathAI to verify eligibility and generate your packet.";
  if (type.startsWith("packet_incomplete")) return "Your eligibility review is complete. Finish your record details to generate your court packet.";
  if (type.startsWith("court_status_")) {
    const source = context.source === "verified_court" || context.source === "admin" ? "" : " This is a RecordWatch manual or system-test update, not a live court integration.";
    const hearing = context.hearing_date ? ` Hearing date: ${context.hearing_date}.` : "";
    return `Your court filing status changed to ${context.status || "updated"}.${hearing} Log in to RecordPathAI to view details.${source}`;
  }
  if (type === "eligibility_180_day") return "Good news. Based on current information, your record may become eligible for sealing in approximately 180 days.";
  if (type === "eligibility_90_day") return "Good news. Based on current information, your record may become eligible for sealing in approximately 90 days.";
  if (type === "eligibility_30_day") return "Good news. Based on current information, your record may become eligible for sealing in approximately 30 days.";
  if (type === "eligibility_7_day") return "Good news. Based on current information, your record may become eligible for sealing in approximately 7 days.";
  return "RecordWatch has an update about your eligibility timeline.";
}

function recordwatchSmsMessage(type) {
  if (type === "eligibility_reached") return "You may now be eligible to clear your record. Log in to RecordPathAI to continue.";
  if (type.startsWith("packet_incomplete")) return "Your court packet needs attention. Log in to RecordPathAI to continue.";
  if (type.startsWith("court_status_")) return "Your RecordPathAI court status changed. Log in to view details.";
  return "RecordPathAI eligibility reminder: log in to review your next step.";
}

function brandedEmailHtml({ subject, message, actionUrl }) {
  const safeSubject = String(subject || "RecordPathAI Notification").replace(/[<>]/g, "");
  const safeMessage = String(message || "").replace(/[<>]/g, "");
  const href = String(actionUrl || process.env.PUBLIC_APP_URL || "https://recordpathai.com/dashboard.html").replace(/"/g, "%22");
  return `<!doctype html><html><body style="margin:0;background:#eef4ff;font-family:Arial,sans-serif;color:#17345f;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px;"><table role="presentation" width="100%" style="max-width:640px;background:#ffffff;border-radius:24px;border:1px solid #dbe7fb;box-shadow:0 16px 44px rgba(32,63,112,.12);overflow:hidden;"><tr><td style="padding:28px 32px;background:linear-gradient(135deg,#143d8f,#6da7ff);color:#fff;"><div style="font-size:14px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;">RecordPathAI</div><h1 style="margin:10px 0 0;font-size:28px;line-height:1.2;">${safeSubject}</h1></td></tr><tr><td style="padding:32px;"><p style="font-size:17px;line-height:1.7;margin:0 0 24px;">${safeMessage}</p><a href="${href}" style="display:inline-block;background:#143d8f;color:#fff;text-decoration:none;border-radius:999px;padding:14px 22px;font-weight:700;">Open RecordPathAI</a><p style="font-size:12px;color:#6a7894;line-height:1.6;margin:28px 0 0;">RecordWatch reminders are based on the information you provide. RecordPathAI is not a law firm and does not guarantee eligibility or court approval.</p></td></tr></table></td></tr></table></body></html>`;
}

async function sendRecordwatchEmail(to,subject,message){
  if(!providerReadiness(process.env).email_ready)
    return {status:RECORDWATCH_PROVIDER_MISSING};
  if(!validAlertEmail(to))return {status:"skipped"};
  // Legacy handlers use neutral content and the same approved provider adapter.
  const text=neutralAlertContent("legacy","email");
  const receipt=await sendPremiumEmail({to,subject:text.subject,message:text.message});
  return {status:"sent",detail:receipt.id};
}
async function sendRecordwatchSms(to,message){
  if(!providerReadiness(process.env).sms_ready)
    return {status:RECORDWATCH_PROVIDER_MISSING};
  if(!validSmsPhone(to))return {status:"skipped"};
  const text=neutralAlertContent("legacy","sms");
  const receipt=await sendPremiumSms({to,message:text.message});
  return {status:"sent",detail:receipt.id};
}

function supabaseRestConfig() {
  const url = process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL || "";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || process.env.PUBLIC_SUPABASE_ANON_KEY || "";
  if (!url || !key) return null;
  return { url: url.replace(/\/+$/, ""), key };
}

async function supabaseRest(table, { method = "GET", query = "", body, prefer = "return=representation" } = {}) {
  const config = supabaseRestConfig();
  if (!config) return null;
  const response = await fetch(`${config.url}/rest/v1/${table}${query}`, {
    method,
    headers: {
      apikey: config.key,
      Authorization: `Bearer ${config.key}`,
      "Content-Type": "application/json",
      Prefer: prefer
    },
    body: body ? JSON.stringify(body) : undefined
  });
  if (!response.ok) throw new Error(`Supabase ${table} ${method} failed: ${response.status} ${await response.text()}`);
  if (response.status === 204) return [];
  return response.json();
}


function requireOperationsKey(req,res) {
  const secret=process.env.RECORDPATH_OPERATIONS_KEY || "";
  const supplied=req.get("x-recordpath-operations-key") || "";
  if(!secret || secret.length<32) {
    res.status(503).json({ok:false,error:"Operations authorization has not been configured."});
    return false;
  }
  const a=Buffer.from(supplied),b=Buffer.from(secret);
  if(a.length!==b.length || !timingSafeEqual(a,b)) {
    res.status(403).json({ok:false,error:"Operations access denied."});
    return false;
  }
  return true;
}
function packetDatabaseReady(){
  return Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY &&
    (process.env.SUPABASE_URL||process.env.PUBLIC_SUPABASE_URL));
}
async function getSavedCaseReviewFacts(userId,caseId) {
  if(!packetDatabaseReady())throw new Error("Private case review database not configured");
  if(!validCaseId(userId)||!validCaseId(caseId))throw new Error("Invalid case identifier");
  const rows=await supabaseRest("saved_cases",{
    query:"?id=eq."+encodeURIComponent(caseId)+"&user_id=eq."+encodeURIComponent(userId)+
      "&deleted_at=is.null&limit=1"
  });
  const savedCase=Array.isArray(rows)?rows[0]:null;
  if(!savedCase)throw new Error("Saved case not found for authenticated owner");
  const charges=await supabaseRest("case_charges",{
    query:"?case_id=eq."+encodeURIComponent(caseId)+"&user_id=eq."+encodeURIComponent(userId)
  });
  return {savedCase,charges:Array.isArray(charges)?charges:[]};
}
async function lobBankVerified() {
  const key=process.env.LOB_LIVE_API_KEY||"";
  const bank=process.env.LOB_VERIFIED_BANK_ID||"";
  if(process.env.LOB_LIVE_CHECKS_ENABLED!=="true" ||
     !key.startsWith("live_") || !/^bank_[a-zA-Z0-9]+$/.test(bank))return false;
  try {
    const response=await fetch("https://api.lob.com/v1/bank_accounts/"+bank,{
      headers:{Authorization:"Basic "+Buffer.from(key+":").toString("base64")},
      signal:AbortSignal.timeout(10000)
    });
    if(!response.ok)return false;
    const result=await response.json();
    return result.id===bank && result.verified===true;
  } catch {return false;}
}
function lobLetterDispatchConfigured(){
  if(process.env.RECORDPATH_ENABLE_LIVE_DISPATCH!=="true" ||
     process.env.LOB_LIVE_LETTERS_ENABLED!=="true" ||
     !(process.env.LOB_LIVE_API_KEY||"").startsWith("live_"))return false;
  try{
    const from=JSON.parse(process.env.LOB_FROM_ADDRESS_JSON||"null");
    return Boolean(from && ["name","address_line1","address_city","address_state","address_zip"]
      .every(field=>typeof from[field]==="string" && from[field].trim()));
  }catch{return false;}
}
async function packetReleaseStatus(userId,caseId,deliveryMode="mail") {
  if(!packetDatabaseReady())return {
    ready:false,missing:["Private approval storage is not configured."],
    quote:null
  };
  try {
    const facts=await getSavedCaseReviewFacts(userId,caseId);
    const rows=await supabaseRest("packet_releases",{
      query:"?case_id=eq."+encodeURIComponent(caseId)+"&user_id=eq."+encodeURIComponent(userId)+"&limit=1"
    });
    const review=Array.isArray(rows)?rows[0]:null;
    const authorizations=deliveryMode==="electronic"?await supabaseRest("applicant_filing_authorizations",{
      query:"?account_type=eq.personal&case_id=eq."+encodeURIComponent(caseId)+"&user_id=eq."+encodeURIComponent(userId)+"&revoked_at=is.null&limit=1"
    }):[];
    const filingAuthorization=Array.isArray(authorizations)?authorizations[0]:null;
    // An absent operator release is normal for the consumer's final review
    // path. The applicant's confirmation is the final document review for a
    // strictly eligible Wood dismissal/not-guilty case; other outcomes remain in the private
    // reviewer queue.
    if(!review && !customerNoFeeFinalReviewAllowed(facts)){
      const quote=quotePacketPricing({state:facts.savedCase.case_state,county:facts.savedCase.county,
        courtType:facts.savedCase.court_type,formType:expectedFormType(facts.savedCase,facts.charges)});
      if(deliveryMode==="digital"&&Number.isSafeInteger(quote.courtFeeCents)){quote.totalCents=5000;quote.courtFeeCollectedCents=0;quote.directCourtPaymentRequired=quote.courtFeeCents>0;}
      try{
        await savedDraftPreviewForCase(userId,caseId);
        return {ready:false,reviewState:"pending_review",missing:["Your signed application is saved and awaiting independent review. No action is required until review is complete."],quote,profileId:quote.profileId};
      }catch(error){
        return {ready:false,reviewState:error?.httpStatus===409?"draft_required":"unavailable",missing:[error?.httpStatus===409?error.message:"Private application status is temporarily unavailable."],quote,profileId:quote.profileId};
      }
    }
    const runtime={
      stripeLiveEnabled:(deliveryMode==="digital"||deliveryMode==="electronic"
        ? digitalCheckoutConfigured()
        : process.env.RECORDPATH_LIVE_PACKET_CHECKOUT==="true") &&
        (process.env.STRIPE_SECRET_KEY||"").startsWith("sk_live_"),
      lobLiveEnabled:process.env.LOB_LIVE_CHECKS_ENABLED==="true" &&
        process.env.LOB_CHECK_ATTACHMENTS_APPROVED==="true",
      lobVerifiedBank:review?.fee_payment_method==="lob_check" && await lobBankVerified(),
      lobLettersEnabled:review?.fee_payment_method==="no_fee" && lobLetterDispatchConfigured() &&
        (await supabaseRest("packet_dispatch_controls",{query:"?id=eq.true&select=live_dispatch_enabled"}))
          ?.[0]?.live_dispatch_enabled===true,
      onlineCourtPaymentVerified:false,
      electronicFilingEnabled:deliveryMode==="electronic" && electronicSubmissionEnabled(process.env),
      applicantFilingAuthorizationVerified:Boolean(filingAuthorization?.authorization_scope==="submit_to_court" && filingAuthorization?.authorized_by===userId),
      physicallySignedOriginalAttested:filingAuthorization?.retained_signed_original===true
    };
    if(!review && customerNoFeeFinalReviewAllowed(facts)){
      if(deliveryMode==="electronic"){
        const finalPreview=await approvedPreviewForCase(userId,caseId);
        const previewConfirmed=await previewHasConfirmation(userId,caseId,finalPreview);
        const authorized=filingAuthorization?.user_id===userId && filingAuthorization?.authorized_by===userId &&
          filingAuthorization?.authorization_scope==="submit_to_court" &&
          filingAuthorization?.statement_version==="wood-no-fee-email-v1" &&
          filingAuthorization?.retained_signed_original===true;
        const applicantFinalReview={confirmed:previewConfirmed,caseId,formType:"sealing-dismissal",
          allChargesConfirmed:facts.savedCase.metadata?.recordPathCaseReview?.all_charges_confirmed==="yes",
          noPendingProceedings:facts.savedCase.metadata?.recordPathCaseReview?.proceedings_status==="none",
          signedPdfSha:finalPreview.signedPdfSha,caseSnapshotSha:finalPreview.caseSnapshotSha};
        const method=determineFilingMethod({state:facts.savedCase.case_state,county:facts.savedCase.county,
          courtType:facts.savedCase.court_type,caseId,caseNumber:facts.savedCase.case_number,
          charges:facts.charges,review:null,applicantFinalReview,
          applicantAuthorization:authorized?{confirmed:true,caseId,authorizedAt:filingAuthorization.authorized_at,
            scope:filingAuthorization.authorization_scope}:null,requestedMethod:"electronic_email"});
        const quote=quotePacketPricing({state:facts.savedCase.case_state,county:facts.savedCase.county,
          courtType:facts.savedCase.court_type,formType:"sealing-dismissal"});
        quote.totalCents=5000;quote.courtFeeCents=0;quote.courtFeeCollectedCents=0;
        const missing=[];
        if(!previewConfirmed)missing.push("Review the watermarked signed application and confirm it as your final document review.");
        if(!authorized)missing.push("Authorize RecordPathAI to submit this case and confirm retention of the physically signed original.");
        if(!runtime.electronicFilingEnabled)missing.push("Wood County electronic submission is not enabled for live use.");
        if(!runtime.stripeLiveEnabled)missing.push("Secure Stripe checkout is not enabled for live use.");
        if(!method.supported)missing.push(method.reason||"The saved case does not meet the electronic filing requirements.");
        return {ready:missing.length===0,missing,reviewState:previewConfirmed?"blocked":"preview_required",
          quote,profileId:"oh-wood-common-pleas",
          signedPdfSha:finalPreview.signedPdfSha,caseFingerprint:finalPreview.caseSnapshotSha,
          fulfillmentMode:method.supported?"electronic_email":"blocked",reviewBasis:"applicant_final_review"};
      }
      if(deliveryMode==="mail")return {ready:false,missing:[
        "Court mailing is on hold for this dismissal. Select digital delivery for the $50 packet. The court fee is $0."
      ],quote:quotePacketPricing({state:facts.savedCase.case_state,county:facts.savedCase.county,
        courtType:facts.savedCase.court_type,formType:"sealing-dismissal"})};
      const draft=await savedDraftPreviewForCase(userId,caseId);
      const quote=quotePacketPricing({state:facts.savedCase.case_state,county:facts.savedCase.county,
        courtType:facts.savedCase.court_type,formType:"sealing-dismissal"});
      return {ready:runtime.stripeLiveEnabled,missing:runtime.stripeLiveEnabled?[]:["Digital Stripe checkout has not been enabled."],
        quote,profileId:quote.profileId,fulfillmentMode:"digital_only",signedPdfSha:draft.signedPdfSha,
        caseFingerprint:draft.caseSnapshotSha};
    }
    return evaluatePacketRelease({userId,caseId,...facts,review,runtime,deliveryMode});
  } catch (error) {
    console.warn("Private packet release preflight unavailable",error?.name||"unknown");
    return {ready:false,missing:[error?.httpStatus===409 ? error.message : "Case approval or private review record is unavailable."],quote:null};
  }
}

// PREPAYMENT PREVIEW: Never send original PDF bytes, a signed storage URL,
// or a downloadable PDF until Stripe verifies the customer's payment.
function previewFailure(message,status=409){
  const e=new Error(message);e.httpStatus=status;return e;
}
function customerNoFeeFinalReviewAllowed({savedCase,charges}){
  const answers=savedCase.metadata?.recordPathCaseReview;
  return findCourtProfile({state:savedCase.case_state,county:savedCase.county,courtType:savedCase.court_type})?.id==="oh-wood-common-pleas" &&
    answers?.all_charges_confirmed==="yes" && answers.proceedings_status==="none" &&
    charges.length>0 && charges.every(charge=>{
      const date=charge.disposition_date || charge.flags?.recordPathIntake?.disposition_date ||
        (charges.length===1 && savedCase.disposition_date);
      const outcome=savedChargeOutcome(charge).trim().toLowerCase();
      return ["dismissed","dismissal","not guilty","acquittal","acquitted"].includes(outcome) && /^\d{4}-\d{2}-\d{2}$/.test(date||"") &&
        date<=new Date().toISOString().slice(0,10) && Number.isFinite(Date.parse(date)) &&
        new Date(date).toISOString().slice(0,10)===date;
    });
}
async function approvedPreviewForCase(userId,caseId){
  if(!packetDatabaseReady())throw previewFailure("Private document preview is unavailable.",503);
  const facts=await getSavedCaseReviewFacts(userId,caseId);
  const scope="?user_id=eq."+encodeURIComponent(userId)+"&case_id=eq."+encodeURIComponent(caseId)+"&limit=1";
  const [releases,drafts]=await Promise.all([
    supabaseRest("packet_releases",{query:scope}),
    supabaseRest("packet_drafts",{query:scope})
  ]);
  const review=Array.isArray(releases)?releases[0]:null;
  const draft=Array.isArray(drafts)?drafts[0]:null;
  if(!review && customerNoFeeFinalReviewAllowed(facts)){
    const source=await savedDraftPreviewForCase(userId,caseId);
    const bytes=await fetchExactApprovedPreviewPdf(source);
    const {getDocument}=await import("pdfjs-dist/legacy/build/pdf.mjs");
    const pdf=await getDocument({data:new Uint8Array(bytes),useSystemFonts:true}).promise;
    try{
      if(pdf.numPages!==2)throw previewFailure("Submit the two-page dismissal application.");
      const text=[];
      for(const n of [1,2]){
        const page=await pdf.getPage(n);
        text.push((await page.getTextContent()).items.map(item=>item.str).join(""));
      }
      const normalizedCase=String(facts.savedCase.case_number||"").replace(/\s+/g,"").toLowerCase();
      if(!isOfficialWoodDismissalFormPair(text)||!normalizedCase||
         !text[1].replace(/\s+/g,"").toLowerCase().includes(normalizedCase))
        throw previewFailure("Submit the complete official dismissal and Address Verification forms, with the saved case number on the application.");
    }finally{await pdf.destroy();}
    return {...source,reviewBasis:"customer"};
  }
  // The preview is independent from the live Stripe enablement switch,
  // but NOT from reviewer signoff, statutory review, signing, or form approval.
  const verdict=evaluatePacketRelease({
    userId,caseId,...facts,review,deliveryMode:"digital",
    runtime:{stripeLiveEnabled:true,lobLiveEnabled:false,
      lobVerifiedBank:false,onlineCourtPaymentVerified:false}
  });
  if(!verdict.ready)throw previewFailure(
    "The signed packet must pass independent case and form review before it can be previewed for payment.");
  if(!draft || draft.user_id!==userId || draft.case_id!==caseId ||
     draft.signed_pdf_sha256!==review.signed_pdf_sha256 ||
     draft.signed_pdf_private_path!==review.signed_pdf_private_path ||
     draft.case_snapshot_sha256!==verdict.caseFingerprint ||
     !Number.isInteger(draft.pdf_pages)||draft.pdf_pages<1 ||
     draft.pdf_pages>MAX_PREVIEW_PAGES)
    throw previewFailure("The signed PDF has changed or is not ready for customer review.");
  return {userId,caseId,signedPdfSha:draft.signed_pdf_sha256,
    caseSnapshotSha:verdict.caseFingerprint,pageCount:draft.pdf_pages,
    path:draft.signed_pdf_private_path};
}
// A customer can inspect their own signed DRAFT before an independent
// reviewer has approved it. This never authorizes confirmation or checkout.
async function savedDraftPreviewForCase(userId,caseId){
  if(!packetDatabaseReady())
    throw previewFailure("Private packet preview storage is unavailable.",503);
  const facts=await getSavedCaseReviewFacts(userId,caseId);
  const scope="?user_id=eq."+encodeURIComponent(userId)+
    "&case_id=eq."+encodeURIComponent(caseId)+"&limit=1";
  const rows=await supabaseRest("packet_drafts",{query:scope});
  const draft=Array.isArray(rows)?rows[0]:null;
  if(!draft)throw previewFailure(
    "No signed packet has been submitted yet. First draw your signature, authorize private review and select Prepare My Real Signed Packet.",409);
  const currentFingerprint=caseReviewFingerprint(facts.savedCase,facts.charges);
  const sha=String(draft.signed_pdf_sha256||"");
  const path=String(draft.signed_pdf_private_path||"");
  if(draft.user_id!==userId || draft.case_id!==caseId ||
     !/^[a-f0-9]{64}$/.test(sha) ||
     !/^private\/packets\/[0-9a-f-]+\/[a-f0-9]{64}\.pdf$/.test(path) ||
     path!=="private/packets/"+caseId+"/"+sha+".pdf" ||
     draft.case_snapshot_sha256!==currentFingerprint ||
     !draft.private_review_authorized_at ||
     draft.private_review_signature_mode!=="drawn" ||
     !Number.isInteger(draft.pdf_pages) ||
     draft.pdf_pages<1||draft.pdf_pages>MAX_PREVIEW_PAGES)
    throw previewFailure(
      "Your saved case or signed application has changed. Prepare a new signed packet for private review.",409);
  return {userId,caseId,signedPdfSha:sha,caseSnapshotSha:currentFingerprint,
    path,pageCount:draft.pdf_pages,stage:"draft"};
}
async function customerPreviewForCase(userId,caseId){
  const source=await savedDraftPreviewForCase(userId,caseId);
  // A draft is never represented as approved. The exact Wood dismissal route
  // is independently validated by approvedPreviewForCase below.
  try{
    const approved=await approvedPreviewForCase(userId,caseId);
    if(approved.signedPdfSha===source.signedPdfSha &&
       approved.caseSnapshotSha===source.caseSnapshotSha &&
       approved.path===source.path){
      return {...source,stage:"approved",reviewBasis:approved.reviewBasis||"reviewer"};
    }
  }catch(error){
    // A draft is still viewable while the reviewer decision is pending.
    if(error?.httpStatus===503)throw error;
  }
  return source;
}

async function previewHasConfirmation(userId,caseId,source=null){
  const data=source||await approvedPreviewForCase(userId,caseId);
  const rows=await supabaseRest("packet_preview_confirmations",{
    query:"?user_id=eq."+encodeURIComponent(userId)+"&case_id=eq."+
      encodeURIComponent(caseId)+"&limit=1"
  });
  return confirmedPreviewMatches(Array.isArray(rows)?rows[0]:null,data);
}
async function fetchExactApprovedPreviewPdf(source){
  const conf=supabaseRestConfig();
  if(!conf)throw previewFailure("Private packet storage is unavailable.",503);
  const response=await fetch(conf.url+"/storage/v1/object/packet-documents/"+source.path,{
    headers:{apikey:conf.key,Authorization:"Bearer "+conf.key},
    signal:AbortSignal.timeout(20000),redirect:"error"
  });
  if(!response.ok || Number(response.headers.get("content-length")||0)>8388608)
    throw previewFailure("Private approved packet could not be loaded.",503);
  const bytes=Buffer.from(await response.arrayBuffer());
  if(bytes.length<500||bytes.length>8388608 ||
     bytes.subarray(0,5).toString("ascii")!=="%PDF-" ||
     createHash("sha256").update(bytes).digest("hex")!==source.signedPdfSha)
    throw previewFailure("Private approved packet integrity verification failed.",409);
  return bytes;
}
function previewResponseError(res,error){
  console.warn("Private packet preview unavailable",error?.name||"unknown");
  return res.status(error?.httpStatus||503).json({ok:false,error:
    error?.httpStatus===409 ? error.message :
    "Private packet preview is temporarily unavailable. No charge was taken."});
}

function supabaseSafeCaseId(caseId) {
  return isUuid(caseId) ? caseId : null;
}

async function persistRecordwatchRow(table, row, conflictColumns) {
  try {
    const payload = Object.assign({}, row);
    if (!isUuid(payload.id)) delete payload.id;
    if ("case_id" in payload) payload.case_id = supabaseSafeCaseId(payload.case_id);
    const query = conflictColumns ? `?on_conflict=${encodeURIComponent(conflictColumns)}` : "";
    const data = await supabaseRest(table, { method: "POST", query, body: payload, prefer: "resolution=merge-duplicates,return=representation" });
    return Array.isArray(data) ? data[0] : data;
  } catch (error) {
    console.warn(`RecordWatch Supabase persistence fallback for ${table}:`, error.message);
    return null;
  }
}

async function fetchRecordwatchRows(table, userId) {
  if (!userId) return [];
  try {
    const orderColumn = table === "recordwatch_notifications" ? "sent_at" : "created_at";
    const data = await supabaseRest(table, { query: `?user_id=eq.${encodeURIComponent(userId)}&order=${orderColumn}.desc` });
    return Array.isArray(data) ? data : [];
  } catch (error) {
    console.warn(`RecordWatch Supabase fetch fallback for ${table}:`, error.message);
    return null;
  }
}

async function createRecordwatchNotification(subscription, type, context = {}) {
  if (!RECORDWATCH_NOTIFICATION_TYPES.includes(type)) type = "eligibility_30_day";
  if (notificationAlreadyExists(subscription.user_id, subscription.case_id, type, context.notification_date || recordwatchDateOnly(new Date()))) return [];
  let preferences = Object.assign(getMemoryPreferences(subscription.user_id), context.preferences || {});
  const remotePreferences = await fetchRecordwatchRows("user_notification_preferences", subscription.user_id);
  if (remotePreferences && remotePreferences[0]) preferences = Object.assign(preferences, remotePreferences[0]);
  // Notification delivery must read the server-verified entitlement for
  // this specific case, not the free subscription's client-writable flags.
  let authorizedPremium=false, casePremiumPreferences=null;
  if(packetDatabaseReady() && isUuid(subscription.user_id) && isUuid(subscription.case_id)){
    try{
      const [lifetime, existingSubscription, casePrefs]=await Promise.all([
        getRecordwatchLifetimeCase(subscription.user_id,subscription.case_id),
        getActiveRecordwatchSubscription(subscription.user_id),
        getRecordwatchPreferences(subscription.user_id,subscription.case_id)
      ]);
      authorizedPremium=lifetimeCaseEntitled(lifetime,subscription.case_id) || Boolean(existingSubscription);
      casePremiumPreferences=casePrefs;
    }catch(error){
      console.warn("RecordWatch paid notification verification unavailable",error?.name||"unknown");
    }
  }
  const caseSmsOptIn=Boolean(authorizedPremium && casePremiumPreferences?.sms_enabled === true &&
    casePremiumPreferences?.sms_consent_at && !casePremiumPreferences?.sms_opted_out_at);
  // Paid case-level email preferences take precedence over the free
  // enrollment row, whose notify_email flag is intentionally always false.
  // Existing recurring customers without case preferences retain their prior opt-in.
  const caseEmailOptIn=Boolean(authorizedPremium && casePremiumPreferences &&
    casePremiumPreferences.email_enabled===true &&
    casePremiumPreferences.email_opted_in_at);
  if(casePremiumPreferences)preferences.eligibility_email=caseEmailOptIn;
  const confirmedEmail=caseEmailOptIn
    ? (casePremiumPreferences?.notification_email
       ? (casePremiumPreferences.notification_email_verified_at
         ?casePremiumPreferences.notification_email:"")
       : await alertRecipientEmail(subscription.user_id)) : "";
  const paidCaseSubscription={...subscription,premium_active:authorizedPremium,
    notify_email:caseEmailOptIn,
    notification_email:confirmedEmail||null,
    notify_sms:caseSmsOptIn,
    notification_phone:caseSmsOptIn ? casePremiumPreferences.phone_number : null};
  if(casePremiumPreferences)preferences.eligibility_sms=caseSmsOptIn;
  const subject = recordwatchSubject(type, context);
  const message = recordwatchMessage(type, context);
  const channels = [];
  // Customer-written court notes and synthetic statuses never generate
  // external messages claiming a court action, even with an admin_override.
  const externalAllowed=!type.startsWith("court_status_") ||
    context.source==="operator_verified";
  if (externalAllowed && authorizedPremium && paidCaseSubscription.notify_email &&
      paidCaseSubscription.notification_email) channels.push("email");
  if (externalAllowed && authorizedPremium && paidCaseSubscription.notify_sms && paidCaseSubscription.notification_phone) channels.push("sms");
  if (!channels.length) channels.push("in_app");

  const eligibleChannels = channels.filter((channel) => shouldSendChannel({ channel, type, subscription:paidCaseSubscription, preferences, adminOverride: context.admin_override === true }));
  if (!eligibleChannels.length) eligibleChannels.push("in_app");
  const sent = [];
  for (const channel of eligibleChannels) {
    const blockedAlert = channels.length > 0 && channel === "in_app" && type.startsWith("court_status_") && !paidCaseSubscription.premium_active && context.admin_override !== true;
    const row = {
      id: recordwatchId("rwn"),
      user_id: subscription.user_id,
      case_id: subscription.case_id,
      type,
      channel,
      subject,
      message: channel === "sms" ? recordwatchSmsMessage(type) : message,
      sent_at: new Date().toISOString(),
      status: blockedAlert ? "skipped" : "queued",
      source: context.source || "system_test",
      notification_date: context.notification_date || recordwatchDateOnly(new Date())
    };
    try {
      if (!blockedAlert && channel === "email") row.status = (await sendRecordwatchEmail(paidCaseSubscription.notification_email, subject, message)).status;
      if (!blockedAlert && channel === "sms") row.status = (await sendRecordwatchSms(paidCaseSubscription.notification_phone, row.message)).status;
      if (!blockedAlert && channel === "in_app") row.status = "logged";
    } catch (error) {
      row.status = "failed";
      row.error_message = error.message;
    }
    recordwatchMemory.notifications.push(row);
    await persistRecordwatchRow("recordwatch_notifications", row);
    sent.push(row);
  }
  return sent;
}

function notificationAlreadyExists(userId, caseId, type, notificationDate) {
  return recordwatchMemory.notifications.some((item) => item.user_id === userId && item.case_id === caseId && item.type === type && item.notification_date === notificationDate);
}

function upsertRecordwatchEvent(payload) {
  const userId = safe(payload.user_id || payload.userId, "demo-user");
  const caseId = safe(payload.case_id || payload.caseId, "demo-case");
  const existing = recordwatchMemory.events.find((item) => item.user_id === userId && item.case_id === caseId);
  const row = Object.assign(existing || {
    id: recordwatchId("rwe"),
    user_id: userId,
    case_id: caseId,
    reminder_180_sent: false,
    reminder_90_sent: false,
    reminder_30_sent: false,
    reminder_7_sent: false,
    reminder_day_sent: false,
    eligibility_notification_sent: false,
    created_at: new Date().toISOString()
  }, {
    eligibility_date: recordwatchDateOnly(payload.eligibility_date || payload.eligibilityDate),
    eligibility_reason: safe(payload.eligibility_reason || payload.eligibilityReason),
    waiting_period: safe(payload.waiting_period || payload.waitingPeriod),
    eligibility_confidence: safe(payload.eligibility_confidence || payload.eligibilityConfidence, "medium"),
    eligibility_confidence_reason: safe(payload.eligibility_confidence_reason || payload.eligibilityConfidenceReason),
    eligibility_completed_at: payload.eligibility_completed_at || payload.eligibilityCompletedAt || null,
    record_details_completed_at: payload.record_details_completed_at || payload.recordDetailsCompletedAt || null,
    paid_at: payload.paid_at || payload.paidAt || null,
    packet_generated_at: payload.packet_generated_at || payload.packetGeneratedAt || null,
    updated_at: new Date().toISOString()
  });
  if (!existing) recordwatchMemory.events.push(row);
  persistRecordwatchRow("recordwatch_eligibility_events", row, "user_id,case_id");
  return row;
}

function upsertRecordwatchSubscription(payload) {
  const userId = safe(payload.user_id || payload.userId, "demo-user");
  const caseId = safe(payload.case_id || payload.caseId, "demo-case");
  const existing = recordwatchMemory.subscriptions.find((item) => item.user_id === userId && item.case_id === caseId);
  // Public enrollment only saves the FREE case and on-screen countdown.
  // NO email or SMS reminders are included; only Stripe verifies paid access.
  const planType = "free";
  const expiresAt = null;
  const premiumActive = false;
  const row = Object.assign(existing || { id: recordwatchId("rws"), user_id: userId, case_id: caseId, created_at: new Date().toISOString() }, {
    notification_email: safe(payload.notification_email || payload.notificationEmail || payload.email),
    notification_phone: safe(payload.notification_phone || payload.notificationPhone || payload.phone),
    notify_email: false,
    notify_sms: false,
    plan_type: "free",
    premium_active: false,
    premium_started_at: null,
    premium_expires_at: null,
    status: "active"
  });
  if (!existing) recordwatchMemory.subscriptions.push(row);
  persistRecordwatchRow("recordwatch_subscriptions", row, "user_id,case_id");
  return row;
}

function createJobRun(jobType = "recordwatch_daily") {
  const row = { id: recordwatchId("rwj"), job_type: jobType, started_at: new Date().toISOString(), status: "running", processed_count: 0, sent_count: 0, failed_count: 0, error_message: "" };
  recordwatchMemory.jobRuns.push(row);
  return row;
}

async function finishJobRun(jobRun, updates = {}) {
  Object.assign(jobRun, updates, { finished_at: new Date().toISOString() });
  await persistRecordwatchRow("recordwatch_job_runs", jobRun);
  return jobRun;
}

function getSubscriptionForEvent(event) {
  return recordwatchMemory.subscriptions.find((item) => item.case_id === event.case_id && item.user_id === event.user_id && item.status === "active");
}

async function runRecordwatchDailyJob({ now = new Date() } = {}) {
  const jobRun = createJobRun();
  const results = { checked_at: now.toISOString(), eligibility_reminders: 0, packet_reminders: 0, court_status_alerts: 0, notifications: [] };
  try {
    for (const event of recordwatchMemory.events) {
      jobRun.processed_count += 1;
      const subscription = getSubscriptionForEvent(event);
      if (!subscription || !event.eligibility_date) continue;
      const days = daysBetweenDates(now, event.eligibility_date);
      for (const reminder of RECORDWATCH_REMINDERS) {
        const due = reminder.days === 0 ? days !== null && days <= 0 : days === reminder.days;
        if (due && !event[reminder.flag]) {
          const sent = await createRecordwatchNotification(subscription, reminder.type, { notification_date: event.eligibility_date });
          event[reminder.flag] = true;
          if (reminder.days === 0) event.eligibility_notification_sent = true;
          event.updated_at = new Date().toISOString();
          await persistRecordwatchRow("recordwatch_eligibility_events", event, "user_id,case_id");
          results.eligibility_reminders += 1;
          results.notifications.push(...sent);
        }
      }
      const packetNotifications = await runPacketReminderChecks(event, subscription, now);
      results.packet_reminders += packetNotifications.length;
      results.notifications.push(...packetNotifications);
    }
    jobRun.sent_count = results.notifications.filter((item) => item.status === "sent" || item.status === "queued" || item.status === "logged").length;
    jobRun.failed_count = results.notifications.filter((item) => item.status === "failed" || item.status === RECORDWATCH_PROVIDER_MISSING).length;
    await finishJobRun(jobRun, { status: "completed" });
    return results;
  } catch (error) {
    await finishJobRun(jobRun, { status: "failed", error_message: error.message });
    throw error;
  }
}

async function runPacketReminderChecks(event, subscription, now) {
  const sent = [];
  const checks = [
    { key: "eligibility_record_details", anchor: event.eligibility_completed_at || event.created_at, condition: event.eligibility_completed_at && !event.record_details_completed_at },
    { key: "record_details_unpaid", anchor: event.record_details_completed_at, condition: event.record_details_completed_at && !event.paid_at },
    { key: "paid_not_generated", anchor: event.paid_at, condition: event.paid_at && !event.packet_generated_at }
  ];
  for (const check of checks) {
    if (!check.condition) continue;
    const elapsed = daysBetweenDates(check.anchor, now);
    const type = PACKET_REMINDER_TYPES[check.key][elapsed];
    if (!type) continue;
    const notifications = await createRecordwatchNotification(subscription, type, { notification_date: `${event.case_id}:${check.key}:${elapsed}` });
    sent.push(...notifications);
  }
  return sent;
}

async function recordwatchAdminSummary() {
  const notifications = recordwatchMemory.notifications;
  return {
    total_subscribers: recordwatchMemory.subscriptions.length,
    free_subscribers: recordwatchMemory.subscriptions.filter((item) => item.plan_type !== "premium").length,
    premium_subscribers: recordwatchMemory.subscriptions.filter((item) => item.premium_active).length,
    upcoming_eligibility_events: recordwatchMemory.events.filter((item) => daysBetweenDates(new Date(), item.eligibility_date) >= 0).length,
    notifications_sent: notifications.filter((item) => ["sent", "queued", "logged"].includes(item.status)).length,
    failed_or_skipped_notifications: notifications.filter((item) => item.status === "failed" || item.status === RECORDWATCH_PROVIDER_MISSING || item.status === "skipped").length,
    provider_missing_warnings: notifications.filter((item) => item.status === RECORDWATCH_PROVIDER_MISSING).length,
    latest_job_runs: recordwatchMemory.jobRuns.slice(-5).reverse(),
    sms_usage: notifications.filter((item) => item.channel === "sms").length,
    email_usage: notifications.filter((item) => item.channel === "email").length
  };
}


function ledgerId() {
  // user_ledger_entries.id is a PostgreSQL UUID. Non-UUID led_* values fail
  // with 22P02 and prevent verified payments from reconciling to the account.
  return randomUUID();
}

function normalizeLedgerStatus(status) {
  const value = String(status || "posted").trim().toLowerCase();
  return ["posted", "pending", "refunded", "reversed", "failed"].includes(value) ? value : "posted";
}

function normalizeLedgerEntryType(type) {
  const value = String(type || "adjustment").trim().toLowerCase();
  return ["packet_purchase", "recordwatch_subscription", "recordwatch_addon", "recordwatch_refund", "recordwatch_credit", "credit", "refund", "adjustment", "recordwatch_activity"].includes(value) ? value : "adjustment";
}

function getBearerToken(req) {
  const header = req.get("authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

async function getAuthenticatedUser(req) {
  const token = getBearerToken(req);
  if (!token) return null;
  const config = supabaseRestConfig();
  if (!config) return null;
  const response = await fetch(`${config.url}/auth/v1/user`, {
    headers: {
      apikey: config.key,
      Authorization: `Bearer ${token}`
    }
  });
  if (!response.ok) return null;
  const user = await response.json();
  return user && user.id ? user : null;
}

async function requireApiUser(req, res) {
  const user = await getAuthenticatedUser(req);
  if (!user) {
    res.status(401).json({ ok: false, error: "Authentication required" });
    return null;
  }
  return user;
}

function ledgerMetadataIdempotency(metadata = {}) {
  return String((metadata && metadata.idempotency_key) || "").trim();
}

function normalizeLedgerPayload(payload = {}, userId) {
  const debit = Math.max(0, Number.parseInt(payload.debit_cents ?? payload.debitCents ?? 0, 10) || 0);
  const credit = Math.max(0, Number.parseInt(payload.credit_cents ?? payload.creditCents ?? 0, 10) || 0);
  const amount = Math.max(0, Number.parseInt(payload.amount_cents ?? payload.amountCents ?? Math.max(debit, credit), 10) || 0);
  const metadata = Object.assign({}, payload.metadata || {});
  return {
    id: isUuid(payload.id) ? payload.id : ledgerId(),
    user_id: userId || safe(payload.user_id || payload.userId),
    case_id: safe(payload.case_id || payload.caseId) || null,
    entry_type: normalizeLedgerEntryType(payload.entry_type || payload.entryType),
    description: safe(payload.description, "RecordPathAI ledger entry"),
    amount_cents: amount,
    currency: safe(payload.currency, "usd").toLowerCase(),
    debit_cents: debit,
    credit_cents: credit,
    balance_after_cents: payload.balance_after_cents ?? payload.balanceAfterCents ?? null,
    stripe_session_id: safe(payload.stripe_session_id || payload.stripeSessionId) || null,
    stripe_payment_intent_id: safe(payload.stripe_payment_intent_id || payload.stripePaymentIntentId) || null,
    stripe_customer_id: safe(payload.stripe_customer_id || payload.stripeCustomerId) || null,
    related_recordwatch_subscription_id: isUuid(payload.related_recordwatch_subscription_id || payload.relatedRecordwatchSubscriptionId) ? (payload.related_recordwatch_subscription_id || payload.relatedRecordwatchSubscriptionId) : null,
    related_packet_id: safe(payload.related_packet_id || payload.relatedPacketId) || null,
    status: normalizeLedgerStatus(payload.status),
    metadata,
    created_at: payload.created_at || payload.createdAt || new Date().toISOString()
  };
}

async function findExistingLedgerEntry(userId, { stripeSessionId, idempotencyKey } = {}) {
  const stripeValue = safe(stripeSessionId);
  const idemValue = safe(idempotencyKey);
  const memoryMatch = ledgerMemory.entries.find((entry) => entry.user_id === userId && ((stripeValue && entry.stripe_session_id === stripeValue) || (idemValue && ledgerMetadataIdempotency(entry.metadata) === idemValue)));
  if (memoryMatch) return memoryMatch;
  try {
    if (stripeValue) {
      const rows = await supabaseRest("user_ledger_entries", { query: `?user_id=eq.${encodeURIComponent(userId)}&stripe_session_id=eq.${encodeURIComponent(stripeValue)}&limit=1` });
      if (Array.isArray(rows) && rows[0]) return rows[0];
    }
    if (idemValue) {
      const rows = await supabaseRest("user_ledger_entries", { query: `?user_id=eq.${encodeURIComponent(userId)}&metadata->>idempotency_key=eq.${encodeURIComponent(idemValue)}&limit=1` });
      if (Array.isArray(rows) && rows[0]) return rows[0];
    }
  } catch (error) {
    console.warn("Ledger duplicate lookup fallback:", error.message);
  }
  return null;
}

async function calculateUserLedgerBalance(userId) {
  const entries = await getUserLedger(userId, { ascending: true });
  return entries.reduce((balance, entry) => balance + (Number(entry.debit_cents) || 0) - (Number(entry.credit_cents) || 0), 0);
}

async function createLedgerEntry(payload = {}, options = {}) {
  const entry = normalizeLedgerPayload(payload, options.userId || payload.user_id || payload.userId);
  if (!entry.user_id) throw new Error("user_id is required for ledger entries");
  const idempotencyKey = ledgerMetadataIdempotency(entry.metadata);
  const existing = await findExistingLedgerEntry(entry.user_id, { stripeSessionId: entry.stripe_session_id, idempotencyKey });
  if (existing) return Object.assign({ duplicate: true }, existing);
  if (entry.balance_after_cents === null || entry.balance_after_cents === undefined) {
    entry.balance_after_cents = await calculateUserLedgerBalance(entry.user_id) + entry.debit_cents - entry.credit_cents;
  }
  try {
    const persisted = await supabaseRest("user_ledger_entries", { method: "POST", body: entry, prefer: "return=representation" });
    const row = Array.isArray(persisted) && persisted[0] ? persisted[0] : entry;
    ledgerMemory.entries.push(row);
    return row;
  } catch (error) {
    console.warn("Ledger Supabase persistence fallback:", error.message);
    ledgerMemory.entries.push(entry);
    return entry;
  }
}

async function getUserLedger(userId, { limit = 100, ascending = false } = {}) {
  try {
    const order = ascending ? "created_at.asc" : "created_at.desc";
    const rows = await supabaseRest("user_ledger_entries", { query: `?user_id=eq.${encodeURIComponent(userId)}&order=${order}&limit=${encodeURIComponent(limit)}` });
    if (Array.isArray(rows)) return rows;
  } catch (error) {
    console.warn("Ledger Supabase fetch fallback:", error.message);
  }
  return ledgerMemory.entries.filter((entry) => entry.user_id === userId).sort((a, b) => ascending ? new Date(a.created_at) - new Date(b.created_at) : new Date(b.created_at) - new Date(a.created_at)).slice(0, limit);
}

async function getAllLedgerEntries({ limit = 100 } = {}) {
  try {
    const rows = await supabaseRest("user_ledger_entries", { query: `?order=created_at.desc&limit=${encodeURIComponent(limit)}` });
    if (Array.isArray(rows)) return rows;
  } catch (error) {
    console.warn("Admin ledger Supabase fetch fallback:", error.message);
  }
  return ledgerMemory.entries.slice().sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, limit);
}

async function getLedgerSummary(userId) {
  const entries = await getUserLedger(userId, { limit: 1000, ascending: false });
  return summarizeLedgerEntries(entries);
}

function summarizeLedgerEntries(entries = []) {
  const posted = entries.filter((entry) => entry.status === "posted" || entry.status === "refunded" || entry.status === "reversed");
  const totalDebits = posted.reduce((sum, entry) => sum + (Number(entry.debit_cents) || 0), 0);
  const totalCredits = posted.reduce((sum, entry) => sum + (Number(entry.credit_cents) || 0), 0);
  return {
    total_purchases_cents: totalDebits,
    total_credits_cents: totalCredits,
    current_balance_cents: totalDebits - totalCredits,
    last_transaction_at: entries[0] ? entries[0].created_at : null,
    entry_count: entries.length
  };
}

async function getAdminLedgerSummary() {
  const entries = await getAllLedgerEntries({ limit: 1000 });
  const posted = entries.filter((entry) => entry.status === "posted");
  const sumDebit = (items) => items.reduce((sum, entry) => sum + (Number(entry.debit_cents) || 0), 0);
  const sumCredit = (items) => items.reduce((sum, entry) => sum + (Number(entry.credit_cents) || 0), 0);
  return {
    total_revenue_cents: sumDebit(posted) - sumCredit(posted),
    packet_purchase_revenue_cents: sumDebit(posted.filter((entry) => entry.entry_type === "packet_purchase")),
    recordwatch_premium_revenue_cents: sumDebit(posted.filter((entry) => ["recordwatch_subscription","recordwatch_addon"].includes(entry.entry_type))),
    refunds_credits_cents: sumCredit(entries.filter((entry) => ["posted", "refunded", "reversed"].includes(entry.status))),
    failed_payments_cents: sumDebit(entries.filter((entry) => entry.status === "failed")),
    recent_entries: entries.slice(0, 25)
  };
}

function isAdminRequest(req) {
  const configuredKey = process.env.RECORDWATCH_ADMIN_KEY || "";
  if (configuredKey && req.get("x-recordpath-admin-key") === configuredKey) return true;
  // Demo-only admin bypass intentionally disabled.
  return false;
}

const OFFICIAL_PACKET_HINTS = [
  "application for sealing",
  "2953.32",
  "conviction",
  "dismissal",
  "expungement",
  "pdf",
  "forms"
];

const OFFICIAL_DOMAIN_HINTS = [
  ".gov",
  ".us",
  "clerk",
  "court",
  "municipal",
  "county",
  "commonpleas",
  "common-pleas",
  "co."
];


function slugify(v) {
  return String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function suggestCourtType(text) {
  const t = String(text || '').toLowerCase();
  if (t.includes('municipal')) return 'municipal';
  if (t.includes('common pleas') || t.includes('common-pleas')) return 'common-pleas';
  if (t.includes('district')) return 'district';
  if (t.includes('superior')) return 'superior';
  if (t.includes('circuit')) return 'circuit';
  if (t.includes('county')) return 'county';
  return 'other';
}
function safe(value, fallback = "") {
  return (value ?? "").toString().trim() || fallback;
}

function getBaseUrl(req) {
  // Do not construct Stripe redirect links from untrusted Host/X-Forwarded headers.
  const configured = safe(process.env.PUBLIC_APP_URL);
  if (configured) {
    try {
      const url = new URL(configured);
      if (url.protocol === "https:" && !url.username && !url.password)
        return url.origin;
    } catch {}
  }
  const host = safe(req.get("host"));
  if (/^(localhost|127\\.0\\.0\\.1)(:[0-9]{2,5})?$/i.test(host))
    return "http://" + host;
  return "https://recordpathai.com";
}

function normalizeCourtName(input) {
  return String(input || "").trim().replace(/\s+/g, " ");
}

function scoreResult(result, courtQuery) {
  const title = (result.title || "").toLowerCase();
  const url = (result.url || "").toLowerCase();
  const query = (courtQuery || "").toLowerCase();

  let score = 0;

  for (const hint of OFFICIAL_PACKET_HINTS) {
    if (title.includes(hint) || url.includes(hint.replace(/\./g, ""))) {
      score += 2;
    }
  }

  for (const hint of OFFICIAL_DOMAIN_HINTS) {
    if (url.includes(hint)) {
      score += 2;
    }
  }

  if (url.endsWith(".pdf") || url.includes("/view/")) score += 4;
  if (title.includes("application for sealing")) score += 5;
  if (title.includes("conviction")) score += 2;

  if (query && (title.includes(query) || url.includes(query.replace(/\s+/g, "-")))) {
    score += 4;
  }

  if (url.includes("law") && !url.includes("clerk") && !url.includes("court")) {
    score -= 4;
  }

  if (url.includes("blog")) {
    score -= 4;
  }

  return score;
}

function buildSearchQueries(court, state, type) {
  return [
    `${court} ${state} ${type} packet pdf`,
    `${court} clerk forms application for sealing pdf`,
    `${court} 2953.32 conviction pdf`
  ];
}

async function searchWeb(query) {
  const apiKey = process.env.SERPAPI_KEY;

  if (!apiKey) {
    throw new Error("Missing SERPAPI_KEY");
  }

  const url = new URL("https://serpapi.com/search.json");

  url.searchParams.set("engine", "google");
  url.searchParams.set("q", query);
  url.searchParams.set("api_key", apiKey);
  url.searchParams.set("num", "10");

  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`Search failed: ${response.status}`);
  }

  const json = await response.json();
  const results = Array.isArray(json.organic_results)
    ? json.organic_results
    : [];

  return results.map((result) => ({
    title: result.title || "",
    url: result.link || "",
    snippet: result.snippet || ""
  }));
}

function woodCountyShortcut(court) {
  const c = court.toLowerCase();

  if (!c.includes("wood")) {
    return null;
  }

  return {
    court: "Wood County Court of Common Pleas",
    packetTitle: "Application for Sealing 2953.32 (Conviction)",
    packetUrl: "https://clerkofcourt.co.wood.oh.us/DocumentCenter/View/142/Application-for-Sealing-295332-Conviction-PDF",
    source: "Wood County Clerk of Courts",
    confidence: 0.99
  };
}




app.post('/api/jurisdiction-search', async (req, res) => {
  try {
    const payload = req.body || {};
    const result = await runJurisdictionSearch(payload);
    return res.json({ ...result, generatedAt: new Date().toISOString() });
  } catch (error) {
    return res.status(500).json({ backendConfigured: false, queries: [], results: [], errors: [error.message], generatedAt: new Date().toISOString() });
  }
});

app.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
    app: "RecordPathAI"
  });
});



app.get("/api/ledger", async (req, res) => {
  try {
    const user = await requireApiUser(req, res);
    if (!user) return;
    const entries = await getUserLedger(user.id);
    res.json({ ok: true, entries });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.get("/api/ledger/summary", async (req, res) => {
  try {
    const user = await requireApiUser(req, res);
    if (!user) return;
    const summary = await getLedgerSummary(user.id);
    res.json({ ok: true, summary });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// Serve ONLY the exact approved private PDF after server-verified Stripe
// payment for this authenticated account and saved case. Never regenerate from
// browser-controlled fields after a sale.
app.post("/api/packet/download-approved",async(req,res)=>{
  const user=await requireApiUser(req,res);
  if(!user)return;
  if(!stripe||!packetDatabaseReady())
    return res.status(503).json({ok:false,error:"Paid packet download is temporarily unavailable."});
  const caseId=safe(req.body?.case_id);let sessionId=safe(req.body?.session_id);
  const libraryJob=safe(req.body?.recordwatch_job_id);
  if(libraryJob){
    if(sessionId||!validCaseId(caseId)||!validCaseId(libraryJob))return res.status(400).json({ok:false,error:"Select a saved packet."});
    try{
      await getSavedCaseReviewFacts(user.id,caseId);
      const [job]=await supabaseRest("packet_fulfillment_jobs",{query:"?id=eq."+encodeURIComponent(libraryJob)+"&case_id=eq."+encodeURIComponent(caseId)+"&user_id=eq."+encodeURIComponent(user.id)+"&select=stripe_session_id,status&limit=1"});
      if(!job||job.status==="cancelled"||!/^cs_live_[A-Za-z0-9]+$/.test(job.stripe_session_id||""))return res.status(403).json({ok:false,error:"No verified saved payment is available."});
      sessionId=job.stripe_session_id;
    }catch{return res.status(503).json({ok:false,error:"Saved packet could not be verified. Do not pay again."});}
  }
  if(!validCaseId(caseId)||!/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId))
    return res.status(400).json({ok:false,error:"Saved case and verified payment session required."});
  try {
    const session=await stripe.checkout.sessions.retrieve(sessionId,{expand:["payment_intent.latest_charge"]});
    const charge=session.payment_intent?.latest_charge;
    if(session.metadata?.saved_case_id!==caseId || !charge?.paid || charge.refunded || charge.disputed ||
       charge.amount_refunded!==0 || !verifiedPacketSession(session,user.id,caseId))
      return res.status(403).json({ok:false,error:"Payment was not verified for this saved case."});
    const purchasedSha=session.metadata?.signedPdfSha;
    if(libraryJob && (!session.livemode || !/^[a-f0-9]{64}$/.test(purchasedSha||"")))return res.status(409).json({ok:false,error:"The exact purchased document needs support verification. Do not pay again."});
    if((libraryJob || ["digital_only","electronic_email"].includes(session.metadata?.fulfillmentMode)) &&
       session.livemode===true && /^[a-f0-9]{64}$/.test(purchasedSha||"")){
      const bytes=await fetchExactApprovedPreviewPdf({path:"private/packets/"+caseId+"/"+purchasedSha+".pdf",signedPdfSha:purchasedSha});
      res.setHeader("Cache-Control","private, no-store");
      res.setHeader("Content-Disposition",'attachment; filename="recordpathai-signed-application.pdf"');
      return res.type("application/pdf").send(bytes);
    }
    const [reviews,drafts]=await Promise.all([
      supabaseRest("packet_releases",{query:"?case_id=eq."+encodeURIComponent(caseId)+
        "&user_id=eq."+encodeURIComponent(user.id)+"&limit=1"}),
      supabaseRest("packet_drafts",{query:"?case_id=eq."+encodeURIComponent(caseId)+
        "&user_id=eq."+encodeURIComponent(user.id)+"&limit=1"})
    ]);
    const review=Array.isArray(reviews)?reviews[0]:null;
    const draft=Array.isArray(drafts)?drafts[0]:null;
    if(!review||review.status!=="approved"||!draft||
       review.signed_pdf_sha256!==draft.signed_pdf_sha256||
       review.signed_pdf_private_path!==draft.signed_pdf_private_path)
      return res.status(409).json({ok:false,error:"The approved signed PDF is not available. Contact support; no additional payment is required."});
    const config=supabaseRestConfig();
    const response=await fetch(config.url+"/storage/v1/object/packet-documents/"+draft.signed_pdf_private_path,{
      headers:{apikey:config.key,Authorization:"Bearer "+config.key},
      signal:AbortSignal.timeout(20000)
    });
    if(!response.ok)throw new Error("Private signed packet unavailable");
    const bytes=Buffer.from(await response.arrayBuffer());
    if(bytes.length<500||bytes.length>8388608 ||
       createHash("sha256").update(bytes).digest("hex")!==review.signed_pdf_sha256)
      throw new Error("Private signed packet digest mismatch");
    res.setHeader("Cache-Control","no-store, private");
    res.setHeader("Content-Type","application/pdf");
    res.setHeader("Content-Disposition",'attachment; filename="recordpathai-approved-signed-packet.pdf"');
    res.setHeader("X-Content-Type-Options","nosniff");
    return res.status(200).send(bytes);
  }catch(error){
    console.warn("Approved packet download unavailable",error?.name||"unknown");
    return res.status(503).json({ok:false,error:"Unable to retrieve the signed paid packet. Do not pay again; contact support."});
  }
});

app.post("/api/packet/verify-payment", async (req, res) => {
  try {
    const user = await requireApiUser(req, res);
    if (!user) return;
    if (!stripe) return res.status(503).json({ ok: false, error: "Stripe verification is unavailable" });
    const sessionId = safe((req.body || {}).stripe_session_id || (req.body || {}).session_id);
    if (!/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId))
      return res.status(400).json({ ok: false, error: "Valid Stripe checkout session required" });
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    const requestedCaseId = safe((req.body || {}).case_id || (req.body || {}).saved_case_id);
    if (!verifiedPacketSession(session, user.id, requestedCaseId || null))
      return res.status(403).json({ ok: false, paid: false, error: "Payment not verified for this account" });
    const caseId=session.metadata.saved_case_id||session.metadata.case_id||null;
    if(caseId && packetDatabaseReady())await syncVerifiedPacketPurchaseRecords(session,user.id,caseId);
    res.setHeader("Cache-Control", "no-store, private");
    return res.json({ ok: true, paid: true, sessionId: session.id, caseId });
  } catch (error) {
    console.error("Packet verification failed", error?.type || error?.name || "unknown");
    return res.status(502).json({ ok: false, paid: false, error: "Payment verification unavailable" });
  }
});

app.post("/api/ledger/packet-purchase", async (req, res) => {
  try {
    const user = await requireApiUser(req, res);
    if (!user) return;
    if (!stripe) return res.status(503).json({ ok: false, error: "Stripe verification is unavailable" });
    const sessionId = safe((req.body || {}).stripe_session_id || (req.body || {}).stripeSessionId);
    if (!/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId))
      return res.status(400).json({ ok: false, error: "Stripe checkout session required" });
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (!verifiedPacketSession(session, user.id))
      return res.status(403).json({ ok: false, error: "Payment not verified for this account" });
    const caseId=session.metadata.saved_case_id||session.metadata.case_id||null;
    if(!caseId || !packetDatabaseReady())return res.status(409).json({ok:false,error:"Paid packet is not linked to a saved case."});
    const result=await syncVerifiedPacketPurchaseRecords(session,user.id,caseId);
    const [entry]=await supabaseRest("user_ledger_entries",{
      query:"?user_id=eq."+encodeURIComponent(user.id)+"&stripe_session_id=eq."+
        encodeURIComponent(session.id)+"&limit=1"
    });
    if(!entry)throw new Error("Verified payment ledger entry was not persisted.");
    res.setHeader("Cache-Control", "no-store, private");
    return res.json({ ok: true, paid: true, entry, duplicate:result.duplicate===true });
  } catch (error) {
    console.error("Packet ledger verification failed", error?.type || error?.name || "unknown");
    return res.status(502).json({ ok: false, error: "Payment verification unavailable" });
  }
});

app.post("/api/ledger/recordwatch-subscription", async (req, res) => {
  try {
    const user = await requireApiUser(req, res);
    if (!user) return;
    if (!stripe) return res.status(503).json({ ok: false, error: "Stripe verification unavailable" });
    const sessionId = safe((req.body || {}).stripe_session_id || (req.body || {}).stripeSessionId);
    if (!/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId))
      return res.status(400).json({ ok: false, error: "Stripe checkout session required" });
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (!verifiedRecordwatchSession(session, user.id))
      return res.status(403).json({ ok: false, error: "Payment not verified for this account" });
    const plan = session.metadata.plan;
    const amount = RECORDWATCH_PLAN_AMOUNTS[plan];
    const entry = await createLedgerEntry({
      user_id: user.id,
      case_id: session.metadata.saved_case_id || session.metadata.case_id || null,
      entry_type: "recordwatch_subscription",
      description: "RecordWatch Premium subscription",
      amount_cents: amount, debit_cents: amount, credit_cents: 0,
      status: "posted",
      stripe_session_id: session.id,
      stripe_payment_intent_id: session.payment_intent || null,
      stripe_customer_id: session.customer || null,
      metadata: Object.assign({}, session.metadata, {
        product: "recordwatch_premium", idempotency_key: "recordwatch:" + session.id
      })
    }, { userId: user.id });
    return res.json({ ok: true, posted: true, entry, duplicate: entry.duplicate === true });
  } catch (error) {
    console.error("RecordWatch ledger verification failed", error?.type || error?.name || "unknown");
    return res.status(502).json({ ok: false, error: "Payment verification unavailable" });
  }
});

app.post("/api/admin/ledger-entry", async (req, res) => {
  try {
    if (!isAdminRequest(req)) return res.status(403).json({ ok: false, error: "Admin access required" });
    const entry = await createLedgerEntry(req.body || {});
    res.json({ ok: true, entry, duplicate: entry.duplicate === true });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.get("/api/admin/ledger-summary", async (req, res) => {
  try {
    if (!isAdminRequest(req)) return res.status(403).json({ ok: false, error: "Admin access required" });
    const summary = await getAdminLedgerSummary();
    res.json({ ok: true, summary });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});


const RECORDWATCH_PRICE_ENV = {
  monthly: "STRIPE_RECORDWATCH_MONTHLY_PRICE_ID",
  annual: "STRIPE_RECORDWATCH_ANNUAL_PRICE_ID",
  addon_12_month: "STRIPE_RECORDWATCH_ADDON_PRICE_ID"
};
const RECORDWATCH_PLAN_AMOUNTS = { monthly: 499, annual: 3900, addon_12_month: 1900, lifetime_case: RECORDWATCH_LIFETIME_CENTS };

function normalizePremiumRecordwatchPlan(plan) {
  const value = safe(plan).toLowerCase();
  return ["monthly", "annual", "addon_12_month"].includes(value) ? value : "";
}

function recordwatchPlanPeriod(plan) {
  const start = new Date();
  const end = new Date(start);
  if (plan === "monthly") end.setUTCMonth(end.getUTCMonth() + 1);
  else end.setUTCFullYear(end.getUTCFullYear() + 1);
  return { start: start.toISOString(), end: end.toISOString() };
}

function isActiveRecordwatchSubscription(row) {
  return recordwatchEntitled(row);
}

async function getRecordwatchBillingRow(userId) {
  if(!packetDatabaseReady()) throw new Error("Verified RecordWatch billing requires private database write access.");
  const rows=await supabaseRest("recordwatch_subscriptions",{
    query:"?user_id=eq."+encodeURIComponent(userId)+
      "&stripe_subscription_id=not.is.null&order=updated_at.desc&limit=1"
  });
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

async function getActiveRecordwatchSubscription(userId) {
  const row=await getRecordwatchBillingRow(userId);
  if(!isActiveRecordwatchSubscription(row) || !recordwatchStripe)return null;
  // Legacy sandbox purchases may still be stored in Supabase. They must NOT
  // grant entitlements or block purchases after switching to live Stripe.
  try{
    const current=await recordwatchStripe.subscriptions.retrieve(row.stripe_subscription_id);
    const verifiedPlan=verifyRecordwatchSubscription(current,process.env,userId);
    const period=billingPeriod(current);
    return verifiedPlan && ["active","trialing"].includes(current.status) &&
      period.end && new Date(period.end).getTime()>Date.now() ? row : null;
  }catch{
    return null;
  }
}
// Lifetime records are separate from legacy Stripe subscriptions. Ownership is
// scoped by saved_case_id. Never infer paid access from browser/local flags.
async function getRecordwatchLifetimeCase(userId,caseId){
  if(!isUuid(userId)||!isUuid(caseId))return null;
  const rows=await supabaseRest("recordwatch_lifetime_cases",{
    query:"?user_id=eq."+encodeURIComponent(userId)+"&saved_case_id=eq."+encodeURIComponent(caseId)+"&limit=1"
  });
  return Array.isArray(rows)?rows[0]||null:null;
}
function lifetimeAsSubscription(row){
  if(!row)return null;
  return {
    ...row,case_id:row.saved_case_id,plan:"lifetime_case",
    stripe_session_id:row.stripe_checkout_session_id,
    premium_active:lifetimeCaseEntitled(row,row.saved_case_id),
    current_period_end:null,cancel_at_period_end:false
  };
}
async function verifiedRecordwatchLifetimeSession(sessionId,userId,caseId){
  if(!recordwatchStripe || !isUuid(userId) || !isUuid(caseId) ||
     !/^cs_(test|live)_[A-Za-z0-9]+$/.test(String(sessionId||"")))
    throw Object.assign(new Error("Invalid RecordWatch checkout identification."),{status:400});
  const priceId=process.env[RECORDWATCH_LIFETIME_PRICE_ENV];
  if(!priceId)throw Object.assign(new Error("Lifetime RecordWatch price not configured."),{status:503});
  const session=await recordwatchStripe.checkout.sessions.retrieve(sessionId);
  if(!paidRecordwatchLifetimeCheckout(session,userId,caseId,priceId))
    throw Object.assign(new Error("RecordWatch case payment was not verified."),{status:403});
  const lines=await recordwatchStripe.checkout.sessions.listLineItems(session.id,{limit:10});
  if(lines?.data?.length!==1 || lines.data[0]?.price?.id!==priceId ||
     lines.data[0]?.quantity!==1 || lines.data[0]?.amount_total!==RECORDWATCH_LIFETIME_CENTS)
    throw Object.assign(new Error("RecordWatch checkout price or quantity mismatch."),{status:403});
  // Catch refunded/disputed charges even when a Stripe refund event races the
  // completed-checkout event or a webhook delivery has not arrived yet.
  const intentId=typeof session.payment_intent==="string"?session.payment_intent:session.payment_intent?.id;
  const intent=await recordwatchStripe.paymentIntents.retrieve(intentId,{expand:["latest_charge"]});
  const charge=typeof intent.latest_charge==="string"
    ? await recordwatchStripe.charges.retrieve(intent.latest_charge) : intent.latest_charge;
  if(intent.status!=="succeeded" || intent.currency!=="usd" ||
     intent.amount_received!==RECORDWATCH_LIFETIME_CENTS ||
     intent.metadata?.product!=="premium_recordwatch_lifetime" ||
     intent.metadata?.user_id!==userId || intent.metadata?.saved_case_id!==caseId ||
     !charge || charge.refunded===true || Number(charge.amount_refunded||0)>0 ||
     charge.disputed===true)
    throw Object.assign(new Error("The RecordWatch charge is not an active, unreversed $39 payment."),{status:403});
  await getSavedCaseReviewFacts(userId,caseId); // Check real saved-case owner and deletion state.
  return session;
}
async function upsertRecordwatchLifetimeCase(session){
  const userId=session.metadata.user_id,caseId=session.metadata.saved_case_id;
  if(!isUuid(userId)||!isUuid(caseId))throw new Error("Valid lifetime case owner required.");
  const existing=await getRecordwatchLifetimeCase(userId,caseId);
  const paymentIntent=typeof session.payment_intent==="string"?session.payment_intent:session.payment_intent?.id;
  const customer=typeof session.customer==="string"?session.customer:session.customer?.id||null;
  if(existing && lifetimeCaseEntitled(existing,caseId) &&
     existing.stripe_checkout_session_id!==session.id){
    // Rare parallel checkouts: return the second payment rather than double-selling a case.
    await recordwatchStripe.refunds.create({payment_intent:paymentIntent},{
      idempotencyKey:"recordwatch-duplicate:"+session.id
    });
    return existing;
  }
  // Only a truly paid and unrevoked case blocks a new purchase. A refunded
  // or disputed purchase (or a revoked legacy row) must remain repurchasable.
  const row={
    user_id:userId,saved_case_id:caseId,plan:"lifetime_case",status:"active",
    amount_cents:RECORDWATCH_LIFETIME_CENTS,currency:"usd",
    stripe_checkout_session_id:session.id,stripe_payment_intent_id:paymentIntent,
    stripe_customer_id:customer,purchased_at:new Date((session.created||Math.floor(Date.now()/1000))*1000).toISOString(),
    revoked_at:null,updated_at:new Date().toISOString()
  };
  // Never resurrect a refunded/disputed session from a replayed event.
  if(existing?.stripe_checkout_session_id===session.id && existing.status!=="active")
    return existing;
  const saved=await supabaseRest("recordwatch_lifetime_cases",{
    method:existing?"PATCH":"POST",
    // A concurrent newer purchase changes the Stripe session ID. Do not
    // overwrite it with an older payment confirmation or webhook.
    query:existing?"?id=eq."+encodeURIComponent(existing.id)+
      "&stripe_checkout_session_id=eq."+encodeURIComponent(existing.stripe_checkout_session_id):"",
    body:row,prefer:"return=representation"
  });
  if(!Array.isArray(saved)||!saved[0]){
    const latest=await getRecordwatchLifetimeCase(userId,caseId);
    if(latest && lifetimeCaseEntitled(latest,caseId) &&
       latest.stripe_checkout_session_id!==session.id){
      await recordwatchStripe.refunds.create({payment_intent:paymentIntent},{
        idempotencyKey:"recordwatch-duplicate:"+session.id
      });
      return latest;
    }
    throw new Error("Lifetime entitlement persistence requires independent review.");
  }
  return saved[0];
}

// One verified Stripe subscription => one server-controlled database row.
// Never fall back to process memory when recording paid entitlements.
async function upsertPremiumRecordwatchSubscription(payload = {}) {
  if(!isUuid(payload.user_id) || !payload.stripe_subscription_id?.startsWith("sub_"))
    throw new Error("Verified Stripe subscription owner and ID required.");
  const row={
    user_id:payload.user_id,
    plan:recordwatchPlan(payload.plan),
    status:String(payload.status||"incomplete"),
    stripe_subscription_id:payload.stripe_subscription_id,
    stripe_customer_id:payload.stripe_customer_id||null,
    stripe_session_id:payload.stripe_session_id||null,
    current_period_start:payload.current_period_start||null,
    current_period_end:payload.current_period_end||null,
    cancel_at_period_end:Boolean(payload.cancel_at_period_end),
    updated_at:new Date().toISOString()
  };
  if(!row.plan)throw new Error("Verified RecordWatch plan required.");
  row.premium_active=recordwatchEntitled(row);
  row.plan_type="premium";
  row.premium_started_at=row.current_period_start;
  row.premium_expires_at=row.current_period_end;
  const matches=await supabaseRest("recordwatch_subscriptions",{
    query:"?stripe_subscription_id=eq."+encodeURIComponent(row.stripe_subscription_id)+"&limit=1"
  });
  const existing=Array.isArray(matches)?matches[0]:null;
  if(existing && existing.user_id!==row.user_id)throw new Error("Stripe subscription is already linked to another account.");
  if(existing){
    // Keep original Checkout reference during renewal and cancellation events.
    row.stripe_session_id=row.stripe_session_id||existing.stripe_session_id||null;
    const updated=await supabaseRest("recordwatch_subscriptions",{
      method:"PATCH",query:"?id=eq."+encodeURIComponent(existing.id),
      body:row,prefer:"return=representation"
    });
    if(!Array.isArray(updated)||!updated[0])throw new Error("RecordWatch billing update failed.");
    return updated[0];
  }
  const inserted=await supabaseRest("recordwatch_subscriptions",{
    method:"POST",body:row,prefer:"return=representation"
  });
  if(!Array.isArray(inserted)||!inserted[0])throw new Error("RecordWatch billing insert failed.");
  return inserted[0];
}

async function syncVerifiedRecordwatchStripeSubscription(subscription, sessionId = "") {
  const userId=subscription?.metadata?.user_id;
  if(!isUuid(userId))throw new Error("Stripe subscription has no valid RecordWatch owner.");
  const plan=verifyRecordwatchSubscription(subscription,process.env,userId);
  if(!plan)throw new Error("Stripe subscription is not a configured RecordWatch plan.");
  assertRecordwatchStripePrice(subscription.items.data[0].price,plan);
  const period=billingPeriod(subscription);
  if(["active","trialing"].includes(subscription.status) && !period.end)
    throw new Error("Stripe did not provide a verified subscription billing period.");
  const customer=typeof subscription.customer==="string" ? subscription.customer : subscription.customer?.id;
  return upsertPremiumRecordwatchSubscription({
    user_id:userId,plan,status:subscription.status,
    stripe_subscription_id:subscription.id,
    stripe_customer_id:customer,
    stripe_session_id:sessionId||null,
    current_period_start:period.start,
    current_period_end:period.end,
    cancel_at_period_end:subscription.cancel_at_period_end
  });
}

async function createRecordwatchLedgerEntryFromSession(userId, session, plan) {
  const amount = RECORDWATCH_PLAN_AMOUNTS[plan] || 0;
  if (!amount) return null;
  const entryType = plan === "addon_12_month" ? "recordwatch_addon" : "recordwatch_subscription"; // Lifetime is recorded as a one-time purchase (no renewal).
  return createLedgerEntry({
    user_id: userId,
    case_id: session.metadata && (session.metadata.saved_case_id || session.metadata.case_id),
    entry_type: entryType,
    description: plan === "lifetime_case" ? "RecordWatch Premium lifetime case purchase" :
      plan === "addon_12_month" ? "Premium RecordWatch 12-month packet add-on" : "Premium RecordWatch subscription",
    amount_cents: amount,
    debit_cents: amount,
    credit_cents: 0,
    status: "posted",
    stripe_session_id: session.id,
    stripe_payment_intent_id: session.payment_intent || null,
    stripe_customer_id: session.customer || null,
    metadata: Object.assign({}, session.metadata || {}, { product: "premium_recordwatch", idempotency_key: `recordwatch:${session.id}` })
  }, { userId });
}

async function getRecordwatchPreferences(userId,caseId="") {
  try {
    const caseFilter=isUuid(caseId)?"&saved_case_id=eq."+encodeURIComponent(caseId):"&saved_case_id=is.null&case_id=is.null";
    const rows = await supabaseRest("recordwatch_notification_preferences", { query: `?user_id=eq.${encodeURIComponent(userId)}${caseFilter}&order=updated_at.desc&limit=1` });
    if (Array.isArray(rows) && rows[0]) return rows[0];
  } catch (error) {
    console.warn("RecordWatch premium preference lookup fallback:", error.message);
  }
  return recordwatchMemory.preferences.find((item) => item.user_id === userId && (isUuid(caseId)?item.saved_case_id===caseId:!item.saved_case_id)) || null;
}

// Email verification challenges are never returned by authenticated preference reads.
function publicRecordwatchPreferences(row){
  if(!row)return row;
  const {notification_email_token_sha256,notification_email_token_expires_at,
    notification_email_token_sent_at,...fields}=row;
  return fields;
}
async function sendRecordwatchVerificationEmail(recipient,caseId,token){
  const from=process.env.RECORDWATCH_EMAIL_FROM||"";
  const key=process.env.RESEND_API_KEY||"";
  if(!key||!validAlertEmail(from)||!validAlertEmail(recipient))
    throw new Error("Notification email verification sender unavailable");
  const url=new URL("https://recordpathai.com/recordwatch-dashboard.html");
  url.searchParams.set("caseId",caseId);
  url.searchParams.set("verify_recordwatch_email",token);
  const message="Confirm your chosen RecordWatch Premium notification email. This does not change your sign-in or billing email. The link expires in 24 hours. If you did not request this, ignore this message.\n\n"+url.toString();
  const response=await fetch("https://api.resend.com/emails",{
    method:"POST",
    headers:{Authorization:"Bearer "+key,"Content-Type":"application/json"},
    body:JSON.stringify({from:"RecordPathAI <"+from+">",to:[recipient],
      subject:"Confirm your RecordWatch notification email",text:message}),
    signal:AbortSignal.timeout(12000)
  });
  if(!response.ok)throw new Error("Verification email provider rejected the request");
  return true;
}
async function saveRecordwatchPreferences(userId,payload={}){
  const caseId=safe(payload.saved_case_id||payload.savedCaseId);
  if(!isUuid(caseId))throw Object.assign(new Error("Select an owned saved case to manage Premium alerts."),{status:400});
  if(!packetDatabaseReady())throw Object.assign(new Error("Private notification preferences are unavailable."),{status:503});
  const cases=await supabaseRest("saved_cases",{query:"?id=eq."+encodeURIComponent(caseId)+
    "&user_id=eq."+encodeURIComponent(userId)+"&select=id&limit=1"});
  if(!Array.isArray(cases)||!cases[0])
    throw Object.assign(new Error("Saved case not found for this account."),{status:404});
  const [lifetime,priorRows]=await Promise.all([
    getRecordwatchLifetimeCase(userId,caseId),
    supabaseRest("recordwatch_notification_preferences",{query:"?user_id=eq."+
      encodeURIComponent(userId)+"&saved_case_id=eq."+encodeURIComponent(caseId)+"&limit=1"})
  ]);
  // New $39 case purchases are authoritative. Legacy recurring accounts remain
  // grandfathered only if verified directly with their Stripe subscription.
  const subscribed=lifetimeCaseEntitled(lifetime,caseId) ||
    Boolean(await getActiveRecordwatchSubscription(userId));
  if(!subscribed)throw Object.assign(new Error("Paid RecordWatch Premium is required for this saved case."),{status:403});
  const previous=Array.isArray(priorRows)?priorRows[0]||null:null;
  const phone=canonicalSmsPhone(payload.phone_number||payload.phoneNumber||previous?.phone_number);
  const smsRequested=payload.sms_enabled===true||payload.smsEnabled===true;
  const smsConsent=payload.sms_consent===true||payload.smsConsent===true;
  const changedPhone=Boolean(previous?.phone_number && phone!==previous.phone_number);
  const newSmsEnrollment=smsRequested && (!previous?.sms_enabled ||
    !previous?.sms_consent_at || changedPhone);
  if(newSmsEnrollment && payload.sms_terms_acknowledged!==true)
    throw Object.assign(new Error("A separate Terms and Privacy acknowledgment is required to enroll in SMS."),{status:400});
  if(newSmsEnrollment && payload.sms_consent_disclosure_version!=="2026-11-web-form-v2")
    throw Object.assign(new Error("Please refresh the SMS consent form to review the current disclosure."),{status:400});
  const suppressed=phone?await supabaseRest("recordwatch_sms_suppressions",{
    query:"?phone_number=eq."+encodeURIComponent(phone)+"&select=phone_number&limit=1"
  }):[];
  if(smsRequested && (!phone||!smsConsent))
    throw Object.assign(new Error("Enter a valid US phone number and affirm optional SMS consent."),{status:400});
  if(smsRequested && changedPhone && !payload.sms_consent_reconfirmed)
    throw Object.assign(new Error("Confirm consent again for the new phone number."),{status:400});
  if(smsRequested && (previous?.sms_opted_out_at||Array.isArray(suppressed)&&suppressed.length))
    throw Object.assign(new Error("SMS remains opted out. Reply START to the sender and contact support before re-enabling."),{status:409});
  const emailEnabled=payload.email_enabled===true||payload.emailEnabled===true;
  const notificationEmail=String(payload.notification_email||"").trim().toLowerCase();
  if((emailEnabled||notificationEmail) && !validAlertEmail(notificationEmail))
    throw Object.assign(new Error("Enter a valid separate notification email address."),{status:400});
  const oldEmail=String(previous?.notification_email||"").trim().toLowerCase();
  const emailChanged=Boolean(emailEnabled && notificationEmail!==oldEmail);
  const now=new Date().toISOString();
  const verified=Boolean(!emailChanged && previous?.notification_email_verified_at);
  const pending=Boolean(!emailChanged && previous?.notification_email_token_sha256 &&
    Date.parse(previous.notification_email_token_expires_at||"")>Date.now());
  const verifyNeeded=emailEnabled && !verified &&
    (!pending || payload.resend_email_verification===true);
  if(verifyNeeded && previous?.notification_email_token_sent_at &&
     Date.now()-Date.parse(previous.notification_email_token_sent_at)<600000)
    throw Object.assign(new Error("Check for your recent verification email or retry in 10 minutes."),{status:429});
  const token=verifyNeeded?randomBytes(32).toString("hex"):"";
  const row={
    user_id:userId,saved_case_id:caseId,case_id:null,
    email_enabled:emailEnabled,
    email_opted_in_at:emailEnabled?(emailChanged?now:previous?.email_opted_in_at||now):null,
    notification_email:notificationEmail||oldEmail||null,
    notification_email_verified_at:emailChanged?null:previous?.notification_email_verified_at||null,
    notification_email_token_sha256:verifyNeeded?createHash("sha256").update(token).digest("hex"):
      (emailChanged?null:previous?.notification_email_token_sha256||null),
    notification_email_token_expires_at:verifyNeeded?new Date(Date.now()+86400000).toISOString():
      (emailChanged?null:previous?.notification_email_token_expires_at||null),
    notification_email_token_sent_at:verifyNeeded?now:
      (emailChanged?null:previous?.notification_email_token_sent_at||null),
    sms_enabled:smsRequested,
    phone_number:phone||null,
    sms_consent_at:smsRequested?(newSmsEnrollment?now:previous?.sms_consent_at||now):null,
    sms_consent_source:smsRequested?"explicit_case_dashboard":previous?.sms_consent_source||null,
    sms_consent_disclosure_version:smsRequested?(newSmsEnrollment?"2026-11-web-form-v2":previous?.sms_consent_disclosure_version||"2026-11-web-form-v2"):previous?.sms_consent_disclosure_version||null,
    sms_opted_out_at:previous?.sms_opted_out_at||null,
    reminder_180_enabled:payload.reminder_180_enabled===undefined ? previous?.reminder_180_enabled!==false : payload.reminder_180_enabled===true,
    reminder_90_enabled:payload.reminder_90_enabled===undefined ? previous?.reminder_90_enabled!==false : payload.reminder_90_enabled===true,
    reminder_30_enabled:payload.reminder_30_enabled===undefined ? previous?.reminder_30_enabled!==false : payload.reminder_30_enabled===true,
    reminder_7_enabled:payload.reminder_7_enabled===undefined ? previous?.reminder_7_enabled!==false : payload.reminder_7_enabled===true,
    reminder_day_enabled:payload.reminder_day_enabled===undefined ? previous?.reminder_day_enabled!==false : payload.reminder_day_enabled===true,
    court_status_enabled:payload.court_status_enabled===undefined ? previous?.court_status_enabled!==false : payload.court_status_enabled===true,
    packet_progress_enabled:payload.packet_progress_enabled===undefined ? previous?.packet_progress_enabled!==false : payload.packet_progress_enabled===true,
    missing_details_enabled:payload.missing_details_enabled===undefined ? previous?.missing_details_enabled!==false : payload.missing_details_enabled===true,
    updated_at:now
  };
  let result;
  if(previous)result=await supabaseRest("recordwatch_notification_preferences",{
    method:"PATCH",query:"?id=eq."+encodeURIComponent(previous.id),
    body:row,prefer:"return=representation"
  });
  else result=await supabaseRest("recordwatch_notification_preferences",{
    method:"POST",body:row,prefer:"return=representation"
  });
  if(!Array.isArray(result)||!result[0])
    throw Object.assign(new Error("Preferences could not be stored."),{status:503});
  let verificationSent=false;
  if(verifyNeeded){
    try{verificationSent=await sendRecordwatchVerificationEmail(notificationEmail,caseId,token);}
    catch(error){console.warn("RecordWatch verification email unavailable",error?.name||"unknown");}
  }
  return {...publicRecordwatchPreferences(result[0]),email_verification_sent:verificationSent};
}

async function recordwatchAuthToken(req, res) {
  return requireApiUser(req, res);
}


// Public readiness check returns only booleans. It never exposes API keys,
// webhook signing secrets, or customer information.
async function recordwatchBillingReadiness() {
  const key=process.env.STRIPE_RECORDWATCH_SECRET_KEY||"";
  const mode=/^(sk|rk)_test_/.test(key)?"sandbox":/^(sk|rk)_live_/.test(key)?"live":"unconfigured";
  const priceId=process.env[RECORDWATCH_LIFETIME_PRICE_ENV]||"";
  const webhook=Boolean((process.env.STRIPE_RECORDWATCH_WEBHOOK_SECRET||"").startsWith("whsec_"));
  const persistence=packetDatabaseReady();
  const liveAllowed=mode!=="live"||process.env.RECORDWATCH_LIVE_BILLING_ENABLED==="true";
  // Confirm the configured price belongs to the SAME Stripe account as the
  // secret key, and is an active non-recurring USD $39 price, not just a string.
  let verifiedPrice=false;
  if(recordwatchStripe && /^price_/.test(priceId) && liveAllowed){
    try{
      const price=await recordwatchStripe.prices.retrieve(priceId);
      assertRecordwatchLifetimePrice(price);
      verifiedPrice=true;
    }catch(error){ console.warn("RecordWatch price validation unavailable",error?.type||error?.name||"unknown"); }
  }
  return {mode,prices_configured:verifiedPrice,webhook_configured:webhook,
    secure_database_configured:persistence,live_enabled:mode==="live"&&liveAllowed,
    ready:Boolean(recordwatchStripe&&verifiedPrice&&webhook&&persistence&&liveAllowed)};
}
// Only this server-side receipt (created by the security migration) can
// authorize Checkout. A configured service-role key alone is insufficient.
async function recordwatchBillingMigrationVerified() {
  if (!packetDatabaseReady()) return false;
  try {
    const rows=await supabaseRest("recordwatch_billing_migration_receipts",{
      query:"?id=in.(20261108010000_recordwatch_stripe_entitlements,20261108020000_recordwatch_lifetime_cases)&select=id"
    });
    return Array.isArray(rows) && rows.length===2;
  } catch {
    return false;
  }
}

// Affiliate beta: intentionally OFF until the owner applies the migration,
// reviews regulated-referral restrictions and explicitly enables the feature.
// No unreviewed auto-payouts. Court deposits are never commissionable.
function affiliateProgramEnabled() {
  return process.env.AFFILIATE_PROGRAM_ENABLED === "true";
}
async function affiliateMigrationReceiptVerified() {
  if (!packetDatabaseReady()) return false;
  try {
    const rows=await supabaseRest("affiliate_program_migrations",{
      query:"?id=eq.20261108030000_affiliate_referrals&select=id&limit=1"
    });
    return Array.isArray(rows) && rows.length===1;
  }catch{return false;}
}
async function affiliateProgramMigrationReady() {
  return affiliateProgramEnabled() && await affiliateMigrationReceiptVerified();
}
async function affiliatePartnerForCode(raw) {
  const code=normalizeAffiliateCode(raw);
  if(!code)return null;
  const rows=await supabaseRest("affiliate_partners",{
    query:"?code=eq."+encodeURIComponent(code)+"&status=eq.approved&compliance_approved_at=not.is.null&limit=1"
  });
  return Array.isArray(rows)?rows[0]||null:null;
}
async function claimAffiliateReferral(userId,rawCode) {
  if(!await affiliateProgramMigrationReady())return {claimed:false,reason:"not_enabled"};
  const code=normalizeAffiliateCode(rawCode);
  if(!code)return {claimed:false,reason:"invalid_code"};
  const partner=await affiliatePartnerForCode(code);
  if(!partner || partner.user_id===userId)return {claimed:false,reason:"not_eligible"};
  const previous=await supabaseRest("affiliate_referrals",{
    query:"?referred_user_id=eq."+encodeURIComponent(userId)+"&limit=1"
  });
  if(Array.isArray(previous)&&previous[0])
    return {claimed:previous[0].partner_id===partner.id,reason:"already_attributed"};
  // No retroactive credit for customers who bought lifetime Premium before referral.
  const purchases=await supabaseRest("recordwatch_lifetime_cases",{
    query:"?user_id=eq."+encodeURIComponent(userId)+"&select=id&limit=1"
  });
  if(Array.isArray(purchases)&&purchases.length)return {claimed:false,reason:"existing_customer"};
  await supabaseRest("affiliate_referrals",{
    method:"POST",query:"?on_conflict=referred_user_id",
    prefer:"resolution=ignore-duplicates,return=representation",
    body:{partner_id:partner.id,referred_user_id:userId,source:"partner_link"}
  });
  return {claimed:true};
}
async function recordAffiliateCommission(session,product,referredUserId,serviceFeeCents) {
  if(!affiliateProgramEnabled())return null;
  if(!await affiliateProgramMigrationReady())throw new Error("Affiliate tables not ready");
  const pi=typeof session?.payment_intent==="string" ? session.payment_intent : session?.payment_intent?.id;
  if(session?.payment_status!=="paid" || session?.status!=="complete" ||
     session?.mode!=="payment" || session?.currency!=="usd" ||
     !/^cs_(test|live)_[a-zA-Z0-9]+$/.test(session?.id||"") ||
     !/^pi_[a-zA-Z0-9]+$/.test(pi||"") || !isUuid(referredUserId))
    return null;
  const referrals=await supabaseRest("affiliate_referrals",{
    query:"?referred_user_id=eq."+encodeURIComponent(referredUserId)+"&limit=1"
  });
  const ref=Array.isArray(referrals)?referrals[0]:null;
  if(!ref)return null;
  const partners=await supabaseRest("affiliate_partners",{
    query:"?id=eq."+encodeURIComponent(ref.partner_id)+
      "&status=eq.approved&compliance_approved_at=not.is.null&limit=1"
  });
  const partner=Array.isArray(partners)?partners[0]:null;
  const paidAt=new Date(Number(session.created)*1000).toISOString();
  if(!partner||partner.user_id===referredUserId||
     !eligibleAffiliatePurchase(ref.attributed_at,paidAt,AFFILIATE_ATTRIBUTION_DAYS))
    return null;
  const cents=affiliateCommissionCents(product,serviceFeeCents,partner.commission_bps);
  if(cents<1)return null;
  const rows=await supabaseRest("affiliate_commissions",{
    method:"POST",query:"?on_conflict=stripe_checkout_session_id",
    prefer:"resolution=ignore-duplicates,return=representation",
    body:{
      partner_id:partner.id,referral_id:ref.id,
      stripe_checkout_session_id:session.id,stripe_payment_intent_id:pi,
      product,service_fee_cents:serviceFeeCents,commission_bps:partner.commission_bps,
      commission_cents:cents,currency:"usd",status:"pending",earned_at:paidAt,
      available_after:commissionAvailableAfter(paidAt,AFFILIATE_HOLD_DAYS)
    }
  });
  return Array.isArray(rows)?rows[0]||null:null;
}
async function voidAffiliateCommission(paymentIntent,reason) {
  if(!affiliateProgramEnabled()||!await affiliateProgramMigrationReady())return;
  if(!/^pi_[a-zA-Z0-9]+$/.test(paymentIntent||""))return;
  await supabaseRest("affiliate_commissions",{
    method:"PATCH",
    query:"?stripe_payment_intent_id=eq."+encodeURIComponent(paymentIntent)+
      "&status=in.(pending,approved)",
    body:{status:"void",voided_at:new Date().toISOString(),void_reason:reason}
  });
}
function affiliateApi(handler){
  return (req,res)=>Promise.resolve(handler(req,res)).catch(error=>{
    console.warn("Affiliate endpoint unavailable",error?.name||"unknown");
    if(!res.headersSent)res.status(503).json({ok:false,error:"Partner service unavailable. Please retry later."});
  });
}
app.get("/api/affiliates/readiness",affiliateApi(async(req,res)=>{
  const configured=affiliateProgramEnabled();
  const migrationVerified=await affiliateMigrationReceiptVerified();
  const ready=configured && migrationVerified;
  res.setHeader("Cache-Control","no-store");
  return res.json({applications_open:ready,referral_tracking_enabled:ready,
    automatic_payouts_enabled:false,commission_percent:20,
    paid_service_only:true,requires_partner_approval:true,
    configuration_enabled:configured,migration_verified:migrationVerified,
    blocker:ready?null:!configured?"Cloud Run flag AFFILIATE_PROGRAM_ENABLED is not true":
      "Private affiliate migration receipt is not accessible"});
}));
app.get("/api/affiliates/me",affiliateApi(async(req,res)=>{
  const user=await requireApiUser(req,res);
  if(!user)return;
  if(!await affiliateProgramMigrationReady())
    return res.status(503).json({ok:false,error:"Partner enrollment is not yet open."});
  const partners=await supabaseRest("affiliate_partners",{
    query:"?user_id=eq."+encodeURIComponent(user.id)+"&limit=1"
  });
  const partner=Array.isArray(partners)?partners[0]:null;
  let totals={pending_cents:0,approved_cents:0,paid_cents:0,void_cents:0,referrals:0,eligible_cents:0};
  if(partner){
    const [commissions,referrals]=await Promise.all([
      supabaseRest("affiliate_commissions",{query:"?partner_id=eq."+encodeURIComponent(partner.id)+
        "&select=commission_cents,status,available_after,payout_batch_id"}),
      supabaseRest("affiliate_referrals",{query:"?partner_id=eq."+encodeURIComponent(partner.id)+"&select=id"})
    ]);
    totals.referrals=Array.isArray(referrals)?referrals.length:0;
    totals.eligible_cents=affiliatePayoutAmount(commissions);
    for(const row of Array.isArray(commissions)?commissions:[]){
      const key=({pending:"pending_cents",approved:"approved_cents",paid:"paid_cents",void:"void_cents"})[row.status];
      if(key)totals[key]+=Number(row.commission_cents)||0;
    }
  }
  res.setHeader("Cache-Control","no-store, private");
  return res.json({ok:true,partner:partner?{
    display_name:partner.display_name,code:partner.status==="approved"?partner.code:null,
    status:partner.status,commission_percent:partner.commission_bps/100,
    payout_onboarding_started:Boolean(partner.stripe_recipient_account_id),
    payouts_paused:partner.payouts_paused!==false,
    referral_link:partner.status==="approved"?
      "https://recordpathai.com/?ref="+encodeURIComponent(partner.code):null
  }:null,totals});
}));
app.post("/api/affiliates/apply",affiliateApi(async(req,res)=>{
  const user=await requireApiUser(req,res);
  if(!user)return;
  if(!await affiliateProgramMigrationReady())
    return res.status(503).json({ok:false,error:"Partner enrollment is not yet open."});
  if(req.body?.accept_disclosures!==true)
    return res.status(400).json({ok:false,error:"Partner disclosures and terms must be accepted."});
  const name=safe(req.body?.display_name).slice(0,120);
  const type=safe(req.body?.partner_type);
  const types=["creator","publisher","community_business","nonprofit","other"];
  const audience=safe(req.body?.audience_description).slice(0,800);
  const rawWebsite=safe(req.body?.website);
  let website=null;
  if(rawWebsite){
    try {
      const u=new URL(rawWebsite);
      if(u.protocol!=="https:"||u.username||u.password||rawWebsite.length>250)
        throw Error("Invalid partner website");
      website=u.origin+u.pathname;
    }catch{return res.status(400).json({ok:false,error:"Enter a valid HTTPS website or leave it blank."});}
  }
  if(name.length<2||!types.includes(type)||audience.length<12)
    return res.status(400).json({ok:false,error:"Enter your partner name, type and audience description."});
  const current=await supabaseRest("affiliate_partners",{
    query:"?user_id=eq."+encodeURIComponent(user.id)+"&limit=1"
  });
  if(Array.isArray(current)&&current[0])
    return res.status(409).json({ok:false,error:"An application already exists for this account."});
  const rows=await supabaseRest("affiliate_partners",{
    method:"POST",
    body:{user_id:user.id,code:newAffiliateCode(user.id),display_name:name,
      partner_type:type,website,audience_description:audience,status:"pending",
      commission_bps:AFFILIATE_COMMISSION_BPS},
    prefer:"return=representation"
  });
  return res.status(201).json({ok:true,status:"pending",partner_id:rows?.[0]?.id,
    note:"Manual compliance review is required before a referral link becomes active."});
}));
app.post("/api/affiliates/claim",affiliateApi(async(req,res)=>{
  const user=await requireApiUser(req,res);
  if(!user)return;
  if(!await affiliateProgramMigrationReady())
    return res.status(503).json({ok:false,error:"Referral attribution is not enabled."});
  const result=await claimAffiliateReferral(user.id,req.body?.referral_code);
  return res.status(result.claimed?200:409).json({ok:result.claimed,...result});
}));
// Secure affiliate recipient onboarding and owner-reviewed payouts.
registerAffiliatePayoutRoutes(app,{
  requireApiUser,requireOperationsKey,supabaseRest,
  affiliateApi,affiliateProgramMigrationReady,packetDatabaseReady,isUuid,
  stripe,recordwatchStripe,affiliateCommissionCents
});
app.get("/api/recordwatch/database-readiness",async(req,res)=>{
  const migration_verified=await recordwatchBillingMigrationVerified();
  res.setHeader("Cache-Control","no-store");
  return res.status(migration_verified?200:503).json({
    migration_verified,ready:migration_verified
  });
});

app.get("/api/recordwatch/billing-readiness",async(req,res)=>{
  const status=await recordwatchBillingReadiness();
  res.setHeader("Cache-Control","no-store");
  return res.status(status.ready?200:503).json(status);
});

app.post("/api/recordwatch/checkout", async (req, res) => {
  try {
    const user=await recordwatchAuthToken(req,res);
    if(!user)return;
    if(!(await recordwatchBillingReadiness()).ready || !await recordwatchBillingMigrationVerified())
      return res.status(503).json({ok:false,error:"RecordWatch lifetime checkout is not configured. No charge was created."});
    if(req.body?.plan && req.body.plan!=="lifetime_case")
      return res.status(400).json({ok:false,error:"RecordWatch Premium is $39 once per saved case; subscriptions are no longer sold."});
    if(req.body?.purchase_terms_acknowledged!==true ||
       req.body?.sms_consent_disclosure_version!=="2026-11-web-form-v2")
      return res.status(400).json({ok:false,
        error:"Review and accept the RecordWatch purchase terms and notification disclosures before checkout."});
    const savedCaseId=safe(req.body?.saved_case_id||req.body?.savedCaseId);
    if(!isUuid(savedCaseId))return res.status(400).json({ok:false,error:"Save and select a case before purchasing lifetime RecordWatch."});
    // Reject stale browser case IDs and refunded purchases tied to deleted
    // cases before contacting Stripe. Never silently transfer an entitlement.
    try {
      await getSavedCaseReviewFacts(user.id,savedCaseId);
    } catch (caseError) {
      if (caseError.message==="Saved case not found for authenticated owner") {
        return res.status(409).json({ok:false,error:
          "The selected case is deleted or is not saved to this account. Choose an active saved case from RecordWatch. No charge was created."});
      }
      throw caseError;
    }
    const current=await getRecordwatchLifetimeCase(user.id,savedCaseId);
    if(!lifetimeCasePurchaseAvailable(current,savedCaseId))
      return res.status(409).json({ok:false,error:"Lifetime RecordWatch is already paid for this case. No additional purchase needed.",alreadyPurchased:true});
    // Refunded cases explicitly proceed to a fresh Stripe purchase. No
    // customer is penalized for a historical refund or prior cancellation.
    const legacy=await getActiveRecordwatchSubscription(user.id);
    if(legacy)return res.status(409).json({ok:false,error:"Your existing RecordWatch subscription is still active. Manage that subscription before buying lifetime monitoring.",manageBilling:true});
    if(affiliateProgramEnabled() && normalizeAffiliateCode(req.body?.referral_code))
      await claimAffiliateReferral(user.id,req.body.referral_code);
    const priceId=process.env[RECORDWATCH_LIFETIME_PRICE_ENV];
    assertRecordwatchLifetimePrice(await recordwatchStripe.prices.retrieve(priceId));
    const base=getBaseUrl(req);
    const metadata={product:"premium_recordwatch_lifetime",plan:"lifetime_case",
      user_id:user.id,saved_case_id:savedCaseId,price_id:priceId};
    const checkout={
      mode:"payment", // Omit ui_mode; Stripe defaults to its supported hosted page.
      client_reference_id:user.id,
      success_url:base+"/recordwatch-dashboard.html?caseId="+encodeURIComponent(savedCaseId)+"&recordwatch=success&session_id={CHECKOUT_SESSION_ID}",
      cancel_url:base+"/recordwatch-dashboard.html?caseId="+encodeURIComponent(savedCaseId)+"&recordwatch=cancelled",
      line_items:[{price:priceId,quantity:1}],metadata,
      payment_intent_data:{metadata}
    };
    if(current?.stripe_customer_id)checkout.customer=current.stripe_customer_id;
    else checkout.customer_email=user.email||undefined;
    const bucket=Math.floor(Date.now()/300000);
    const generation=lifetimePurchaseGeneration(current,savedCaseId);
    const idempotencyKey=createHash("sha256").update(
      "recordwatch-lifetime:"+user.id+":"+savedCaseId+":"+generation+":"+bucket
    ).digest("hex");
    const session=await recordwatchStripe.checkout.sessions.create(checkout,{idempotencyKey});
    if(!session.url||!session.id)return res.status(502).json({ok:false,error:"Stripe did not create a checkout link."});
    return res.json({ok:true,url:session.url,sessionId:session.id});
  }catch(error){
    console.warn("RecordWatch lifetime checkout unavailable",error?.type||error?.name||"unknown");
    // A Stripe/provider exception is not evidence of a bad saved case.
    // Keep underlying provider errors private and do not claim a charge.
    return res.status(503).json({ok:false,error:
      "Secure Stripe checkout is temporarily unavailable. No charge was created. Please try again or contact support."});
  }
});

app.post("/api/recordwatch/verify-checkout", async (req, res) => {
  try {
    const user=await recordwatchAuthToken(req,res);
    if(!user)return;
    if(!await recordwatchBillingMigrationVerified())
      return res.status(503).json({ok:false,error:"Lifetime database migration is not applied."});
    const caseId=safe(req.body?.saved_case_id||req.body?.case_id);
    const sessionId=safe(req.body?.session_id||req.body?.sessionId);
    const session=await verifiedRecordwatchLifetimeSession(sessionId,user.id,caseId);
    const result=await upsertRecordwatchLifetimeCase(session);
    const matchingPayment=result.stripe_checkout_session_id===session.id && lifetimeCaseEntitled(result,caseId);
    const ledgerEntry=matchingPayment
      ? await createRecordwatchLedgerEntryFromSession(user.id,session,"lifetime_case") : null;
    if(matchingPayment)await recordAffiliateCommission(session,"recordwatch_lifetime",user.id,RECORDWATCH_LIFETIME_CENTS);
    return res.json({ok:true,subscription:lifetimeAsSubscription(result),
      premium:lifetimeCaseEntitled(result,caseId),ledgerEntry,duplicate:ledgerEntry?.duplicate===true});
  }catch(error){
    console.warn("RecordWatch lifetime verification unavailable",error?.type||error?.name||"unknown");
    return res.status(error.status||503).json({ok:false,error:"Payment verification is unavailable. Do not repurchase; please retry verification."});
  }
});

app.get("/api/recordwatch/subscription", async (req, res) => {
  try {
    const user=await recordwatchAuthToken(req,res);
    if(!user)return;
    const caseId=safe(req.query?.saved_case_id||req.query?.case_id);
    if(caseId && !isUuid(caseId))return res.status(400).json({ok:false,error:"Valid saved case required."});
    const lifetime=caseId ? await getRecordwatchLifetimeCase(user.id,caseId) : null;
    const legacy=await getActiveRecordwatchSubscription(user.id);
    const subscription=lifetimeCaseEntitled(lifetime,caseId)
      ? lifetimeAsSubscription(lifetime) : legacy;
    res.setHeader("Cache-Control","no-store, private");
    return res.json({ok:true,premium:Boolean(subscription),subscription:subscription||null,
      plan:subscription?.plan||"free",status:subscription?.status||"free",
      saved_case_id:caseId||null,current_period_end:subscription?.current_period_end||null,
      can_purchase:Boolean(caseId&&!subscription),
      previous_purchase_status:lifetime &&
        ["refunded","disputed"].includes(lifetime.status)?lifetime.status:null});
  }catch{
    return res.status(503).json({ok:false,error:"RecordWatch billing status is temporarily unavailable."});
  }
});

// Stripe Customer Portal handles payment-method changes, invoices and cancellation.
app.post("/api/recordwatch/billing-portal", async (req, res) => {
  try {
    const user=await recordwatchAuthToken(req,res);
    if(!user)return;
    if(!recordwatchStripe)return res.status(503).json({ok:false,error:"Stripe billing is not configured."});
    const current=await getRecordwatchBillingRow(user.id);
    if(!current?.stripe_customer_id||!current?.stripe_subscription_id)
      return res.status(404).json({ok:false,error:"No RecordWatch billing account was found."});
    const session=await recordwatchStripe.billingPortal.sessions.create({
      customer:current.stripe_customer_id,
      return_url:getBaseUrl(req)+"/recordwatch-dashboard.html"
    });
    return res.json({ok:true,url:session.url});
  }catch(error){
    console.warn("RecordWatch billing portal unavailable",error?.type||error?.name||"unknown");
    return res.status(503).json({ok:false,error:"Unable to open the secure billing portal."});
  }
});

app.post("/api/recordwatch/cancel", async (req, res) => {
  try {
    const user=await recordwatchAuthToken(req,res);
    if(!user)return;
    if(!recordwatchStripe)return res.status(503).json({ok:false,error:"Stripe billing is not configured."});
    const current=await getActiveRecordwatchSubscription(user.id);
    if(!current?.stripe_subscription_id)
      return res.status(404).json({ok:false,error:"No active Premium subscription found."});
    const updated=await recordwatchStripe.subscriptions.update(current.stripe_subscription_id,{cancel_at_period_end:true});
    const subscription=await syncVerifiedRecordwatchStripeSubscription(updated);
    return res.json({ok:true,subscription});
  }catch(error){
    return res.status(503).json({ok:false,error:"Could not cancel the subscription at Stripe. No change has been confirmed."});
  }
});

// Alert delivery is never enabled merely because Stripe Premium is active.
// The operator applies the opt-in migration, verifies each provider and
// schedules an authenticated daily job before setting LIVE_ENABLED=true.
async function recordwatchAlertMigrationReady(){
  if(!packetDatabaseReady())return false;
  try{
    const rows=await supabaseRest("recordwatch_alert_migration_receipts",{
      query:"?id=eq.20261108040000_recordwatch_premium_delivery&select=id&limit=1"
    });
    return Array.isArray(rows)&&rows.length===1;
  }catch{return false;}
}
function alertsLiveReady(r,db){
  return Boolean(r.enabled && db && (r.email_ready||r.sms_ready));
}
// Separate receipt prevents new alert kinds being used until the schema is
// deployed and verified. Existing eligibility reminders continue unaffected.
async function recordwatchSupplementalMigrationReady(){
  if(!packetDatabaseReady())return false;
  try {
    const rows=await supabaseRest("recordwatch_alert_migration_receipts",{
      query:"?id=eq.20261115010000_recordwatch_supplemental_alerts&select=id&limit=1"
    });
    return Array.isArray(rows)&&rows.length===1;
  } catch {return false;}
}
app.get("/api/recordwatch/alerts/readiness",async(req,res)=>{
  const providers=providerReadiness(process.env);
  const migration_verified=await recordwatchAlertMigrationReady();
  res.setHeader("Cache-Control","no-store");
  return res.json({...providers,migration_verified,
    ready:alertsLiveReady(providers,migration_verified),
    supplemental_schedule_ready:await recordwatchSupplementalMigrationReady(),
    daily_scheduler_configured:Boolean((process.env.RECORDWATCH_ALERTS_SCHEDULER_KEY||"").length>=32),
    preview_only:!alertsLiveReady(providers,migration_verified)});
});
async function alertRecipientEmail(userId){
  const config=supabaseRestConfig();
  if(!config||!process.env.SUPABASE_SERVICE_ROLE_KEY)return "";
  const response=await fetch(config.url+"/auth/v1/admin/users/"+encodeURIComponent(userId),{
    headers:{apikey:process.env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization:"Bearer "+process.env.SUPABASE_SERVICE_ROLE_KEY},
    signal:AbortSignal.timeout(12000)
  });
  if(!response.ok)throw new Error("Recipient's authenticated email unavailable");
  const json=await response.json();
  return json.email_confirmed_at && validAlertEmail(json.email)?json.email:"";
}
async function verifyPremiumAlertPayment(row){
  if(!recordwatchStripe||!row||row.status!=="active"||row.revoked_at)return false;
  try{
    const intent=await recordwatchStripe.paymentIntents.retrieve(
      row.stripe_payment_intent_id,{expand:["latest_charge"]});
    const charge=typeof intent.latest_charge==="string"
      ?await recordwatchStripe.charges.retrieve(intent.latest_charge):intent.latest_charge;
    return intent.status==="succeeded" && intent.currency==="usd" &&
      intent.amount_received===RECORDWATCH_LIFETIME_CENTS &&
      !charge?.refunded && !charge?.disputed && Number(charge?.amount_refunded||0)===0 &&
      intent.metadata?.product==="premium_recordwatch_lifetime" &&
      intent.metadata?.user_id===row.user_id &&
      intent.metadata?.saved_case_id===row.saved_case_id;
  }catch(error){
    console.warn("RecordWatch alert payment verification unavailable",error?.type||error?.name||"unknown");
    return false;
  }
}
async function sendCasePremiumAlert({userId,caseId,kind,date,channel,today,sourceEventKey=null,reminderOn=today}){
  const r=providerReadiness(process.env);
  if(!(await recordwatchAlertMigrationReady())||
    !(channel==="email"?r.email_ready:r.sms_ready))return {status:"provider_unavailable"};
  const [lifetime,preferences]=await Promise.all([
    getRecordwatchLifetimeCase(userId,caseId),
    supabaseRest("recordwatch_notification_preferences",{query:"?user_id=eq."+
      encodeURIComponent(userId)+"&saved_case_id=eq."+encodeURIComponent(caseId)+"&limit=1"})
  ]);
  const prefs=Array.isArray(preferences)?preferences[0]||null:null;
  if(!alertKindEnabled(kind,prefs)) return {status:"category_disabled"};
  if(kind==="court_status_update" && !sourceEventKey)return {status:"unverified_court_event"};
  const suppressed=channel==="sms" && prefs?.phone_number
    ?await supabaseRest("recordwatch_sms_suppressions",{
      query:"?phone_number=eq."+encodeURIComponent(prefs.phone_number)+"&limit=1"
    }):[];
  if(!isPremiumAlertAllowed({lifetime,caseId,prefs,channel,
      phoneSuppressed:Array.isArray(suppressed)&&suppressed.length>0}))
    return {status:"not_consented_or_not_paid"};
  if(!await verifyPremiumAlertPayment(lifetime))return {status:"payment_not_verified"};
  const recipient=channel==="email"
    ? (prefs?.notification_email
       ? (prefs.notification_email_verified_at?prefs.notification_email:"")
       : await alertRecipientEmail(userId))
    : prefs.phone_number;
  if(!(channel==="email"?validAlertEmail(recipient):validSmsPhone(recipient)))
    return {status:"recipient_unverified"};
  const reservation=await supabaseRest("recordwatch_alert_deliveries",{
    method:"POST",
    query:"?on_conflict=saved_case_id,kind,channel,eligibility_date,reminder_on,source_event_key",
    prefer:"resolution=ignore-duplicates,return=representation",
    body:{user_id:userId,saved_case_id:caseId,kind,channel,
      eligibility_date:date,reminder_on:reminderOn,
      source_event_key:sourceEventKey||"",
      provider:channel==="email"?"resend":"twilio",status:"reserved"}
  });
  const entry=Array.isArray(reservation)?reservation[0]:null;
  if(!entry)return {status:"already_reserved"};
  try{
    const text=neutralAlertContent(kind,channel);
    const receipt=channel==="email"
      ?await sendPremiumEmail({to:recipient,subject:text.subject,message:text.message})
      :await sendPremiumSms({to:recipient,message:text.message});
    await supabaseRest("recordwatch_alert_deliveries",{
      method:"PATCH",query:"?id=eq."+encodeURIComponent(entry.id),
      body:{status:"provider_accepted",provider_message_id:receipt.id,
        updated_at:new Date().toISOString()}
    });
    return {status:"provider_accepted"};
  }catch(error){
    // Do not auto-retry ambiguous provider results: they can send duplicates.
    await supabaseRest("recordwatch_alert_deliveries",{
      method:"PATCH",query:"?id=eq."+encodeURIComponent(entry.id),
      body:{status:"failed_review",updated_at:new Date().toISOString()}
    }).catch(()=>{});
    console.warn("Premium message needs delivery review",error?.name||"unknown");
    return {status:"failed_review"};
  }
}
async function runPaidRecordwatchAlerts(){
  const providers=providerReadiness(process.env);
  if(!alertsLiveReady(providers,await recordwatchAlertMigrationReady()))
    throw new Error("Premium alerts not activated");
  const supplementalReady=await recordwatchSupplementalMigrationReady();
  const now=new Date().toISOString(),today=now.slice(0,10);
  const paidCases=await supabaseRest("recordwatch_lifetime_cases",{
    query:"?status=eq.active&revoked_at=is.null&select=user_id,saved_case_id,status,revoked_at,amount_cents,currency,stripe_checkout_session_id,stripe_payment_intent_id&limit=1000"
  });
  const totals={cases_checked:0,provider_accepted:0,already_reserved:0,skipped:0,
    failed_review:0,more_cases_possible:paidCases.length===1000,
    eligibility_events:0,packet_events:0,court_events:0};
  async function dispatch(kind,caseRow,eventDate,sourceEventKey=null,reminderOn=today){
    for(const channel of ["email","sms"]){
      const outcome=await sendCasePremiumAlert({
        userId:caseRow.user_id,caseId:caseRow.id,
        kind,date:eventDate,channel,today,sourceEventKey,reminderOn
      });
      if(outcome.status==="provider_accepted")totals.provider_accepted++;
      else if(outcome.status==="already_reserved")totals.already_reserved++;
      else if(outcome.status==="failed_review")totals.failed_review++;
      else totals.skipped++;
    }
  }
  for(const entitlement of paidCases){
    totals.cases_checked++;
    // Deleted, archived and paused cases NEVER send. No browser state is read.
    const caseRows=await supabaseRest("saved_cases",{
      query:"?id=eq."+encodeURIComponent(entitlement.saved_case_id)+
        "&user_id=eq."+encodeURIComponent(entitlement.user_id)+
        "&deleted_at=is.null&archived_at=is.null&recordwatch_paused_at=is.null&limit=1"
    });
    const savedCase=Array.isArray(caseRows)?caseRows[0]:null;
    if(!savedCase){totals.skipped++;continue;}
    const reminder=reminderForDate(savedCase.eligibility_date,today);
    if(reminder){
      totals.eligibility_events++;
      await dispatch(reminder.kind,savedCase,String(savedCase.eligibility_date).slice(0,10));
    }
    if(!supplementalReady)continue;
    for(const followup of packetFollowupsForCase(savedCase,today)){
      totals.packet_events++;
      await dispatch(followup.kind,savedCase,followup.date);
    }
    // These events must be inserted by the independently authorized,
    // evidence-backed operator or a future verified court integration.
    // Customer-entered case notes cannot enter this private event table.
    const courtEvents=await supabaseRest("recordwatch_verified_court_events",{
      query:"?user_id=eq."+encodeURIComponent(entitlement.user_id)+
        "&saved_case_id=eq."+encodeURIComponent(entitlement.saved_case_id)+
        "&verified_at=gte."+encodeURIComponent(new Date(Date.now()-8*86400000).toISOString())+
        "&order=verified_at.asc&limit=50"
    });
    for(const event of Array.isArray(courtEvents)?courtEvents:[]){
      if(!recentVerifiedCourtEvent(event,today))continue;
      totals.court_events++;
      await dispatch("court_status_update",savedCase,event.occurred_on,event.event_key,
        String(event.verified_at).slice(0,10));
    }
  }
  return totals;
}
app.post("/api/operator/recordwatch/run-alerts",async(req,res)=>{
  // Secret Manager preserves trailing newlines from CLI input; normalize once before comparing.
  const expected=(process.env.RECORDWATCH_ALERTS_SCHEDULER_KEY||"").trim();
  const supplied=req.get("x-recordwatch-alerts-key")||"";
  const a=Buffer.from(expected),b=Buffer.from(supplied);
  if(expected.length<32||a.length!==b.length||!timingSafeEqual(a,b))
    return res.status(403).json({ok:false,error:"Authorized alert scheduler only."});
  if(!await recordwatchAlertMigrationReady())
    return res.status(503).json({ok:false,error:"Premium alert migration is not verified."});
  if(!providerReadiness(process.env).enabled)
    return res.status(503).json({ok:false,error:"Premium alert dispatch is disabled."});
  try{
    const result=await runPaidRecordwatchAlerts();
    return res.json({ok:true,...result});
  }catch(error){
    console.warn("RecordWatch premium alert scheduler failure",error?.name||"unknown");
    return res.status(503).json({ok:false,error:"Alert run requires operator review."});
  }
});

// Only an independently reviewed court record can enter the automatic
// notification pipeline. This endpoint never sends messages synchronously.
app.post("/api/operator/recordwatch/verified-court-event",async(req,res)=>{
  if(!requireOperationsKey(req,res))return;
  if(!await recordwatchSupplementalMigrationReady())
    return res.status(503).json({ok:false,error:"Verified court event storage is not ready."});
  const userId=safe(req.body?.user_id),caseId=safe(req.body?.saved_case_id);
  const eventKey=safe(req.body?.event_key),status=safe(req.body?.court_status).toUpperCase();
  const occurredOn=safe(req.body?.occurred_on),evidenceUrl=safe(req.body?.evidence_url);
  if(!isUuid(userId)||!isUuid(caseId)||
     !/^[a-zA-Z0-9_:.-]{8,160}$/.test(eventKey)||
     !COURT_STATUS_VALUES.includes(status)||
     !/^\d{4}-\d{2}-\d{2}$/.test(occurredOn)||
     !Number.isFinite(Date.parse(occurredOn+"T00:00:00Z"))||
     Date.parse(occurredOn+"T00:00:00Z")>Date.now()||
     Date.now()-Date.parse(occurredOn+"T00:00:00Z")>365*86400000)
    return res.status(400).json({ok:false,error:"A valid verified court event is required."});
  let evidence;
  try{
    evidence=new URL(evidenceUrl);
    const host=evidence.hostname.toLowerCase();
    const approved=(process.env.RECORDWATCH_APPROVED_COURT_HOSTS||"").split(",")
      .map(x=>x.trim().toLowerCase()).filter(Boolean);
    if(evidence.protocol!=="https:"||evidence.username||evidence.password||
       evidenceUrl.length>2000||!(host.endsWith(".gov")||host.endsWith(".us")||
       approved.includes(host)))throw Error("Unsupported court evidence host");
  }catch{return res.status(400).json({ok:false,error:"Independent official court evidence URL required."});}
  try{
    await getSavedCaseReviewFacts(userId,caseId);
    const rows=await supabaseRest("recordwatch_verified_court_events",{
      method:"POST",query:"?on_conflict=saved_case_id,event_key",
      prefer:"resolution=ignore-duplicates,return=representation",
      body:{user_id:userId,saved_case_id:caseId,event_key:eventKey,
        court_status:status,occurred_on:occurredOn,
        verified_source:"operator_verified",evidence_url:evidence.toString()}
    });
    return res.json({ok:true,recorded:Array.isArray(rows)&&rows.length===1,
      note:"Verified event queued for the consent-gated daily Premium scheduler; no message sent by this request."});
  }catch(error){
    console.warn("Verified court event acceptance failed",error?.name||"unknown");
    return res.status(503).json({ok:false,error:"Verified court event could not be recorded."});
  }
});

// Account-owner-initiated delivery test. Uses only their verified account
// email or expressly consented phone; never accepts arbitrary destinations.
app.post("/api/recordwatch/alerts/test",async(req,res)=>{
  const user=await requireApiUser(req,res);
  if(!user)return;
  const caseId=safe(req.body?.case_id);
  const channel=safe(req.body?.channel);
  if(!isUuid(caseId)||!["email","sms"].includes(channel))
    return res.status(400).json({ok:false,error:"Select a saved case and email or SMS."});
  const config=providerReadiness(process.env);
  if(!await recordwatchAlertMigrationReady()||
     !(channel==="email"?config.email_ready:config.sms_ready))
    return res.status(503).json({ok:false,
      error:"This alert provider is not approved and activated yet."});
  try{
    const owner=await supabaseRest("saved_cases",{query:"?id=eq."+
      encodeURIComponent(caseId)+"&user_id=eq."+encodeURIComponent(user.id)+
      "&select=id,eligibility_date&limit=1"});
    if(!Array.isArray(owner)||!owner[0])
      return res.status(404).json({ok:false,error:"Saved case not found."});
    const today=new Date().toISOString().slice(0,10);
    const date=String(owner[0].eligibility_date||today).slice(0,10);
    const result=await sendCasePremiumAlert({userId:user.id,caseId,
      kind:"test",date,channel,today});
    res.setHeader("Cache-Control","no-store, private");
    return res.status(result.status==="provider_accepted"?200:409)
      .json({ok:result.status==="provider_accepted",
        status:result.status,message:result.status==="provider_accepted"
          ?"Provider accepted a test message. Check the destination; this is not confirmed delivery."
          :"No message was sent. Confirm paid case, consent and provider status."});
  }catch(error){
    console.warn("Premium test alert unavailable",error?.name||"unknown");
    return res.status(503).json({ok:false,error:"Test delivery could not be verified."});
  }
});

app.get("/api/recordwatch/premium-preferences", async (req, res) => {
  try {
    const user = await recordwatchAuthToken(req, res);
    if (!user) return;
    const preferences = await getRecordwatchPreferences(user.id,safe(req.query?.saved_case_id));
    res.setHeader("Cache-Control","no-store, private");
    res.json({ ok: true, preferences:publicRecordwatchPreferences(preferences) });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.post("/api/recordwatch/premium-preferences", async (req, res) => {
  try {
    const user = await recordwatchAuthToken(req, res);
    if (!user) return;
    const caseId=safe(req.body?.saved_case_id||req.body?.savedCaseId);
    if(caseId && !isUuid(caseId))return res.status(400).json({ok:false,error:"Valid saved case is required."});
    const preferences = await saveRecordwatchPreferences(user.id, req.body || {});
    res.setHeader("Cache-Control","no-store, private");
    res.json({ ok: true, preferences });
  } catch (error) {
    res.status(error?.status||503).json({ ok: false, error: error.message });
  }
});

// Verify possession of a separate notification inbox. Requires signed-in
// ownership and a Stripe-verified active Premium case, not a URL alone.
app.post("/api/recordwatch/verify-notification-email",async(req,res)=>{
  const user=await recordwatchAuthToken(req,res);
  if(!user)return;
  const caseId=safe(req.body?.saved_case_id),token=safe(req.body?.token);
  if(!isUuid(caseId)||!(/^[0-9a-f]{64}$/i).test(token))
    return res.status(400).json({ok:false,error:"Invalid verification request."});
  try{
    const paid=await getRecordwatchLifetimeCase(user.id,caseId);
    if(!lifetimeCaseEntitled(paid,caseId))
      return res.status(403).json({ok:false,error:"Paid RecordWatch Premium is required."});
    const preferences=await getRecordwatchPreferences(user.id,caseId);
    const digest=createHash("sha256").update(token).digest("hex");
    const a=Buffer.from(preferences?.notification_email_token_sha256||"","hex");
    const b=Buffer.from(digest,"hex");
    if(!preferences?.email_enabled || !validAlertEmail(preferences?.notification_email) ||
       !preferences?.notification_email_token_expires_at ||
       Date.now()>Date.parse(preferences.notification_email_token_expires_at) ||
       a.length!==32 || b.length!==32 || !timingSafeEqual(a,b))
      return res.status(400).json({ok:false,error:"Verification link is invalid or expired."});
    const updated=await supabaseRest("recordwatch_notification_preferences",{
      method:"PATCH",query:"?id=eq."+encodeURIComponent(preferences.id)+
        "&user_id=eq."+encodeURIComponent(user.id),prefer:"return=representation",
      body:{notification_email_verified_at:new Date().toISOString(),
        notification_email_token_sha256:null,
        notification_email_token_expires_at:null,
        updated_at:new Date().toISOString()}
    });
    if(!Array.isArray(updated)||!updated[0])throw new Error("Verification update unavailable");
    res.setHeader("Cache-Control","no-store, private");
    return res.json({ok:true,verified:true});
  }catch(error){
    console.warn("RecordWatch verification unavailable",error?.name||"unknown");
    return res.status(503).json({ok:false,error:"Email verification is temporarily unavailable."});
  }
});

// Twilio's inbound opt-out webhooks MUST be signed. The public endpoint cannot
// let arbitrary callers disable someone's SMS alerts.
app.post("/api/recordwatch/inbound-sms",
  express.urlencoded({extended:false,limit:"16kb"}),async(req,res)=>{
  const token=process.env.TWILIO_AUTH_TOKEN||"";
  const canonical=process.env.TWILIO_WEBHOOK_URL||
    "https://recordpathai.com/api/recordwatch/inbound-sms";
  const signature=req.get("X-Twilio-Signature")||"";
  if(!token||!validTwilioWebhookSignature({
    url:canonical,params:req.body,signature,authToken:token
  }))return res.status(403).json({ok:false,error:"Invalid provider signature."});
  const payload=req.body||{};
  if(payload.AccountSid!==process.env.TWILIO_ACCOUNT_SID)
    return res.status(403).json({ok:false,error:"Wrong provider account."});
  const phone=canonicalSmsPhone(payload.From);
  const body=safe(payload.Body).trim().toUpperCase();
  // When Messaging Service Advanced Opt-Out is enabled Twilio may pass
  // OptOutType=STOP/START independently of the literal Body text.
  const optOutType=safe(payload.OptOutType).trim().toUpperCase();
  const isStop=STOP_WORDS.has(body)||optOutType==="STOP";
  const isStart=!isStop && (body==="START"||body==="UNSTOP"||optOutType==="START");
  if(!phone || (!isStop && !isStart))
    return res.status(200).type("text/xml").send("<Response/>");
  if(!packetDatabaseReady())return res.status(503).send("Messaging preference database unavailable.");
  const now=new Date().toISOString();
  try{
    if(isStop){
      await supabaseRest("recordwatch_sms_suppressions",{
        method:"POST",query:"?on_conflict=phone_number",
        prefer:"resolution=merge-duplicates,return=representation",
        body:{phone_number:phone,opted_out_at:now,source:"twilio_signed_stop"}
      });
      await supabaseRest("recordwatch_notification_preferences",{
        method:"PATCH",query:"?phone_number=eq."+encodeURIComponent(phone),
        body:{sms_enabled:false,sms_opted_out_at:now,sms_consent_at:null,updated_at:now}
      });
    }else{
      // Replying START removes the global provider-level block. Preferences
      // remain OFF until the customer actively reconsents on the dashboard.
      await supabaseRest("recordwatch_sms_suppressions",{
        method:"DELETE",query:"?phone_number=eq."+encodeURIComponent(phone)
      });
      await supabaseRest("recordwatch_notification_preferences",{
        method:"PATCH",query:"?phone_number=eq."+encodeURIComponent(phone),
        body:{sms_enabled:false,sms_opted_out_at:null,sms_consent_at:null,updated_at:now}
      });
    }
    // Professional recipients use the same signed STOP/START suppression.
    // START removes the provider block, never re-enables consent.
    if(process.env.RECORDPATH_PROFESSIONAL_ALERTS_ENABLED==="true"){
      await supabaseRest("professional_mail_alert_preferences",{
        method:"PATCH",query:"?phone=eq."+encodeURIComponent(phone),
        body:{sms_enabled:false,updated_at:now}
      });
    }
    for(const pref of recordwatchMemory.preferences){
      if(canonicalSmsPhone(pref.phone_number||pref.notification_phone)===phone){
        pref.sms_enabled=false;pref.sms_consent_at=null;
        pref.sms_opted_out_at=isStop?now:null;
      }
    }
    return res.status(200).type("text/xml").send("<Response/>");
  }catch(error){
    console.warn("Signed Twilio opt-out persistence unavailable",error?.name||"unknown");
    return res.status(503).send("Preference update could not be confirmed.");
  }
});

app.post("/api/recordwatch/subscribe", async (req, res) => {
  const authorizedUser = await requireApiUser(req, res);
  if (!authorizedUser) return;
  if (req.method === "GET") req.query.user_id = authorizedUser.id;
  else req.body = { ...(req.body || {}), user_id: authorizedUser.id, userId: authorizedUser.id };
  try {
    const subscription = upsertRecordwatchSubscription(req.body || {});
    let event = null;
    if ((req.body || {}).eligibility_date || (req.body || {}).eligibilityDate) event = upsertRecordwatchEvent(Object.assign({}, req.body, { user_id: subscription.user_id, case_id: subscription.case_id }));
    res.json({ ok: true, persistence: supabaseRestConfig() ? "supabase" : "memory", subscription, event });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.get("/api/recordwatch/subscriptions", async (req, res) => {
  const authorizedUser = await requireApiUser(req, res);
  if (!authorizedUser) return;
  if (req.method === "GET") req.query.user_id = authorizedUser.id;
  else req.body = { ...(req.body || {}), user_id: authorizedUser.id, userId: authorizedUser.id };
  const userId = safe(req.query.user_id || req.query.userId);
  if (!userId) return res.status(400).json({ ok: false, error: "user_id is required" });
  const supabaseRows = await fetchRecordwatchRows("recordwatch_subscriptions", userId);
  if(!supabaseRows)return res.status(503).json({ok:false,error:"Supabase RecordWatch subscriptions are unavailable; no cached values were substituted."});
  res.json({ok:true,source:"supabase",subscriptions:supabaseRows});
});

app.post("/api/recordwatch/eligibility-event", async (req, res) => {
  const authorizedUser = await requireApiUser(req, res);
  if (!authorizedUser) return;
  if (req.method === "GET") req.query.user_id = authorizedUser.id;
  else req.body = { ...(req.body || {}), user_id: authorizedUser.id, userId: authorizedUser.id };
  try {
    const event = upsertRecordwatchEvent(req.body || {});
    res.json({ ok: true, persistence: supabaseRestConfig() ? "supabase" : "memory", event });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.get("/api/recordwatch/events", async (req, res) => {
  const authorizedUser = await requireApiUser(req, res);
  if (!authorizedUser) return;
  if (req.method === "GET") req.query.user_id = authorizedUser.id;
  else req.body = { ...(req.body || {}), user_id: authorizedUser.id, userId: authorizedUser.id };
  const userId = safe(req.query.user_id || req.query.userId);
  if (!userId) return res.status(400).json({ ok: false, error: "user_id is required" });
  const supabaseRows = await fetchRecordwatchRows("recordwatch_eligibility_events", userId);
  if(!supabaseRows)return res.status(503).json({ok:false,error:"Supabase RecordWatch events are unavailable; no cached values were substituted."});
  res.json({ok:true,source:"supabase",events:supabaseRows});
});

app.get("/api/recordwatch/notifications", async (req, res) => {
  const authorizedUser = await requireApiUser(req, res);
  if (!authorizedUser) return;
  if (req.method === "GET") req.query.user_id = authorizedUser.id;
  else req.body = { ...(req.body || {}), user_id: authorizedUser.id, userId: authorizedUser.id };
  const userId = safe(req.query.user_id || req.query.userId);
  if (!userId) return res.status(400).json({ ok: false, error: "user_id is required" });
  const supabaseRows = await fetchRecordwatchRows("recordwatch_notifications", userId);
  if(!supabaseRows)return res.status(503).json({ok:false,error:"Supabase RecordWatch notifications are unavailable; no cached values were substituted."});
  res.json({ok:true,source:"supabase",notifications:supabaseRows});
});

app.get("/api/recordwatch/preferences", async (req, res) => {
  const authorizedUser = await requireApiUser(req, res);
  if (!authorizedUser) return;
  if (req.method === "GET") req.query.user_id = authorizedUser.id;
  else req.body = { ...(req.body || {}), user_id: authorizedUser.id, userId: authorizedUser.id };
  const userId = safe(req.query.user_id || req.query.userId);
  if (!userId) return res.status(400).json({ ok: false, error: "user_id is required" });
  const supabaseRows = await fetchRecordwatchRows("user_notification_preferences", userId);
  if(!supabaseRows)return res.status(503).json({ok:false,error:"Supabase RecordWatch preferences unavailable; browser or memory data is not a fallback."});
  res.json({ok:true,source:"supabase",preferences:supabaseRows[0]||{}});
});

app.post("/api/recordwatch/preferences", async (req, res) => {
  const authorizedUser = await requireApiUser(req, res);
  if (!authorizedUser) return;
  if (req.method === "GET") req.query.user_id = authorizedUser.id;
  else req.body = { ...(req.body || {}), user_id: authorizedUser.id, userId: authorizedUser.id };
  try {
    const preferences = upsertMemoryPreferences(req.body || {});
    await persistRecordwatchRow("user_notification_preferences", preferences, "user_id");
    res.json({ ok: true, persistence: supabaseRestConfig() ? "supabase" : "memory", preferences });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.post("/api/recordwatch/court-status", async (req, res) => {
  const authorizedUser = await requireApiUser(req, res);
  if (!authorizedUser) return;
  if (req.method === "GET") req.query.user_id = authorizedUser.id;
  else req.body = { ...(req.body || {}), user_id: authorizedUser.id, userId: authorizedUser.id };
  try {
    const payload = req.body || {};
    const status = normalizeRecordwatchStatus(payload.status);
    if (!COURT_STATUS_VALUES.includes(status)) return res.status(400).json({ ok: false, error: "Unsupported court status" });
    const userId = safe(payload.user_id || payload.userId, "demo-user");
    const caseId = safe(payload.case_id || payload.caseId, "demo-case");
    // Browser users cannot label their own status as an official court event.
    const source = "manual";
    const previous = recordwatchMemory.courtStatuses.get(`${userId}:${caseId}`);
    recordwatchMemory.courtStatuses.set(`${userId}:${caseId}`, status);
    const subscription = recordwatchMemory.subscriptions.find((item) => item.user_id === userId && item.case_id === caseId && item.status === "active") || {
      user_id: userId,
      case_id: caseId,
      notification_email: payload.notification_email,
      notification_phone: payload.notification_phone,
      notify_email: true,
      notify_sms: false,
      plan_type: "free",
      premium_active: false
    };
    const type = COURT_STATUS_NOTIFICATION_TYPES[status];
    const notifications = await createRecordwatchNotification(subscription, type, {
      status,
      note: payload.note,
      court_id: payload.court_id || payload.courtId,
      hearing_date: payload.hearing_date || payload.hearingDate,
      source,
      admin_override: false,
      notification_date: `${caseId}:${status}:${recordwatchDateOnly(new Date())}`
    });
    res.json({ ok: true, previous_status: previous || null, status, source, notifications });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.post("/api/recordwatch/run-daily", async (req, res) => {
  if(process.env.RECORDWATCH_ALERTS_LIVE_ENABLED==="true")
    return res.status(409).json({ok:false,error:"Legacy demo scheduler is disabled for live alerts."});
  if (!isAdminRequest(req)) return res.status(403).json({ ok: false, error: "Admin access required" });
  try {
    res.json({ ok: true, result: await runRecordwatchDailyJob() });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.get("/api/recordwatch/admin-summary", async (req, res) => {
  if (!isAdminRequest(req)) return res.status(403).json({ ok: false, error: "Admin access required" });
  res.json({ ok: true, summary: await recordwatchAdminSummary() });
});

app.post("/api/create-checkout-session", async (req, res) => {
  try {
    const checkoutUser = await requireApiUser(req, res);
    if (!checkoutUser) return;
    if (!stripe) {
      return res.status(503).json({ error: "Stripe checkout is not configured" });
    }

    const {
      amount = 5000,
      currency = "usd",
      productType = "record-sealing-packet",
      applicant = {},
      caseInfo = {},
      eligibility = {},
      recordwatchAddon = false,
      successUrl,
      cancelUrl
    } = req.body || {};

    try { assertFixedPacketAmount(amount, currency); }
    catch (error) { return res.status(400).json({ error: error.message }); }
    const numericAmount = PACKET_PRICE_CENTS;
    // The applicant's browser may suggest a fee category, but never approve
    // a court-fee remittance, eligibility, or a mailing instruction.
    let quote = quotePacketPricing({
      state: caseInfo.caseState || caseInfo.state,
      county: caseInfo.county,
      courtType: caseInfo.courtType || caseInfo.court_type,
      formType: caseInfo.formType || caseInfo.form_type
    });
    // Server-owned case, reviewer release and fee are checked after UUID validation.
    // Browser claims of eligibility or fee cannot authorize a Stripe charge.

    const baseUrl = getBaseUrl(req);

    let finalSuccessUrl, finalCancelUrl;
    try {
      const rawSuccessUrl = safeCheckoutRedirect(successUrl, baseUrl, "/payment-success.html");
      finalSuccessUrl = rawSuccessUrl.includes("session_id=") ? rawSuccessUrl : `${rawSuccessUrl}${rawSuccessUrl.includes("?") ? "&" : "?"}session_id={CHECKOUT_SESSION_ID}`;
      finalCancelUrl = safeCheckoutRedirect(cancelUrl, baseUrl, "/packet.html?payment=cancelled");
    } catch (error) { return res.status(400).json({ error: error.message }); }
    const savedCaseId = safe((req.body || {}).saved_case_id || (req.body || {}).savedCaseId || caseInfo.saved_case_id || caseInfo.savedCaseId);
    const checkoutCaseId = safe((req.body || {}).case_id || (req.body || {}).caseId || caseInfo.case_id || caseInfo.caseId || savedCaseId || caseInfo.caseNumber);
    if (!isUuid(savedCaseId)) {
      return res.status(400).json({ error: "Save your case to your account before checkout" });
    }
    const requestedFulfillment=req.body?.fulfillment_mode;
    const deliveryMode=requestedFulfillment==="electronic_email"?"electronic":requestedFulfillment==="digital_only"?"digital":"mail";
    const release=await packetReleaseStatus(checkoutUser.id,savedCaseId,deliveryMode);
    if(!release.ready){
      return res.status(409).json({
        error:"Packet checkout is pending verified case review and court-fee setup. No payment has been taken.",
        missing:release.missing,
        quote:release.quote||quote
      });
    }
    // Server-side mandatory customer preview acknowledgment. A browser flag,
    // client-supplied digest, or hidden checkout button cannot bypass this.
    let previewConfirmed=false;
    try{
      const source=await approvedPreviewForCase(checkoutUser.id,savedCaseId);
      previewConfirmed=(!release.signedPdfSha || release.signedPdfSha===source.signedPdfSha) &&
        release.caseFingerprint===source.caseSnapshotSha && await previewHasConfirmation(checkoutUser.id,savedCaseId,source);
      if(previewConfirmed)release.signedPdfSha=source.signedPdfSha;
    }
    catch{previewConfirmed=false;}
    if(!previewConfirmed){
      return res.status(409).json({ok:false,
        error:"Review and confirm the watermarked approved packet before payment. No charge was made."});
    }
    quote={...release.quote,canCollect:true};
    // A paid filing already held or sent for the same saved case must not be
    // charged again. A refund/dispute or failed mail needs support review first.
    const priorOrders=await supabaseRest("packet_fulfillment_jobs",{
      query:"?user_id=eq."+encodeURIComponent(checkoutUser.id)+
        "&case_id=eq."+encodeURIComponent(savedCaseId)+
        "&select=status&order=created_at.desc&limit=10"
    });
    if(Array.isArray(priorOrders) && priorOrders.some(order=>
      ["paid_hold","ready_for_dispatch","submitted_to_lob","manual_filing","delivered"].includes(order.status)))
      return res.status(409).json({ok:false,alreadyPurchased:true,
        error:"A verified packet payment already exists for this saved case. Open RecordWatch to check filing progress; do not pay again."});
    // Repeat clicks within the same 5-minute window reuse a single Stripe
    // Checkout Session with exactly matching metadata and redirect URLs.
    const checkoutBucket=Math.floor(Date.now()/300000);
    const checkoutKey=createHash("sha256").update([
      "packet-checkout",checkoutUser.id,savedCaseId,release.caseFingerprint,
      quote.totalCents,release.signedPdfSha,release.fulfillmentMode,finalSuccessUrl,finalCancelUrl,checkoutBucket
    ].join(":")).digest("hex");
    const internalOrderId="packet_"+checkoutKey.slice(0,24);
    const checkoutCaseNumber = safe((req.body || {}).case_number || (req.body || {}).caseNumber || caseInfo.case_number || caseInfo.caseNumber);
    const wantsRecordwatchAddon = recordwatchAddon === true || recordwatchAddon === "true" || (req.body || {}).recordwatch_addon === true || (req.body || {}).recordwatchAddon === true;
    if(wantsRecordwatchAddon)return res.status(400).json({error:"The 12-month RecordWatch add-on has been retired. Purchase $39 lifetime monitoring separately for your saved case."});
    const lineItems = [
      {
        quantity: 1,
        price_data: {
          currency: "usd",
          ...(release.fulfillmentMode==="lob_check"?{tax_behavior:"inclusive"}:{}),
          unit_amount: numericAmount,
          product_data: {
            name: "RecordPathAI Packet Preparation",
            ...(release.fulfillmentMode==="lob_check"?{tax_code:"txcd_20030000"}:{}),
            description: "Court-ready sealing / expungement packet preparation"
          }
        }
      }
    ];
    // Court fee is an earmarked pass-through line item, not preparation revenue.
    // The review-only Ohio guard above prevents collecting the $100 until the
    // actual filing and disbursement workflow is verified and approved.
    if (release.fulfillmentMode!=="digital_only"&&release.fulfillmentMode!=="electronic_email" && quote.courtFeeCents > 0 && quote.canCollect === true) {
      lineItems.push({
        quantity: 1,
        price_data: {
          currency: "usd",
          unit_amount: quote.courtFeeCents,
          tax_behavior:"inclusive",
          product_data: {
            name: "Court filing deposit",
            tax_code:"txcd_00000000",
            description: "Amount payable to filing court; separate from RecordPathAI preparation"
          }
        }
      });
    }
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      // Use Stripe-hosted Checkout defaults (compatible with current API versions).
      success_url: finalSuccessUrl,
      cancel_url: finalCancelUrl,
      client_reference_id: internalOrderId,
      customer_email: checkoutUser.email || undefined,
      line_items: lineItems,
      ...(release.fulfillmentMode==="lob_check"?{automatic_tax:{enabled:true}}:{}),
      metadata: {
        productType: "record-sealing-packet",
        orderId: internalOrderId,
        serviceFeeCents: String(PACKET_PRICE_CENTS),
        courtFeeCents: String(["digital_only","electronic_email"].includes(release.fulfillmentMode) ? 0 : (quote.canCollect && quote.courtFeeCents > 0 ? quote.courtFeeCents : 0)),
        courtProfileId:String(release.profileId||""),
        signedPdfSha:release.signedPdfSha,
        fulfillmentMode:String(release.fulfillmentMode||""),
        userId: checkoutUser.id,
        saved_case_id: isUuid(savedCaseId) ? savedCaseId : "",
        case_id: isUuid(checkoutCaseId) ? checkoutCaseId : ""
        // Do not send criminal charges, case numbers, dates or addresses to Stripe metadata.

      }
    },{idempotencyKey:checkoutKey});

    return res.json({
      url: session.url,
      sessionId: session.id,
      fulfillmentMode:release.fulfillmentMode,
      totalCents:quote.totalCents
    });
  } catch (error) {
    console.error("Stripe checkout error:", error);

    return res.status(500).json({
      error: error?.message || "Failed to create Stripe checkout session"
    });
  }
});

app.get("/api/find-packet", async (req, res) => {
  try {
    const court = normalizeCourtName(req.query.court);
    const state = normalizeCourtName(req.query.state || "Ohio");
    const type = normalizeCourtName(req.query.type || "sealing");

    if (!court) {
      return res.status(400).json({
        error: "Missing court"
      });
    }

    const shortcut = woodCountyShortcut(court);

    if (shortcut) {
      return res.json(shortcut);
    }

    const queries = buildSearchQueries(court, state, type);
    const allResults = [];

    for (const query of queries) {
      const results = await searchWeb(query);
      allResults.push(...results);
    }

    const deduped = [];
    const seen = new Set();

    for (const result of allResults) {
      if (!result.url || seen.has(result.url)) continue;

      seen.add(result.url);
      deduped.push(result);
    }

    const ranked = deduped
      .map((result) => ({
        ...result,
        _score: scoreResult(result, court)
      }))
      .sort((a, b) => b._score - a._score);

    const best = ranked[0];

    if (!best || best._score < 4) {
      return res.json({
        court,
        packetTitle: "",
        packetUrl: "",
        source: "",
        confidence: 0
      });
    }

    let source = "Official court source";

    try {
      source = new URL(best.url).hostname;
    } catch {}

    return res.json({
      court,
      packetTitle: best.title,
      packetUrl: best.url,
      source,
      confidence: Math.min(0.98, 0.5 + best._score / 20)
    });
  } catch (error) {
    console.error("Packet search error:", error);

    return res.status(500).json({
      error: error?.message || "Could not search for packet"
    });
  }
});

app.get("/api/fetch-pdf", async (req, res) => {
  try {
    const sourceUrl = await validateOfficialPdfSource(req.query.url);
    // Never follow redirects: an official domain might redirect to a private host.
    const pdfResponse = await fetch(sourceUrl, {
      redirect: "error",
      signal: AbortSignal.timeout(20000),
      headers: { Accept: "application/pdf" }
    });
    const pdf = await readBoundedPdfResponse(pdfResponse);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Disposition", "attachment; filename=\"official-court-form.pdf\"");
    return res.send(pdf);
  } catch (error) {
    console.warn("Court PDF proxy request denied:", error?.message || "unknown error");
    return res.status(400).json({
      ok: false,
      error: "Could not fetch this court PDF safely. Open the original official court link instead."
    });
  }
});

// API routes are registered first so the source-file firewall cannot block /api/*.
// Unknown API paths and sensitive directories still fall through to the protected static layer.
// Never expose server source, deployment configuration, tests or internal tooling as public files.
app.use((req, res, next) => {
  const pathname = decodeURIComponent(req.path).toLowerCase();
  const segments = pathname.split("/").filter(Boolean);
  const blockedDirs = new Set([".git", ".github", "node_modules", "supabase", "tools", "tests", "src", "api"]);
  const blockedFiles = new Set(["server.js", "package.json", "package-lock.json", ".env", ".gitignore"]);
  if (segments.some(s => s.startsWith(".") || blockedDirs.has(s)) ||
      segments.some(s => blockedFiles.has(s)) ||
      /\\.(?:js\\.map|ts|sql|yaml|yml|log|bak|key|pem)$/i.test(pathname)) {
    return res.status(404).end();
  }
  next();
});
// Never reuse stale account-entry pages or scripts across production releases.
app.use((req,res,next)=>{
  if (["/professional.html","/professional-account.html","/signup.html","/login.html","/js/professional-account.js","/js/user-store.js","/js/auth.js"].includes(req.path.toLowerCase())) {
    res.setHeader("Cache-Control","private, no-store, max-age=0");
  }
  next();
});
app.use(express.static(process.cwd(), { dotfiles: "deny" }));

app.get("/", (req, res) => {
  res.sendFile(path.join(process.cwd(), "index.html"));
});

function scheduleRecordwatchNightlyJob() {
  // The old in-memory loop is NOT reliable on Cloud Run or safe for customer
  // messaging. Run the authenticated database-backed daily worker instead.
  if (process.env.RECORDWATCH_LEGACY_NIGHTLY_ENABLED !== "true") return;
  if (process.env.RECORDWATCH_DISABLE_SCHEDULER === "true") return;
  setInterval(() => {
    const now = new Date();
    if (now.getUTCHours() === 7) {
      runRecordwatchDailyJob().then((result) => console.log("RecordWatch daily job", result)).catch((error) => console.error("RecordWatch daily job failed", error));
    }
  }, 60 * 60 * 1000);
}

app.listen(port, () => {
  console.log(`RecordPathAI server listening on port ${port}`);
  scheduleRecordwatchNightlyJob();
});
