/*
 * robots.txt per RFC 9309: groups chosen by product token (ours, else "*"), several groups for us merged, the longest
 * matching rule wins and Allow wins a tie, "*" and a trailing "$" in patterns, percent-encoding compared in one form.
 * Crawl-delay is not in the RFC; we honour it because a site that sets it is asking us to slow down.
 * Patterns are matched without regular expressions, so a hostile robots.txt cannot make matching slow.
 */

export interface RobotsRule {
  allow: boolean;
  /** Normalised pattern without a trailing "$". */
  pattern: string;
  anchored: boolean;
  /** Length used to pick the most specific rule. */
  weight: number;
}

export interface Robots {
  rules: RobotsRule[];
  crawlDelayMs: number | null;
}

export const ALLOW_ALL: Robots = Object.freeze({ rules: [], crawlDelayMs: null }) as Robots;

const UNRESERVED = /[A-Za-z0-9\-._~]/;

/** One spelling for every path: unreserved characters decoded, other escapes upper-case, non-ASCII UTF-8 escaped. */
export function normalizeRobotsPath(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const hex = text.slice(i + 1, i + 3);
    if (c === '%' && /^[0-9A-Fa-f]{2}$/.test(hex)) {
      const decoded = String.fromCharCode(parseInt(hex, 16));
      out += UNRESERVED.test(decoded) ? decoded : `%${hex.toUpperCase()}`;
      i += 2;
    } else if (c.charCodeAt(0) > 0x7e || c.charCodeAt(0) < 0x21) {
      const cp = text.codePointAt(i)!;
      const ch = String.fromCodePoint(cp);
      try {
        out += encodeURIComponent(ch);
      } catch {
        out += '%EF%BF%BD'; // a lone surrogate
      }
      i += ch.length - 1;
    } else {
      out += c;
    }
  }
  return out;
}

function productToken(value: string): string | null {
  if (value === '*') return '*';
  const match = /^[A-Za-z_-]+/.exec(value);
  return match ? match[0].toLowerCase() : null;
}

export function parseRobots(text: string, ourToken: string): Robots {
  const us = ourToken.toLowerCase();
  interface Group {
    agents: Set<string>;
    rules: RobotsRule[];
    crawlDelayMs: number | null;
  }
  const groups: Group[] = [];
  let current: Group | null = null;
  let lastWasAgent = false;

  const body = text.startsWith('﻿') ? text.slice(1) : text;
  for (const rawLine of body.split(/\r\n|\r|\n/)) {
    const hash = rawLine.indexOf('#');
    const line = (hash === -1 ? rawLine : rawLine.slice(0, hash)).trim();
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (key === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: new Set(), rules: [], crawlDelayMs: null };
        groups.push(current);
      }
      const token = productToken(value);
      if (token) current.agents.add(token);
      lastWasAgent = true;
      continue;
    }
    if (key === 'allow' || key === 'disallow') {
      lastWasAgent = false;
      if (!current || value === '') continue; // before any user-agent, or an empty rule: no rule at all
      const anchored = value.endsWith('$');
      const pattern = normalizeRobotsPath(anchored ? value.slice(0, -1) : value);
      current.rules.push({ allow: key === 'allow', pattern, anchored, weight: pattern.length + (anchored ? 1 : 0) });
      continue;
    }
    if (key === 'crawl-delay') {
      lastWasAgent = false;
      if (!current || !/^\d+(\.\d+)?$/.test(value)) continue;
      const ms = Math.round(Number(value) * 1000);
      current.crawlDelayMs = Math.max(current.crawlDelayMs ?? 0, ms);
    }
    // Sitemap and unknown lines belong to no group and do not end one.
  }

  let chosen = groups.filter((g) => g.agents.has(us));
  if (chosen.length === 0) chosen = groups.filter((g) => g.agents.has('*'));
  const delays = chosen.map((g) => g.crawlDelayMs).filter((d): d is number => d !== null);
  return {
    rules: chosen.flatMap((g) => g.rules),
    crawlDelayMs: delays.length > 0 ? Math.max(...delays) : null,
  };
}

/** Anchored at the start; "*" matches any run of characters. Linear-time backtracking over the last star only. */
function matches(rule: RobotsRule, path: string): boolean {
  const p = rule.anchored ? rule.pattern : `${rule.pattern}*`;
  if (!rule.anchored && !rule.pattern.includes('*')) return path.startsWith(rule.pattern);
  let pi = 0;
  let ti = 0;
  let star = -1;
  let mark = 0;
  while (ti < path.length) {
    if (pi < p.length && p[pi] === '*') {
      star = pi++;
      mark = ti;
    } else if (pi < p.length && p[pi] === path[ti]) {
      pi++;
      ti++;
    } else if (star !== -1) {
      pi = star + 1;
      ti = ++mark;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === '*') pi++;
  return pi === p.length;
}

/** Whether our crawler may fetch this path (with its query string). */
export function robotsAllows(robots: Robots, pathAndQuery: string): boolean {
  const path = normalizeRobotsPath(pathAndQuery);
  if (path === '/robots.txt') return true;
  let best: RobotsRule | null = null;
  for (const rule of robots.rules) {
    if (!matches(rule, path)) continue;
    if (!best || rule.weight > best.weight || (rule.weight === best.weight && rule.allow && !best.allow)) best = rule;
  }
  return best ? best.allow : true;
}
