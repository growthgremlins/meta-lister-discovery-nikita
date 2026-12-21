import { createContext, Script, type Context } from 'node:vm';

/*
 * A staff-written field regex (a website_html config's `regex`) runs under a time limit. JavaScript's regex engine
 * backtracks, so a pattern such as ^(a+)+$ takes a time that doubles with each character of a value it fails on (two
 * cards with a 31-character title held a run for 108 s), and no config check tells every slow pattern from a safe one.
 * The matches of a field run in a vm context with a timeout instead: past REGEX_TIME_LIMIT_MS they are abandoned, and
 * the pattern is not run again in that run, so a slow pattern costs a run its time limit once. Only the pattern and the
 * page's text go into the context: no config or page text runs as code.
 */

/** How long the matches of one field may run. A field pattern matches a card's text in microseconds. */
export const REGEX_TIME_LIMIT_MS = 50;

/** Each value's group 1 (its whole match when group 1 did not take part), or null where the pattern does not match. */
const MATCH = new Script('values.map((value) => { const m = re.exec(value); return m === null ? null : (m[1] ?? m[0]); })');

/** The matches of one field's values, or why the pattern is not used: `first` when it failed on these values. */
export type Matches = { matches: (string | null)[] } | { failed: string; first: boolean };

/** One field pattern for one run. */
export class TimedRegex {
  private readonly context: Context;
  private failure: string | null = null;

  constructor(readonly source: string) {
    this.context = createContext({ re: new RegExp(source), values: [] });
  }

  match(values: readonly string[]): Matches {
    if (this.failure !== null) return { failed: this.failure, first: false };
    this.context.values = values;
    try {
      const matched: unknown = MATCH.runInContext(this.context, { timeout: REGEX_TIME_LIMIT_MS });
      return { matches: Array.from(matched as ArrayLike<string | null>) };
    } catch (e) {
      // The script is fixed, so what it throws comes from the pattern: the time limit, or the engine giving up on it.
      const code = (e as { code?: unknown } | null)?.code;
      this.failure = code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ? `ran longer than ${REGEX_TIME_LIMIT_MS} ms` : `failed (${String(e)})`;
      return { failed: this.failure, first: true };
    } finally {
      this.context.values = [];
    }
  }
}
