/**
 * kap-server WS backend (fallback agent-state source, used when omkc-status
 * is unreachable): sessions are listed through the Rust proxy
 * (`kap_list_sessions` — the webview cannot call kap-server REST directly
 * because kap-server sends no CORS headers), then live agent state streams
 * over `/api/v1/ws` (WebSocket is not CORS-gated, so the frontend connects
 * directly; the bearer token rides the subprotocol because the webview
 * cannot set upgrade headers).
 */
import { invoke } from '@tauri-apps/api/core';
import { AgentTable, fmtTokens, shortId } from './agentsView';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface KapServerInfo {
  host: string;
  port: number;
  token: string;
}

interface SessionListEnvelope {
  code?: number;
  data?: { items?: Array<{ id: string }> } | null;
}

interface WsFrame {
  type?: string;
  payload?: Record<string, unknown>;
}

export class KapWsSource {
  /** toolCallId → tool name, so tool.result lines can name the call. */
  private toolNames = new Map<string, string>();
  private ws: WebSocket | null = null;

  constructor(private view: AgentTable) {}

  /**
   * Run the kap-server path until the server should be re-discovered:
   * wait for a session (10s retries), then stream with 3s reconnect backoff.
   */
  async run(kap: KapServerInfo): Promise<void> {
    this.view.setStatus(`kap-server ${kap.host}:${kap.port} · 获取会话…`);
    let sessionId: string | null = null;
    while (sessionId === null) {
      sessionId = await this.latestSession(kap);
      if (sessionId === null) {
        this.view.setStatus('等待会话…（每 10s 重试）');
        await sleep(10_000);
      }
    }
    for (;;) {
      const alive = await this.streamOnce(kap, sessionId);
      if (!alive) return; // server probe failed → caller re-discovers
      this.view.setStatus('ws 断开，3s 后重连…');
      await sleep(3000);
    }
  }

  /** Newest session id via the Rust REST proxy, or null when none / on error. */
  private async latestSession(kap: KapServerInfo): Promise<string | null> {
    try {
      const env = await invoke<SessionListEnvelope>('kap_list_sessions', {
        host: kap.host,
        port: kap.port,
        token: kap.token,
      });
      return env.data?.items?.[0]?.id ?? null;
    } catch (err) {
      this.view.setStatus(`获取会话失败：${String(err)}`);
      await sleep(3000);
      return null;
    }
  }

  /**
   * One WS session. Resolves true on a plain socket close (caller reconnects),
   * false when the server no longer answers discovery (caller re-discovers).
   */
  private streamOnce(kap: KapServerInfo, sessionId: string): Promise<boolean> {
    return new Promise((resolve) => {
      const proto = `kimi-code.bearer.${kap.token}`;
      const ws = new WebSocket(`ws://${kap.host}:${kap.port}/api/v1/ws`, proto);
      this.ws = ws;
      ws.onopen = () => {
        this.view.setStatus(`kap-server :${kap.port} · session ${shortId(sessionId)} · ● ws`);
        ws.send(
          JSON.stringify({
            type: 'client_hello',
            id: crypto.randomUUID(),
            // No `transcript` field: subscribing to transcript grades would
            // suppress the raw session_event types this panel renders.
            payload: { client_id: 'moa-card', subscriptions: [sessionId] },
          }),
        );
      };
      ws.onmessage = (m) => {
        try {
          this.onFrame(JSON.parse(m.data as string) as WsFrame);
        } catch {
          /* ignore malformed frames */
        }
      };
      ws.onclose = () => {
        if (this.ws === ws) this.ws = null;
        // Distinguish "socket dropped" from "server gone" with one probe.
        invoke<KapServerInfo | null>('discover_kap_server')
          .then((found) => resolve(found !== null))
          .catch(() => resolve(false));
      };
      ws.onerror = () => {
        // onclose follows; nothing to do here.
      };
    });
  }

  private onFrame(frame: WsFrame): void {
    const type = frame.type ?? '';
    const p = frame.payload ?? {};
    if (type === 'agent.status.updated') {
      const agentId = String(p.agentId ?? p.agent_id ?? 'main');
      const phase = p.phase as { kind?: string } | undefined;
      const kind = phase && typeof phase.kind === 'string' ? phase.kind : undefined;
      const ctx = p.contextTokens;
      const max = p.maxContextTokens;
      this.view.upsert(`kap:${agentId}`, {
        id: shortId(agentId),
        model: typeof p.model === 'string' ? p.model : undefined,
        ctx:
          typeof ctx === 'number'
            ? typeof max === 'number'
              ? `${fmtTokens(ctx)}/${fmtTokens(max)}`
              : fmtTokens(ctx)
            : undefined,
        phase: kind ?? '–',
        running: kind !== undefined && kind !== 'idle',
      });
    } else if (
      type === 'subagent.spawned' ||
      type === 'subagent.started' ||
      type === 'subagent.completed' ||
      type === 'subagent.failed'
    ) {
      const id = String(p.subagentId ?? '?');
      const key = `kap:${id}`;
      if (type === 'subagent.spawned') {
        this.view.upsert(key, {
          id: shortId(id),
          model: typeof p.modelAlias === 'string' ? p.modelAlias : undefined,
          phase: 'spawned',
        });
      } else if (type === 'subagent.started') {
        this.view.upsert(key, { id: shortId(id), phase: 'running', running: true });
      } else if (type === 'subagent.completed') {
        this.view.upsert(key, { id: shortId(id), phase: 'done', done: true });
      } else {
        this.view.upsert(key, { id: shortId(id), phase: 'failed', failed: true });
      }
    } else if (type === 'tool.call.started') {
      const name = String(p.name ?? '?');
      if (typeof p.toolCallId === 'string') this.toolNames.set(p.toolCallId, name);
      this.view.logTool(name, typeof p.description === 'string' ? p.description : '', false);
    } else if (type === 'tool.result') {
      const isError = p.isError === true;
      const name = typeof p.toolCallId === 'string' ? (this.toolNames.get(p.toolCallId) ?? 'tool') : 'tool';
      let out = typeof p.output === 'string' ? p.output : JSON.stringify(p.output ?? '');
      if (out.length > 120) out = `${out.slice(0, 120)}…`;
      this.view.logTool(name, out, isError);
    }
  }
}
