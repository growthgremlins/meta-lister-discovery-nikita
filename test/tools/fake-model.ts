// A fake model server for tests (task ai-5-conversation-runtime). It listens on loopback only and answers the two
// request shapes the runtime's adapters send: Anthropic's POST /v1/messages and OpenAI's POST /v1/chat/completions.
// It records every request (headers and body) and answers what the test scripts. It never calls a real model API.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export type FakeModelApi = 'anthropic' | 'openai';

export interface FakeModelRequest {
  api: FakeModelApi;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  // The parsed JSON body as the adapter sent it.
  body: Record<string, unknown>;
}

/** What the fake answers: the model text, or an HTTP status, a raw body, a delay or a stop reason. */
export interface FakeModelAnswer {
  text?: string;
  status?: number;
  raw?: string;
  delayMs?: number;
  /** Anthropic stop_reason (default end_turn) or OpenAI finish_reason (default stop). */
  stop?: string;
  /**
   * #489: the token usage the answer reports. Unset: Anthropic reports 1 input and 1 output token and OpenAI reports
   * none (as before); null: no usage at all. OpenAI's completion_tokens include the reasoning tokens.
   */
  usage?: { input: number; output: number; reasoning?: number } | null;
}

export type FakeModelHandler = (req: FakeModelRequest) => FakeModelAnswer | string;

export interface FakeModel {
  baseUrl: string;
  requests: FakeModelRequest[];
  /** Sets the answer for the next requests. A string is the model's text. */
  handle(fn: FakeModelHandler): void;
  /** Shortcut: every request gets this object as the model's JSON text. */
  answerJson(answer: Record<string, unknown>): void;
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function send(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

export async function startFakeModel(): Promise<FakeModel> {
  const requests: FakeModelRequest[] = [];
  let handler: FakeModelHandler = () => ({ status: 500, raw: '{"error":"no answer scripted"}' });

  const server = createServer((req, res) => {
    void (async () => {
      const path = req.url ?? '';
      const api: FakeModelApi | null = req.method === 'POST' && path === '/v1/messages' ? 'anthropic' : req.method === 'POST' && path === '/v1/chat/completions' ? 'openai' : null;
      const text = await readBody(req);
      if (!api) return send(res, 404, '{"error":"not found"}');
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return send(res, 400, '{"error":"not json"}');
      }
      const recorded: FakeModelRequest = { api, path, headers: { ...req.headers }, body };
      requests.push(recorded);
      const raw = handler(recorded);
      const answer: FakeModelAnswer = typeof raw === 'string' ? { text: raw } : raw;
      if (answer.delayMs) await new Promise((r) => setTimeout(r, answer.delayMs));
      if (answer.raw !== undefined) return send(res, answer.status ?? 200, answer.raw);
      if (answer.status && answer.status !== 200) return send(res, answer.status, '{"error":{"message":"scripted failure"}}');
      const out = answer.text ?? '';
      const model = typeof body['model'] === 'string' ? body['model'] : 'fake';
      if (api === 'anthropic') {
        return send(
          res,
          200,
          JSON.stringify({
            id: `msg_fake_${requests.length}`,
            type: 'message',
            role: 'assistant',
            model,
            content: [{ type: 'text', text: out }],
            stop_reason: answer.stop ?? 'end_turn',
            ...(answer.usage === null ? {} : { usage: answer.usage ? { input_tokens: answer.usage.input, output_tokens: answer.usage.output } : { input_tokens: 1, output_tokens: 1 } }),
          }),
        );
      }
      return send(
        res,
        200,
        JSON.stringify({
          id: `chatcmpl_fake_${requests.length}`,
          object: 'chat.completion',
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: out }, finish_reason: answer.stop ?? 'stop' }],
          ...(answer.usage
            ? { usage: { prompt_tokens: answer.usage.input, completion_tokens: answer.usage.output, total_tokens: answer.usage.input + answer.usage.output, completion_tokens_details: { reasoning_tokens: answer.usage.reasoning ?? 0 } } }
            : {}),
        }),
      );
    })().catch(() => {
      if (!res.headersSent) send(res, 500, '{"error":"fake failed"}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    handle(fn) {
      handler = fn;
    },
    answerJson(answer) {
      handler = () => JSON.stringify(answer);
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** The system prompt the adapter sent, for either API shape. */
export function systemOf(req: FakeModelRequest): string {
  if (req.api === 'anthropic') return String(req.body['system'] ?? '');
  const messages = (req.body['messages'] as { role: string; content: string }[] | undefined) ?? [];
  return messages.find((m) => m.role === 'system')?.content ?? '';
}

/** The non-system messages the adapter sent, for either API shape. */
export function turnsOf(req: FakeModelRequest): { role: string; content: string }[] {
  const messages = (req.body['messages'] as { role: string; content: string }[] | undefined) ?? [];
  return messages.filter((m) => m.role !== 'system');
}
