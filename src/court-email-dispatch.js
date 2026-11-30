import { createHash } from "node:crypto";
import { courtFilingEmail, electronicSubmissionEnabled } from "./electronic-filing.js";

const MAX_EMAIL_BYTES = 25 * 1024 * 1024;
const SHA256 = /^[a-f0-9]{64}$/i;
const PDF_LIMIT = 12 * 1024 * 1024;

function validatedDocuments(documents, caseNumber) {
  if (!Array.isArray(documents) || documents.length < 2) throw new Error("Required filing documents are missing");
  const required = new Set(["application", "address_verification"]);
  let encodedTotal = 0;
  const attachments = documents.map(doc => {
    if (!required.has(doc?.kind)) throw new Error("Unexpected filing document");
    required.delete(doc.kind);
    const bytes = Buffer.isBuffer(doc.bytes) ? doc.bytes : Buffer.from(doc.bytes || []);
    if (!bytes.subarray(0, 5).toString("ascii").startsWith("%PDF-") ||
        !bytes.subarray(Math.max(0, bytes.length - 2048)).toString("latin1").includes("%%EOF") ||
        bytes.length > PDF_LIMIT || doc.watermarked === true || doc.caseNumberPresent !== true ||
        doc.caseNumber !== caseNumber || !SHA256.test(String(doc.sha256 || "")) ||
        createHash("sha256").update(bytes).digest("hex") !== String(doc.sha256).toLowerCase())
      throw new Error("A final document did not pass filing validation");
    const content = bytes.toString("base64");
    encodedTotal += Buffer.byteLength(content, "ascii");
    return { filename: doc.kind === "application" ? "Application-for-Sealing.pdf" : "Address-Verification.pdf", content };
  });
  if (required.size || encodedTotal > MAX_EMAIL_BYTES - 1024 * 1024) throw new Error("Filing documents exceed the court email requirements");
  return attachments;
}

export async function sendWoodCourtFilingEmail({ jobId, caseNumber, documents, env = process.env, fetchFn = fetch } = {}) {
  if (!electronicSubmissionEnabled(env)) throw new Error("Electronic court submission is disabled");
  if (!/^[-a-f0-9]{16,}$/i.test(String(jobId || ""))) throw new Error("Filing job reference is invalid");
  const attachments = validatedDocuments(documents, caseNumber);
  const message = courtFilingEmail({ caseNumber });
  const testMode = env.NODE_ENV === "test" && env.RECORDPATH_EFILING_TEST_MODE === "true";
  const recipient = testMode && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(env.RECORDPATH_EFILING_TEST_RECIPIENT || "")
    ? env.RECORDPATH_EFILING_TEST_RECIPIENT : message.to;
  const response = await fetchFn("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.RESEND_API_KEY, "Content-Type": "application/json",
      "Idempotency-Key": "recordpathai-court-filing-" + jobId },
    body: JSON.stringify({ from: "RecordPathAI <" + env.RECORDWATCH_EMAIL_FROM + ">",
      to: [recipient], subject: message.subject, text: message.text, attachments }),
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error("Court email provider rejected the filing");
  const receipt = await response.json();
  if (typeof receipt?.id !== "string" || receipt.id.length < 8 || receipt.id.length > 200)
    throw new Error("Court email provider receipt is missing");
  return { provider: "resend", id: receipt.id, status: "submitted_by_email" };
}

export function validateCourtFilingDocuments(documents, caseNumber) {
  try { validatedDocuments(documents, caseNumber); return true; }
  catch { return false; }
}
