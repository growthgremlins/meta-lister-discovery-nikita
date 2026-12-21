// Which git push / fetch / gh failures are transient (issue #62): GitHub's own 5xx pages, timeouts, dropped
// connections and DNS failures pass by themselves, so the supervisor retries them with bounded backoff before it
// blocks. Everything else (sign-in, permissions, non-fast-forward, protected branches, hook refusals, unknown text)
// is permanent and blocks at once, as before. A permanent sign wins over a transient one in the same output, so an
// HTTP 4xx answer stays a refusal when git's generic "RPC failed" / "the remote end hung up" lines follow it (a push
// too large: HTTP 413). Of the 4xx answers only 408 (request timeout) and 429 (too many requests) ask to come back.
//
// One refusal is GitHub's own trouble, not a refusal: on a 500 it answers a push with
//   ! [remote rejected] <src> -> <dst> (Internal Server Error)
// (the incident of issue #62). A "[remote rejected]" line whose reason in parentheses is a server or gateway error or
// a timeout (REJECTED_TRANSIENT) is therefore read as that reason; any other reason (a hook, a protected branch,
// "failed to update ref", ...) keeps the line permanent.
//
// The text checked is the command's stderr (or stdout), which includes what a local pre-push hook prints: a hook
// that fails with, say, "connection refused" from its own tests is retried a bounded number of times before the
// block. That costs a few idempotent retries of the same sha (never a force, the hook runs every time), no more.

const PERMANENT = [
  /authentication failed/i,
  /could not read (username|password)/i,
  /permission denied/i,
  /permission to \S+ denied/i,
  // any HTTP 4xx but 408 and 429: "HTTP 413 curl 22", "HTTP code = 413", "returned error: 403", gh's "HTTP 422:"
  /\b(HTTP(\s+code)?|error|status|returned error|code)\s*[:=]?\s*4(?!08|29)\d\d\b/i,
  /\bbad credentials\b/i,
  /\brequires authentication\b/i,
  /\[rejected\]/i,
  /\[remote rejected\]/i,
  /non-fast-forward/i,
  /\(fetch first\)/i,
  /protected branch/i,
  /\bGH0\d\d\b/,
  /hook declined/i,
  /pre-receive hook/i,
  /repository not found/i,
  /not a git repository/i,
  /refusing to/i,
];

// A rate limit is GitHub asking to come back later, even when it answers 403 (or 429, too many requests).
const RATE_LIMIT = [/\b(api|secondary) rate limit\b/i, /\brate limit exceeded\b/i, /\btoo many requests\b/i,
  /\b(HTTP(\s+code)?|error|status|returned error|code)\s*[:=]?\s*429\b/i];

const TRANSIENT = [
  /\b(HTTP|error:?|status:?|returned error:?|code:?)\s*5\d\d\b/i,
  /\b(HTTP(\s+code)?|error|status|returned error|code)\s*[:=]?\s*408\b/i, // request timeout
  /\b5\d\d (Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out)\b/i,
  /internal server error/i,
  /bad gateway/i,
  /service unavailable/i,
  /gateway time-?out/i,
  /timed out/i,
  /\btimeout\b/i,
  /\bETIMEDOUT\b/,
  /connection (reset|refused|closed|aborted)/i,
  /\bECONN(RESET|REFUSED|ABORTED)\b/,
  /\bEAI_AGAIN\b/,
  /\bENOTFOUND\b/,
  /\bEPIPE\b/,
  /could not resolve host/i,
  /temporary failure in name resolution/i,
  /name or service not known/i,
  /no such host is known/i,
  /\bRPC failed\b/i,
  /\bearly EOF\b/i,
  /the remote end hung up unexpectedly/i,
  /unexpected disconnect/i,
  /network is unreachable/i,
  /\bTLS handshake timeout\b/i,
  /\bSSL_ERROR_SYSCALL\b/,
  /\bunexpected EOF\b/i,
];

// The reason of a "[remote rejected] ... (<reason>)" line that is GitHub's server trouble, not a refusal.
const REJECTED_TRANSIENT = [
  /^\s*(HTTP\s*)?5\d\d\b/i,
  /\b(HTTP|error:?|status:?|code:?)\s*5\d\d\b/i,
  /^\s*(internal server error|bad gateway|service unavailable|gateway time-?out)\s*$/i,
  /^\s*(timeout|timed out|operation timed out|request timed out)\s*$/i,
];
const REJECTED_LINE = /^[^\n]*\[remote rejected\][^\n]*\(([^()\n]*)\)[ \t\r]*$/gm;

/** The output with each "[remote rejected] ... (<server error>)" line replaced by its reason alone. */
function withoutServerRejections(s) {
  return s.replace(REJECTED_LINE, (line, reason) => (REJECTED_TRANSIENT.some((re) => re.test(reason)) ? `remote rejected: ${reason}` : line));
}

/** True when a failed git push / fetch / gh call's output shows only a passing network or server problem. */
export function isTransient(text) {
  const s = withoutServerRejections(String(text ?? ''));
  if (!s.trim()) return false;
  if (RATE_LIMIT.some((re) => re.test(s))) return true;
  if (PERMANENT.some((re) => re.test(s))) return false;
  return TRANSIENT.some((re) => re.test(s));
}

/**
 * True when a failed git / gh call's output shows a refusal that no retry will change (#311 B3c-S4b): a sign-in or
 * permission failure, an HTTP 4xx but 408 and 429, a rejected or refused ref, a missing repository. A rate limit is
 * never permanent, and a "[remote rejected] (<server error>)" line is read as its reason, as in isTransient. Unknown
 * text is not permanent either: the caller keeps retrying it with its note, so only a recognised refusal blocks.
 */
export function isPermanent(text) {
  const s = withoutServerRejections(String(text ?? ''));
  if (!s.trim()) return false;
  if (RATE_LIMIT.some((re) => re.test(s))) return false;
  return PERMANENT.some((re) => re.test(s));
}
