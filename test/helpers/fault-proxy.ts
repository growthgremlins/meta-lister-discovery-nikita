import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { startHttpServer } from '../../src/shared/http.js';

/**
 * Programmable HTTP proxy for fault injection, kept out of product code. Put it between the worker and the cloud, or
 * between the worker's browser and testmarket, and tell it to misbehave for matching requests:
 *   drop_after_upstream  - the upstream fully handles the request, then the client connection is cut (lost ack)
 *   hold_after_upstream  - the upstream handles it, the client never gets an answer (hang; used to crash mid-send)
 *   drop_before_upstream - the request never reaches the upstream (lost request)
 */
export type FaultMode = 'drop_after_upstream' | 'hold_after_upstream' | 'drop_before_upstream';

export interface FaultRule {
  method?: string;
  path: RegExp;
  mode: FaultMode;
  times: number;
}

export interface FaultProxy {
  url: string;
  add(rule: FaultRule): void;
  clear(): void;
  hits(): { method: string; path: string; mode: FaultMode }[];
  close(): Promise<void>;
}

export async function createFaultProxy(targetUrl: string): Promise<FaultProxy> {
  const target = new URL(targetUrl);
  const rules: (FaultRule & { used: number })[] = [];
  const hits: { method: string; path: string; mode: FaultMode }[] = [];
  const held = new Set<Socket>();

  const pickRule = (req: IncomingMessage) => {
    const pathname = (req.url ?? '/').split('?')[0]!;
    const rule = rules.find((r) => r.used < r.times && (!r.method || r.method === req.method) && r.path.test(pathname));
    if (rule) {
      rule.used++;
      hits.push({ method: req.method ?? '', path: pathname, mode: rule.mode });
    }
    return rule;
  };

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    const rule = pickRule(req);
    if (rule?.mode === 'drop_before_upstream') {
      req.socket.destroy();
      return;
    }
    const upstream = httpRequest(
      { protocol: target.protocol, hostname: target.hostname, port: target.port, method: req.method, path: req.url, headers: { ...req.headers, host: target.host } },
      (upstreamRes) => {
        if (rule) {
          upstreamRes.resume();
          upstreamRes.on('end', () => {
            if (rule.mode === 'drop_after_upstream') req.socket.destroy();
            else held.add(req.socket);
          });
          return;
        }
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstream.on('error', () => req.socket.destroy());
    req.pipe(upstream);
  };

  const server = await startHttpServer(handler);
  return {
    url: server.url,
    add: (rule) => rules.push({ ...rule, used: 0 }),
    clear: () => {
      rules.length = 0;
    },
    hits: () => [...hits],
    close: async () => {
      for (const socket of held) socket.destroy();
      await server.close();
    },
  };
}
