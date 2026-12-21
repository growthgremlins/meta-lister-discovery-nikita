// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { extractDocument, MAX_UPLOAD_BYTES } from '../app/lib/documents.mjs';
import { TrainingError } from '../app/lib/store.mjs';
import { makeDocx, makePdf, makeZip, makeMultiPagePdf } from './helpers.mjs';

const rejects = (fn, code) => assert.throws(fn, (e) => e instanceof TrainingError && e.code === code);

test('reads .txt and .md (with or without a BOM)', () => {
  const t = extractDocument('Price script.txt', Buffer.from('﻿When a buyer asks for the lowest price, smile and restate value.', 'utf8'));
  assert.equal(t.kind, 'txt');
  assert.equal(t.title, 'Price script');
  assert.match(t.text, /^When a buyer asks/);
  const m = extractDocument('notes.md', Buffer.from('# Notes\n\n- Be friendly with every buyer who writes in.\n'));
  assert.equal(m.kind, 'md');
});

test('reads .docx paragraphs', () => {
  const d = extractDocument('Training.docx', makeDocx(['Rule one: be kind & helpful.', 'Rule two: never promise a discount.']));
  assert.equal(d.kind, 'docx');
  assert.equal(d.text, 'Rule one: be kind & helpful.\nRule two: never promise a discount.');
});

test('reads text-based .pdf files', () => {
  const p = extractDocument('script.pdf', makePdf(['Thank the buyer for asking (always).', 'Mention the clean history report.']));
  assert.equal(p.kind, 'pdf');
  assert.match(p.text, /Thank the buyer for asking \(always\)\./);
  assert.match(p.text, /Mention the clean history report\./);
});

test('rejects unsupported, empty, oversized and disguised files', () => {
  rejects(() => extractDocument('run-me.exe', Buffer.from('MZ....')), 'unsupported_type');
  rejects(() => extractDocument('page.html', Buffer.from('<script>alert(1)</script>')), 'unsupported_type');
  rejects(() => extractDocument('noext', Buffer.from('hello there buyer friend')), 'unsupported_type');
  rejects(() => extractDocument('empty.txt', Buffer.alloc(0)), 'empty_document');
  rejects(() => extractDocument('big.txt', Buffer.alloc(MAX_UPLOAD_BYTES + 1, 0x61)), 'too_large');
  rejects(() => extractDocument('binary.txt', Buffer.from([0x00, 0x01, 0x02, 0x41, 0x42])), 'not_text');
  rejects(() => extractDocument('fake.docx', Buffer.from('not a zip at all, just text pretending')), 'bad_docx');
  rejects(() => extractDocument('nodoc.docx', makeZip([{ name: 'other.xml', data: Buffer.from('<x/>') }])), 'bad_docx');
  rejects(() => extractDocument('fake.pdf', Buffer.from('this is not a pdf file, only words')), 'bad_pdf');
  rejects(() => extractDocument('short.txt', Buffer.from('hi')), 'no_text');
});

test('rejects scanned (image-only) and encrypted PDFs with a helpful message', () => {
  const imageOnly = Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj << /Type /XObject /Subtype /Image /Length 4 >>\nstream\n', 'latin1'), Buffer.from([1, 2, 3, 4]), Buffer.from('\nendstream endobj\n%%EOF', 'latin1')]);
  assert.throws(() => extractDocument('scan.pdf', imageOnly), (e) => e instanceof TrainingError && e.code === 'no_text' && /Training Coach/.test(e.message));
  rejects(() => extractDocument('locked.pdf', Buffer.from('%PDF-1.4\ntrailer << /Encrypt 5 0 R >>\n', 'latin1')), 'encrypted');
});

test('a ZIP bomb inside a .docx is refused instead of filling memory', () => {
  const huge = Buffer.alloc(64 * 1024 * 1024, 0x20); // 64 MB of spaces compresses to ~64 KB
  const zip = makeZip([{ name: 'word/document.xml', data: huge }]);
  assert.ok(zip.length < 1024 * 1024);
  rejects(() => extractDocument('bomb.docx', zip), 'bad_docx');
  assert.ok(zlib.constants); // keep import used
});

test('reads every page of a multi-page PDF in the usual layout (LF and CRLF)', () => {
  for (const eol of ['\n', '\r\n']) {
    const p = extractDocument('three-pages.pdf', makeMultiPagePdf(['Page one: greet the buyer warmly.', 'Page two: share the listed price.', 'Page three: invite them to visit.'], eol));
    assert.match(p.text, /Page one: greet the buyer warmly\./);
    assert.match(p.text, /Page two: share the listed price\./);
    assert.match(p.text, /Page three: invite them to visit\./);
  }
});
