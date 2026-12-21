// @ts-check
// Turns an uploaded reference document into plain text. Supported: .txt, .md, .docx, .pdf
// (text-based PDFs). Nothing is executed or rendered: DOCX is read as a ZIP of XML, PDF content
// streams are scanned for text-showing operators, and only the extracted text is stored.
import zlib from 'node:zlib';
import { TrainingError } from './store.mjs';

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_INFLATED_BYTES = 40 * 1024 * 1024;
const MIN_TEXT_CHARS = 20;

export const SUPPORTED_TYPES = ['.txt', '.md', '.docx', '.pdf'];

/** @param {string} fileName */
function extensionOf(fileName) {
  const m = /\.([A-Za-z0-9]+)$/.exec(fileName.trim());
  return m ? `.${m[1].toLowerCase()}` : '';
}

/**
 * @param {string} fileName
 * @param {Buffer} bytes
 * @returns {{kind: 'txt'|'md'|'docx'|'pdf', text: string, title: string}}
 */
export function extractDocument(fileName, bytes) {
  const name = String(fileName || '').replace(/[\\/]+/g, '/').split('/').pop() ?? '';
  const ext = extensionOf(name);
  if (!SUPPORTED_TYPES.includes(ext)) {
    throw new TrainingError(`"${name || 'That file'}" isn't a supported type. Use a .txt, .md, .docx or .pdf file.`, 415, 'unsupported_type');
  }
  if (!bytes.length) throw new TrainingError(`"${name}" is empty.`, 400, 'empty_document');
  if (bytes.length > MAX_UPLOAD_BYTES) throw new TrainingError(`"${name}" is larger than 10 MB. Use a smaller file or paste the important part to the Training Coach.`, 413, 'too_large');
  const title = name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim().slice(0, 120) || 'Untitled document';
  /** @type {string} */
  let text;
  /** @type {'txt'|'md'|'docx'|'pdf'} */
  let kind;
  if (ext === '.txt' || ext === '.md') {
    kind = ext === '.md' ? 'md' : 'txt';
    text = decodeText(bytes, name);
  } else if (ext === '.docx') {
    kind = 'docx';
    text = docxText(bytes, name);
  } else {
    kind = 'pdf';
    text = pdfText(bytes, name);
  }
  text = tidy(text);
  if (text.replace(/\s/g, '').length < MIN_TEXT_CHARS) {
    throw new TrainingError(
      kind === 'pdf'
        ? `Couldn't find readable text in "${name}". It may be a scanned or image-only PDF. Ask the Training Coach in Claude to read it for you instead.`
        : `"${name}" doesn't contain enough text to use.`,
      422,
      'no_text',
    );
  }
  return { kind, text, title };
}

/** @param {string} s */
function tidy(s) {
  return s
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** @param {Buffer} bytes @param {string} name */
function decodeText(bytes, name) {
  let buf = bytes;
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) buf = buf.subarray(3);
  if (buf.includes(0)) throw new TrainingError(`"${name}" looks like a binary file, not text.`, 422, 'not_text');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    // Older Windows editors save Latin-1; accept it rather than refusing a real script.
    return buf.toString('latin1');
  }
}

// ---------------- DOCX ----------------

/**
 * Minimal ZIP reader: returns the uncompressed bytes of one entry, or null.
 * @param {Buffer} zip @param {string} wanted
 */
export function readZipEntry(zip, wanted) {
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65_535); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = zip.readUInt16LE(eocd + 10);
  let p = zip.readUInt32LE(eocd + 16);
  for (let n = 0; n < count && p + 46 <= zip.length; n++) {
    if (zip.readUInt32LE(p) !== 0x02014b50) return null;
    const flags = zip.readUInt16LE(p + 8);
    const method = zip.readUInt16LE(p + 10);
    const compSize = zip.readUInt32LE(p + 20);
    const nameLen = zip.readUInt16LE(p + 28);
    const extraLen = zip.readUInt16LE(p + 30);
    const commentLen = zip.readUInt16LE(p + 32);
    const localOffset = zip.readUInt32LE(p + 42);
    const entryName = zip.toString('utf8', p + 46, p + 46 + nameLen);
    if (entryName === wanted) {
      if (flags & 1) throw new TrainingError('That document is password-protected. Save an unprotected copy and try again.', 422, 'encrypted');
      if (localOffset + 30 > zip.length || zip.readUInt32LE(localOffset) !== 0x04034b50) return null;
      const start = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
      const data = zip.subarray(start, start + compSize);
      if (method === 0) return data;
      if (method === 8) return zlib.inflateRawSync(data, { maxOutputLength: MAX_INFLATED_BYTES });
      return null;
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

/** @param {Buffer} bytes @param {string} name */
function docxText(bytes, name) {
  if (bytes.readUInt32LE(0) !== 0x04034b50) throw new TrainingError(`"${name}" isn't a valid Word (.docx) file.`, 422, 'bad_docx');
  /** @type {Buffer|null} */
  let xml;
  try {
    xml = readZipEntry(bytes, 'word/document.xml');
  } catch (err) {
    if (err instanceof TrainingError) throw err;
    throw new TrainingError(`"${name}" couldn't be read as a Word file (it may be damaged or too large).`, 422, 'bad_docx');
  }
  if (!xml) throw new TrainingError(`"${name}" isn't a valid Word (.docx) file.`, 422, 'bad_docx');
  const s = xml.toString('utf8');
  return s
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:(br|cr)\b[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g, (_m, t) => `\u0001${t}\u0002`)
    .replace(/<[^>]+>/g, '')
    .replace(/\u0002[^\u0001\n\t]*?\u0001/g, '')
    .replace(/[\u0001\u0002]/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(Number(d))).replace(/&amp;/g, '&');
}

// ---------------- PDF ----------------

/** @param {Buffer} bytes @param {string} name */
function pdfText(bytes, name) {
  if (bytes.subarray(0, 1024).indexOf('%PDF-') < 0) throw new TrainingError(`"${name}" isn't a valid PDF file.`, 422, 'bad_pdf');
  const raw = bytes.toString('latin1');
  if (/\/Encrypt\s/.test(raw)) throw new TrainingError(`"${name}" is password-protected or encrypted. Save an unprotected copy and try again.`, 422, 'encrypted');
  const parts = [];
  let inflated = 0;
  const re = /(?<![A-Za-z])stream\r?\n/g; // not the tail of "endstream"
  let m;
  while ((m = re.exec(raw))) {
    const dictStart = raw.lastIndexOf('<<', m.index);
    const dict = dictStart >= 0 ? raw.slice(dictStart, m.index) : '';
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;
    re.lastIndex = end + 'endstream'.length;
    if (/\/Subtype\s*\/Image|\/FontFile|\/Type\s*\/(XRef|ObjStm|Metadata)|\/Length1/.test(dict)) continue;
    let data = bytes.subarray(start, end);
    if (/\/FlateDecode/.test(dict)) {
      try {
        data = zlib.inflateSync(data, { maxOutputLength: MAX_INFLATED_BYTES - inflated, finishFlush: zlib.constants.Z_SYNC_FLUSH });
      } catch {
        continue;
      }
    } else if (/\/Filter/.test(dict)) {
      continue; // other filters (images, LZW, ...) are not text we can read
    }
    inflated += data.length;
    if (inflated >= MAX_INFLATED_BYTES) break;
    const t = contentStreamText(data.toString('latin1'));
    if (t.trim()) parts.push(t);
  }
  const text = parts.join('\n');
  const letters = (text.match(/[A-Za-z0-9]/g) ?? []).length;
  if (text.length && letters / text.replace(/\s/g, '').length < 0.5) return ''; // encoded glyph ids, not text
  return text;
}

/** Text-showing operators inside BT ... ET blocks. @param {string} s */
export function contentStreamText(s) {
  let out = '';
  let inText = false;
  let i = 0;
  /** @type {string[]} */
  let pending = [];
  const n = s.length;
  while (i < n) {
    const c = s[i];
    if (c === '(') {
      const [str, next] = readLiteral(s, i);
      pending.push(str);
      i = next;
      continue;
    }
    if (c === '<' && s[i + 1] !== '<') {
      const close = s.indexOf('>', i);
      if (close < 0) break;
      const hex = s.slice(i + 1, close).replace(/[^0-9A-Fa-f]/g, '');
      let str = '';
      for (let k = 0; k + 1 < hex.length; k += 2) str += String.fromCharCode(parseInt(hex.slice(k, k + 2), 16));
      pending.push(str);
      i = close + 1;
      continue;
    }
    if (c === '%') {
      while (i < n && s[i] !== '\n' && s[i] !== '\r') i++;
      continue;
    }
    if (/[A-Za-z'"*]/.test(c)) {
      let j = i;
      while (j < n && /[A-Za-z'"*]/.test(s[j])) j++;
      const op = s.slice(i, j);
      if (op === 'BT') { inText = true; pending = []; }
      else if (op === 'ET') { inText = false; out += '\n'; pending = []; }
      else if (inText && (op === 'Tj' || op === 'TJ')) { out += pending.join(''); pending = []; }
      else if (inText && (op === "'" || op === '"')) { out += '\n' + pending.join(''); pending = []; }
      else if (inText && (op === 'T*' || op === 'Td' || op === 'TD')) { out += '\n'; pending = []; }
      else pending = [];
      i = j;
      continue;
    }
    if (c === '[' || c === ']') { i++; continue; }
    if (/[-0-9.]/.test(c)) {
      // A large negative kerning inside TJ usually means a word gap.
      let j = i;
      while (j < n && /[-0-9.]/.test(s[j])) j++;
      if (inText && Number(s.slice(i, j)) < -200 && pending.length) pending.push(' ');
      i = j;
      continue;
    }
    i++;
  }
  return out.replace(/[ \t]*\n[ \t]*/g, '\n').replace(/\n{2,}/g, '\n');
}

/** @param {string} s @param {number} i index of "(" @returns {[string, number]} */
function readLiteral(s, i) {
  let depth = 0;
  let out = '';
  let k = i;
  for (; k < s.length; k++) {
    const c = s[k];
    if (c === '\\') {
      const d = s[k + 1];
      const map = /** @type {Record<string, string>} */ ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' });
      if (d in map) { out += map[d]; k++; continue; }
      if (/[0-7]/.test(d)) {
        const oct = /^[0-7]{1,3}/.exec(s.slice(k + 1, k + 4))?.[0] ?? '0';
        out += String.fromCharCode(parseInt(oct, 8));
        k += oct.length;
        continue;
      }
      if (d === '\n' || d === '\r') { k++; continue; }
      continue;
    }
    if (c === '(') { depth++; if (depth === 1) continue; }
    if (c === ')') { depth--; if (depth === 0) return [out, k + 1]; }
    out += c;
  }
  return [out, k];
}
