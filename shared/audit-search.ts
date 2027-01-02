import { annualReference } from "./document-reference";
/** Only these search controls on these exact screens may contribute a term. */
export function allowedSearchField(path: string, field?: string | null) {
  switch (field) {
    case "items": return path === "/inventory";
    case "orders": return path === "/purchase-orders";
    case "tickets": return path === "/tickets";
    case "catalog": return /^\/purchase-orders\/(?:new|edit-draft\/[1-9]\d*)$/.test(path);
    default: return false;
  }
}

const searchCharacters = new RegExp("^[\\p{L}\\p{M}\\p{Nd} _.,،()#+*/×-]+$", "u");
const longNumber = new RegExp("(?:\\p{Nd}[ ().-]*){9}", "u");

// Applied before transmission and again at the server boundary. Ignore an
// entire suspect term; never log fragments cut out of a long credential.
export function approvedSearchText(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 120) return;
  const s = value.normalize("NFKC").trim().replace(/ +/g, " ");
  if (!s || s.length > 120 ||
      !searchCharacters.test(s) ||
      /(?:https?|www\.|\.com\b|\.net\b|\.org\b|\/\/|token|password|passcode|secret|authorization|bearer|cookie|api[ _-]?key|otp|كلمة\s*(?:المرور|السر)|رمز\s*(?:التحقق|الدخول)|پاس\s*ورڈ)/i.test(s) ||
      /[\da-z_-]{28,}/i.test(s) ||
      longNumber.test(s) && !annualReference.test(s.toUpperCase()) && !/^(?:PR|MT|OPR|CNT|DLV|DPB|RCV|RTN|TRF|IMP|LOT)-\d{4}-\d{1,8}(?:-\d{1,3})?$/i.test(s)) return;
  return s;
}

export const searchVisibilityDays = 30;
