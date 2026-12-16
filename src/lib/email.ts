import { envConfig } from "../config/env";

export type EmailCategory = "auth" | "transactional";

export type SendEmailOptions = {
  to: string;
  subject: string;
  html: string;
  text?: string;
  category?: EmailCategory;
};

const BREVO_TIMEOUT_MS = 10_000;
export const MAX_DAILY_TRANSACTIONAL_EMAILS = 100;

let transactionalBucketDate = "";
let transactionalEmailsSentToday = 0;

export function sanitizeEmailSubject(subject: string): string {
  return String(subject || "")
    .replace(/[\r\n\u0000-\u001F\u007F]+/g, " ")
    .trim();
}

export function htmlToPlainText(html: string): string {
  return String(html || "")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h1|h2|h3|h4|li|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

// Reserve Brevo's free daily quota for Auth OTPs & teacher credentials by soft-capping non-auth emails per UTC day.
export function consumeTransactionalEmailBudget(
  now: Date = new Date(),
  limit: number = MAX_DAILY_TRANSACTIONAL_EMAILS,
): boolean {
  const utcDay = now.toISOString().slice(0, 10);
  if (transactionalBucketDate !== utcDay) {
    transactionalBucketDate = utcDay;
    transactionalEmailsSentToday = 0;
  }

  if (transactionalEmailsSentToday >= limit) {
    return false;
  }

  transactionalEmailsSentToday += 1;
  return true;
}

export function resetTransactionalEmailBudget(): void {
  transactionalBucketDate = "";
  transactionalEmailsSentToday = 0;
}

/**
 * Masks an email address for safe logging without exposing full PII (API-21).
 * Example: "student223@smuct.ac.bd" -> "st***@smuct.ac.bd"
 */
export function maskEmail(email: string): string {
  const trimmed = String(email || "").trim().toLowerCase();
  const atIndex = trimmed.indexOf("@");
  if (atIndex <= 0) return "***";
  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  if (!domain) return "***";
  const visiblePrefix = local.length <= 2 ? (local[0] ?? "*") : local.slice(0, 2);
  return `${visiblePrefix}***@${domain}`;
}

export const sendEmail = async (options: SendEmailOptions): Promise<boolean> => {
  const normalizedTo = String(options.to || "").trim().toLowerCase();
  if (!normalizedTo) {
    console.warn("[Email] Skipping send because recipient address is empty.");
    return false;
  }

  const category: EmailCategory = options.category ?? "transactional";
  if (category !== "auth" && !consumeTransactionalEmailBudget()) {
    console.warn(
      `[Email] Daily transactional email budget (${MAX_DAILY_TRANSACTIONAL_EMAILS}) reached; skipped ${maskEmail(normalizedTo)}.`,
    );
    return false;
  }

  const maskedRecipient = maskEmail(normalizedTo);
  const subject = sanitizeEmailSubject(options.subject);
  const textContent = options.text?.trim() || htmlToPlainText(options.html);

  try {
    const response = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "api-key": envConfig.BREVO_API_KEY,
      },
      body: JSON.stringify({
        sender: {
          name: "SMUCT UniCompanion",
          email: envConfig.EMAIL_FROM,
        },
        to: [{ email: normalizedTo }],
        subject,
        htmlContent: options.html,
        textContent,
      }),
      signal: AbortSignal.timeout(BREVO_TIMEOUT_MS),
    });

    if (!response.ok) {
      const errorData = (await response
        .json()
        .catch(() => null)) as { code?: unknown } | null;
      console.error(`❌ Brevo API Error sending to ${maskedRecipient}:`, {
        status: response.status,
        code: typeof errorData?.code === "string" ? errorData.code : undefined,
      });
      return false;
    }

    console.log(`✅ Email sent successfully via Brevo to ${maskedRecipient}`);
    return true;
  } catch (error) {
    console.error(
      `❌ Network/Server Error sending email to ${maskedRecipient}:`,
      error instanceof Error ? error.message : "Unknown error",
    );
    return false;
  }
};
