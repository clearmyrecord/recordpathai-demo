import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyResendWebhook(rawBody, headers = {}, secret = "", now = Date.now()) {
  const id = String(headers.id || headers["svix-id"] || "");
  const timestamp = String(headers.timestamp || headers["svix-timestamp"] || "");
  const signature = String(headers.signature || headers["svix-signature"] || "");
  if (!Buffer.isBuffer(rawBody) || !/^msg_[A-Za-z0-9_-]{8,200}$/.test(id) ||
      !/^\d{10}$/.test(timestamp) || !secret.startsWith("whsec_") || !signature) return false;
  const seconds = Number(timestamp);
  if (!Number.isSafeInteger(seconds) || Math.abs(Math.floor(now / 1000) - seconds) > 300) return false;
  let key;
  try { key = Buffer.from(secret.slice(6), "base64"); } catch { return false; }
  if (!key.length) return false;
  const expected = createHmac("sha256", key).update(id + "." + timestamp + ".").update(rawBody).digest("base64");
  return signature.split(" ").some(item => {
    const [version, value] = item.split(",", 2);
    if (version !== "v1" || !value) return false;
    const a = Buffer.from(value), b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  });
}

export function mapResendDeliveryEvent(type) {
  if (type === "email.delivered") return "email_delivered";
  if (["email.bounced", "email.failed", "email.complained"].includes(type)) return "submission_failed";
  if (type === "email.sent") return "submitted_by_email";
  return null;
}
