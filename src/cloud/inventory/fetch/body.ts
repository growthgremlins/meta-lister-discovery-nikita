import type { IncomingMessage } from 'node:http';
import { pipeline, Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import type { Encoding } from './content.js';
import { FetchError } from './errors.js';

export interface ReadOptions {
  href: string;
  /** Largest decoded body. */
  max: number;
  /** Cut the body at `max` and return what arrived instead of failing with TOO_LARGE. */
  truncate: boolean;
  encoding: Encoding;
  /** The body is itself a gzip file (a .xml.gz sitemap), unpacked after any content coding. */
  gunzipFile: boolean;
}

export interface Body {
  body: Buffer;
  truncated: boolean;
}

function byteLimit(limit: number, overflow: () => Error): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      seen += chunk.length;
      if (seen > limit) done(overflow());
      else done(null, chunk);
    },
  });
}

/**
 * Reads a response body, decoding it on the way and counting the decoded bytes, so a compressed bomb is stopped as soon
 * as it passes the limit rather than after it has filled memory. The compressed side is limited as well, slightly above
 * the decoded limit, so a stream that inflates to almost nothing cannot be sent forever.
 *
 * Errors: FetchError TOO_LARGE; FetchError NETWORK_ERROR when the body cannot be decoded (not worth retrying); the raw
 * error when the connection broke (the caller decides about retrying).
 */
export async function readBody(res: IncomingMessage, o: ReadOptions): Promise<Body> {
  const tooLarge = () => new FetchError('TOO_LARGE', o.href, `response body is larger than ${o.max} bytes`);
  let rawLimitHit: FetchError | null = null;
  let connectionBroke = false;
  res.on('error', () => (connectionBroke = true));
  res.on('aborted', () => (connectionBroke = true));

  const stages: Transform[] = [];
  if (!o.truncate) stages.push(byteLimit(o.max + Math.floor(o.max / 8) + 1024, () => (rawLimitHit = tooLarge())));
  if (o.encoding === 'gzip') stages.push(createGunzip());
  if (o.encoding === 'deflate') stages.push(createInflate());
  if (o.encoding === 'br') stages.push(createBrotliDecompress());
  if (o.gunzipFile && o.encoding !== 'gzip') stages.push(createGunzip());
  if (stages.length === 0) stages.push(new Transform({ transform: (chunk, _e, done) => done(null, chunk) }));
  pipeline([res, ...stages], () => {
    // Errors reach the loop below through the last stage; this callback only keeps them from going unhandled.
  });

  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  try {
    for await (const chunk of stages.at(-1)! as AsyncIterable<Buffer>) {
      if (size + chunk.length > o.max) {
        if (!o.truncate) throw tooLarge();
        chunks.push(chunk.subarray(0, o.max - size));
        size = o.max;
        truncated = true;
        break;
      }
      chunks.push(chunk);
      size += chunk.length;
    }
  } catch (error) {
    if (rawLimitHit) throw rawLimitHit;
    if (error instanceof FetchError) throw error;
    const code = (error as { code?: unknown }).code;
    if (connectionBroke || code === 'ERR_STREAM_PREMATURE_CLOSE' || code === 'ECONNRESET') throw error;
    throw new FetchError('NETWORK_ERROR', o.href, `response body could not be decoded (${o.encoding})`, { cause: error });
  }
  return { body: Buffer.concat(chunks, size), truncated };
}
