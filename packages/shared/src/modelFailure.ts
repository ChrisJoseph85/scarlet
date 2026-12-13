/** The engine and chat use the same provider messages to decide when a request needs the editor. */
export const MODEL_RATE_LIMIT = new RegExp([
  /rate[ _-]?limit|usage limit|limit reached|hit your (?:usage )?limit|(?:5|five)-hour limit|weekly limit/,
  /quota|resource[ _-]?exhausted|\b429\b|too many requests|out of (?:credits|usage)|credit balance|exceeded your/,
].map(re => re.source).join("|"), "i");

const SIGN_IN_REQUIRED = new RegExp([
  /not logged in|not signed in|please (?:run \/login|log ?in|sign in)|run (?:\w+ |opencode auth )?login\b|\/login\b|log ?in again|sign in again/,
  /invalid (?:api[ _-]?key|x-api-key|bearer|authentication)|authentication(?:_error| required| failed| error)/,
  /unauthenticated|not authenticated|unauthori[sz]ed|\b401\b/,
  /token (?:has )?(?:expired|been revoked|is invalid)|credentials? (?:are |is )?(?:missing|invalid|expired)/,
].map(re => re.source).join("|"), "i");

export type ModelAccessFailure = "agent_not_signed_in" | "rate_limited";

export function modelAccessFailure(error?: string): ModelAccessFailure | undefined {
  if (!error) return;
  if (SIGN_IN_REQUIRED.test(error)) return "agent_not_signed_in";
  if (MODEL_RATE_LIMIT.test(error)) return "rate_limited";
}
