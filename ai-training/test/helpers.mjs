// @ts-check
// Test helpers. The "test double" provider below exists only in tests: it lets the suite check
// what the model would be sent. It is never reachable from the dashboard or the CLI, and the
// real-model acceptance run uses a real provider (see docs/ai-training/ACCEPTANCE.md).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

export function tempHome(label = 'home') {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dreidas-training-${label}-`));
}

/**
 * @param {(req: {system: string, messages: {role: string, content: string}[]}, n: number) => string | Promise<string>} [reply]
 */
export function testDouble(reply) {
  /** @type {{system: string, messages: {role: string, content: string}[]}[]} */
  const calls = [];
  const provider = {
    name: 'test-double',
    model: 'test-double',
    available: true,
    /** @param {{system: string, messages: {role: 'user'|'assistant', content: string}[]}} req */
    async generate(req) {
      calls.push(req);
      const text = reply ? await reply(req, calls.length) : `test reply ${calls.length}`;
      return { text, model: 'test-double' };
    },
  };
  return { provider, calls };
}

/** Builds a minimal valid .docx (ZIP with word/document.xml). @param {string[]} paragraphs */
export function makeDocx(paragraphs) {
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs
    .map((p) => `<w:p><w:r><w:t xml:space="preserve">${p.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</w:t></w:r></w:p>`)
    .join('')}</w:body></w:document>`;
  return makeZip([
    { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>') },
    { name: 'word/document.xml', data: Buffer.from(xml, 'utf8') },
  ]);
}

/** @param {{name: string, data: Buffer}[]} entries */
export function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const comp = zlib.deflateRawSync(e.data);
    const name = Buffer.from(e.name, 'utf8');
    const crc = zlib.crc32 ? zlib.crc32(e.data) : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc >>> 0, 14); local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(e.data.length, 22); local.writeUInt16LE(name.length, 26);
    locals.push(local, name, comp);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0, 8); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc >>> 0, 16); central.writeUInt32LE(comp.length, 20); central.writeUInt32LE(e.data.length, 24); central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** Builds a small text PDF with a Flate-compressed content stream. @param {string[]} lines */
export function makePdf(lines) {
  const content = `BT /F1 12 Tf 72 720 Td ${lines.map((l, i) => `${i ? 'T* ' : ''}(${l.replace(/([()\\])/g, '\\$1')}) Tj`).join(' ')} ET`;
  const stream = zlib.deflateSync(Buffer.from(content, 'latin1'));
  const parts = [
    '%PDF-1.4\n',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n',
  ];
  const head = Buffer.from(parts.join('') + `4 0 obj << /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1');
  const tail = Buffer.from('\nendstream endobj\n5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n', 'latin1');
  return Buffer.concat([head, stream, tail]);
}

/**
 * A PDF in the usual layout ("endstream" and "endobj" on separate lines), with a binary font
 * stream before the pages and one Flate content stream per page.
 * @param {string[]} pages @param {string} [eol]
 */
export function makeMultiPagePdf(pages, eol = '\n') {
  const chunks = [Buffer.from(`%PDF-1.7${eol}`, 'latin1')];
  const font = zlib.deflateSync(Buffer.from([0, 1, 0, 0, 0x12, 0x9a, 0xff, 0x00, 0x41, 0x42]));
  chunks.push(Buffer.from(`1 0 obj${eol}<< /Length ${font.length} /Length1 10 /Filter /FlateDecode >>${eol}stream${eol}`, 'latin1'), font, Buffer.from(`${eol}endstream${eol}endobj${eol}`, 'latin1'));
  pages.forEach((text, i) => {
    const content = zlib.deflateSync(Buffer.from(`BT /F1 12 Tf 72 720 Td (${text}) Tj ET`, 'latin1'));
    chunks.push(Buffer.from(`${i + 2} 0 obj${eol}<< /Length ${content.length} /Filter /FlateDecode >>${eol}stream${eol}`, 'latin1'), content, Buffer.from(`${eol}endstream${eol}endobj${eol}`, 'latin1'));
  });
  chunks.push(Buffer.from(`trailer${eol}<< /Root 99 0 R >>${eol}%%EOF${eol}`, 'latin1'));
  return Buffer.concat(chunks);
}
