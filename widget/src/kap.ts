/**
 * kap-server half of the card: discovers a running kap-server (via the Rust
 * `discover_kap_server` command), lists sessions through the Rust proxy
 * (`kap_list_sessions` — the webview cannot call kap-server REST directly
 * because kap-server sends no CORS headers), then streams live agent state
 * over the `/api/v1/ws` WebSocket (WebSocket is not subject to CORS, so the
 * frontend connects directly; the bearer token rides the subprotocol because
 * the webview cannot set upgrade headers).
 */
import { invoke } from '@tauri-apps/api/core';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el;
}

interface KapServerInfo {
  host: string;
  port: number;
  token: string;
}

interface SessionListEnvelope {
  code?: number;
  data?: { items?: Array<{ id: string }> } | null;
}

interface AgentRow {
  el: HTMLElement;
  model: HTMLElement;
  ctx: HTMLElement;
  phase: HTMLElement;
}

interface WsFrame {
  type?: string;
  payload?: Record<string, unknown>;
}

const TOOL_LOG_LIMIT = 200;

export class KapPanel {
  private rows = new Map<string, AgentRow>();
  /** toolCallId → tool name, so tool.result lines can name the call. */
  private toolNames = new Map<string, string>();
  private ws: WebSocket | null = null;

  async start(): Promise<void> {
    for (;;) {
      const kap = await invoke<KapServerInfo | null>('discover_kap_server').catch(() => null);
      if (kap) {
        await this.run(kap); // returns when the server is lost / session flow breaks
      } else {
        this.closeWs();
        this.setStatus('未检测到 kap-server（omkc web）— agent 状态不可用');
        await sleep(3000);
      }
    }
  }

  private async run(kap: KapServerInfo): Promise<void> {
    this.setStatus(`kap-server ${kap.host}:${kap.port} · 获取会话…`);
    // Wait for a session to appear (retry every 10s when the server has none).
    let sessionId: string | null = null;
    while (sessionId === null) {
      sessionId = await this.latestSession(kap);
      if (sessionId === null) {
        this.setStatus('等待会话…（每 10s 重试）');
        await sleep(10_000);
      }
    }
    this.setStatus(`session ${sessionId}`);
    await this.streamLoop(kap, sessionId); // returns when the server should be re-discovered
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
      this.setStatus(`获取会话失败：${String(err)}`);
      await sleep(3000);
      return null;
    }
  }

  /** Connect → client_hello → render frames; reconnect with 3s backoff until re-discovery. */
  private async streamLoop(kap: KapServerInfo, sessionId: string): Promise<void> {
    for (;;) {
      const alive = await this.streamOnce(kap, sessionId);
      if (!alive) return; // server probe failed → outer loop re-discovers
      this.setStatus(`ws 断开，3s 后重连…`);
      await sleep(3000);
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
        this.setStatus(`session ${sessionId} · ● ws`);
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

  private closeWs(): void {
    this.ws?.close();
    this.ws = null;
  }

  // ---- frame rendering ----

  private onFrame(frame: WsFrame): void {
    const type = frame.type ?? '';
    const p = frame.payload ?? {};
    if (type === 'agent.status.updated') {
      const agentId = String(p.agentId ?? p.agent_id ?? 'main');
      const row = this.ensureRow(agentId);
      if (typeof p.model === 'string') row.model.textContent = p.model;
      const ctx = p.contextTokens;
      const max = p.maxContextTokens;
      if (typeof ctx === 'number') {
        row.ctx.textContent = typeof max === 'number' ? `${fmtTokens(ctx)}/${fmtTokens(max)}` : fmtTokens(ctx);
      }
      const phase = p.phase as { kind?: string } | undefined;
      if (phase && typeof phase.kind === 'string') {
        row.phase.textContent = phase.kind;
        row.el.classList.toggle('running', phase.kind !== 'idle');
      }
    } else if (
      type === 'subagent.spawned' ||
      type === 'subagent.started' ||
      type === 'subagent.completed' ||
      type === 'subagent.failed'
    ) {
      const id = String(p.subagentId ?? '?');
      const row = this.ensureRow(id);
      if (type === 'subagent.spawned') {
        if (typeof p.modelAlias === 'string') row.model.textContent = p.modelAlias;
        row.phase.textContent = 'spawned';
      } else if (type === 'subagent.started') {
        row.phase.textContent = 'running';
        row.el.classList.add('running');
      } else if (type === 'subagent.completed') {
        row.phase.textContent = 'done';
        row.el.classList.remove('running');
        row.el.classList.add('done');
      } else {
        row.phase.textContent = 'failed';
        row.el.classList.remove('running');
        row.el.classList.add('failed');
      }
    } else if (type === 'tool.call.started') {
      const name = String(p.name ?? '?');
      if (typeof p.toolCallId === 'string') this.toolNames.set(p.toolCallId, name);
      this.logTool(name, typeof p.description === 'string' ? p.description : '', false);
    } else if (type === 'tool.result') {
      const isError = p.isError === true;
      const name = typeof p.toolCallId === 'string' ? (this.toolNames.get(p.toolCallId) ?? 'tool') : 'tool';
      let out = typeof p.output === 'string' ? p.output : JSON.stringify(p.output ?? '');
      if (out.length > 120) out = `${out.slice(0, 120)}…`;
      this.logTool(name, out, isError);
    }
  }

  private ensureRow(agentId: string): AgentRow {
    const existing = this.rows.get(agentId);
    if (existing) return existing;
    const el = document.createElement('div');
    el.className = 'kap-agent';
    const aid = document.createElement('span');
    aid.className = 'aid';
    aid.textContent = shortId(agentId);
    const model = document.createElement('span');
    model.className = 'model';
    const phase = document.createElement('span');
    phase.className = 'phase';
    phase.textContent = '–';
    const ctx = document.createElement('span');
    ctx.className = 'ctx';
    el.append(aid, model, phase, ctx);
    $('kapAgents').appendChild(el);
    const row: AgentRow = { el, model, ctx, phase };
    this.rows.set(agentId, row);
    return row;
  }

  private logTool(name: string, detail: string, isError: boolean): void {
    const box = $('kapTools');
    const line = document.createElement('div');
    line.className = 'tool-line' + (isError ? ' error' : '');
    const nameEl = document.createElement('span');
    nameEl.className = 'tname';
    nameEl.textContent = (isError ? '✗ ' : '▶ ') + name;
    line.appendChild(nameEl);
    if (detail) {
      const desc = document.createElement('span');
      desc.className = isError ? 'tout' : 'tdesc';
      desc.textContent = ` ${detail}`;
      line.appendChild(desc);
    }
    box.appendChild(line);
    while (box.childElementCount > TOOL_LOG_LIMIT) box.firstElementChild?.remove();
    box.scrollTop = box.scrollHeight;
  }

  private setStatus(text: string): void {
    $('kapStatus').textContent = text;
  }
}

function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function shortId(id: string): string {
  return id.length <= 12 ? id : `${id.slice(0, 6)}…${id.slice(-4)}`;
}
