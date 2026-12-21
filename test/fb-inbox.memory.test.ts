// #374: what the box remembers of a conversation it read in full, and how the newest messages of a long one are placed
// onto it (src/worker/adapters/facebook_chat_memory.ts). No browser.
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { chatMemoryFile, fileChatMemory, fingerprint, memoryChatMemory, MIN_OVERLAP, placeWindow } from '../src/worker/adapters/facebook_chat_memory.js';

const T = 'fb:1000000000001:b0123456789abcdef0123456789abcdef';

describe('placing the newest messages onto a remembered conversation', () => {
  it('finds where the newest messages start when they share at least three messages with it', () => {
    expect(MIN_OVERLAP).toBe(3);
    expect(placeWindow(['a', 'b', 'c', 'd'], ['b', 'c', 'd', 'e', 'f'])).toBe(1);
    expect(placeWindow(['a', 'b', 'c', 'd'], ['b', 'c', 'd'])).toBe(1); // nothing new
    expect(placeWindow(['a', 'b', 'c', 'd'], ['a', 'b', 'c', 'd', 'e'])).toBe(0);
  });

  it('places nothing with only one or two messages in common, or none', () => {
    // Review of 6bd73d5: two alike (a preset question, a like answer) could hide the messages between the two views.
    expect(placeWindow(['a', 'b', 'c', 'd'], ['c', 'd', 'e', 'f'])).toBeNull();
    expect(placeWindow(['a', 'b', 'c', 'd'], ['d', 'e', 'f'])).toBeNull();
    expect(placeWindow(['a', 'b', 'c', 'd'], ['e', 'f', 'g'])).toBeNull();
    expect(placeWindow(['a', 'b'], ['a', 'b', 'c'])).toBeNull();
    expect(placeWindow([], ['a', 'b'])).toBeNull();
  });

  it('places nothing when the newest messages do not reach the end of what is remembered (a message changed or went)', () => {
    expect(placeWindow(['a', 'b', 'c', 'd'], ['b', 'c'])).toBeNull();
    expect(placeWindow(['a', 'b', 'c', 'd'], ['b', 'x', 'd', 'e'])).toBeNull();
  });

  it('places nothing when two places fit (which messages are new is not known)', () => {
    // x, a, b, a, b, a | a, b, a, b, a, n: 5 in common, or 3 ("a, b, a") and "b, a" new; never known which.
    expect(placeWindow(['x', 'a', 'b', 'a', 'b', 'a'], ['a', 'b', 'a', 'b', 'a', 'n'])).toBeNull();
    expect(placeWindow(['x', 'y', 'ok', 'th'], ['x', 'y', 'ok', 'th', 'n'])).toBe(0);
  });
});

describe('fingerprints', () => {
  it('are equal exactly when the conversation, the direction and the text are', () => {
    const fp = fingerprint(T, 'IN', 'Is this still available?');
    expect(fp).toMatch(/^[0-9a-f]{32}$/);
    expect(fingerprint(T, 'IN', 'Is this still available?')).toBe(fp);
    expect(fingerprint(T, 'OUT', 'Is this still available?')).not.toBe(fp);
    expect(fingerprint(T, 'IN', 'Is this still available? ')).not.toBe(fp);
    expect(fingerprint('fb:1000000000002:b0123456789abcdef0123456789abcdef', 'IN', 'Is this still available?')).not.toBe(fp);
  });
});

describe('the memory file', () => {
  const msgs = [
    { fp: fingerprint(T, 'IN', 'Hi'), id: `fbh:${'1'.repeat(64)}`, d: 'IN' as const },
    { fp: fingerprint(T, 'OUT', 'Hello'), id: `fbh:${'2'.repeat(64)}`, d: 'OUT' as const },
  ];

  it('keeps a conversation across a restart, and never its text', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'chat-memory-'));
    const file = chatMemoryFile(dir, 'acc_0mx3ie7n0f1a22a7e2cb7d528');
    expect(file).toBe(path.join(dir, 'chat-memory', 'acc_0mx3ie7n0f1a22a7e2cb7d528.json'));
    const a = fileChatMemory(file);
    expect(a.get(T)).toBeNull();
    a.set(T, msgs);
    expect(fileChatMemory(file).get(T)).toEqual(msgs);
    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain('Hello');
    expect(raw).not.toContain('Hi"');
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('reads a damaged file as nothing remembered, and a damaged conversation as never read', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'chat-memory-'));
    const file = chatMemoryFile(dir, 'acc_x');
    fileChatMemory(file).set(T, msgs);
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { threads: Record<string, { m: unknown[] }> };
    stored.threads['other'] = { at: 'x', m: [['nothex', 'fbh:1', 'IN']] } as never;
    writeFileSync(file, JSON.stringify(stored));
    const back = fileChatMemory(file);
    expect(back.get(T)).toEqual(msgs);
    expect(back.get('other')).toBeNull();
    writeFileSync(file, '{not json');
    expect(fileChatMemory(file).get(T)).toBeNull();
  });

  it('in-process memory hands out copies', () => {
    const m = memoryChatMemory();
    m.set(T, msgs);
    m.get(T)![0]!.id = 'changed';
    expect(m.get(T)).toEqual(msgs);
  });
});
