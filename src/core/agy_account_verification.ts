export const AGY_ACCOUNT_VERIFICATION_GUIDANCE =
  "AGY account verification is required. Complete the browser check only after opening Google's official account page or the Antigravity app yourself; do not follow links from CLI output. Then clear this account's cooldown in the local company list and explicitly retry the task.";

const ACCOUNT_ELIGIBILITY_ERROR =
  /eligibility check failed:\s*your current account is not eligible for antigravity\b/i;
const ACCOUNT_SWITCH_REAUTH_ERROR =
  /reauthorization_required|account switch could not renew this agy account/i;

export function isAgyAccountVerificationRequired(message: string): boolean {
  return ACCOUNT_ELIGIBILITY_ERROR.test(message) || ACCOUNT_SWITCH_REAUTH_ERROR.test(message) ||
    /\bverify your (?:google )?account in (?:your |a |the )?browser\b/i.test(message) ||
    message.startsWith(AGY_ACCOUNT_VERIFICATION_GUIDANCE);
}

/** Remove links and credential-shaped values before AGY diagnostics cross into Poly Swarm storage. */
export function sanitizeAgyErrorMessage(message: string): string {
  return message
    .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, "[verification URL redacted]")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")
    .replace(
      /\b((?:access|refresh|id)[_-]?token|authorization|api[_-]?key|client[_-]?secret|credential)\b\s*([:=])\s*["']?[^\s,"'};]+/gi,
      "$1$2[redacted]",
    )
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[token redacted]");
}
