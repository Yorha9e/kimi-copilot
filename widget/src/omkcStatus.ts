/**
 * omkc-status backend (preferred agent-state source): consumes the read-only
 * status service's SSE stream at `GET /events` — a first `snapshot` frame
 * carrying the full folded state table, then per-agent `agent` frames with
 * the whole AgentState on every update (15s heartbeats keep the stream
 * alive). CORS is `*` on the service, so the webview connects directly.
 *
 * Unlike the kap-server WS path (raw event frames), omkc-status hands us an
 * already-folded per-agent state table (`fold.ts` AgentState), so rendering
 * is an upsert of whatever the latest state says, not an event reduction.
 * The tool log is derived by diffing `lastToolCall` between consecutive
 * agent states: a new `ts` means a new call; a newly-set `isError` on the
 * same `ts` is its result (the schema carries no result text, only the flag).
 */
import { AgentTable, fmtTokens, shortId } from './agentsView';

interface ToolCallInfo {
  name: string;
  ts: number;
  description?: string;
  isError?: boolean;
}

interface SubagentEntry {
  subagentId: string;
  name?: string;
  status: string;
  contextTokens?: number;
}

/** Mirrors omkc-status `AgentState` (src/fold.ts) — only the fields the card reads. */
interface AgentState {
  sessionId: string;
  agentId: string;
  kind?: string;
  model?: string;
  contextTokens?: number;
  maxContextTokens?: number;
  phase?: string;
  busy: boolean;
  lastToolCall?: ToolCallInfo;
  subagents: SubagentEntry[];
  source: 'wire' | 'omkc';
  stale: boolean;
  /** Present on newer omkc-status builds; absent ones just lose the badge. */
  home?: 'omkc' | 'kimi-code';
}

interface Snapshot {
  type: 'snapshot';
  sources?: { omkc?: { connected?: boolean } };
  agents?: AgentState[];
}

export class OmkcStatusSource {
  /** agentKey → `${lastToolCall.ts}:${isError ?? ''}` already rendered. */
  private toolSeen = new Map<string, string>();

  constructor(private view: AgentTable) {}

  /**
   * Stream until the service is declared lost. Loss requires 3 CONSECUTIVE
   * health-probe failures (3s interval): omkc-status runs on a single event
   * loop that can block for seconds (periodic rescans) to minutes (initial
   * scan), and a single timed-out probe must not tear down a healthy stream.
   * Resolves with whether any data was ever received — the caller reconnects
   * immediately after a proven-good stream, but backs off when the service
   * never answered (likely mid-scan).
   */
  run(port: number): Promise<boolean> {
    const base = `http://127.0.0.1:${port}`;
    return new Promise((resolve) => {
      let done = false;
      let hadData = false;
      let failures = 0;
      const es = new EventSource(`${base}/events`);
      const health = setInterval(() => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 1500);
        fetch(`${base}/health`, { signal: ctrl.signal })
          .then((r) => {
            if (!r.ok) throw new Error(String(r.status));
            failures = 0;
          })
          .catch(() => {
            failures += 1;
            if (failures >= 3) {
              finish('omkc-status 丢失');
            } else if (!done) {
              this.view.setStatus(`omkc-status :${port} · 探针失败 ${failures}/3`);
            }
          })
          .finally(() => clearTimeout(timer));
      }, 3000);
      const finish = (reason: string): void => {
        if (done) return;
        done = true;
        clearInterval(health);
        es.close();
        this.view.setStatus(reason);
        resolve(hadData);
      };
      es.addEventListener('snapshot', (m) => {
        try {
          const snap = JSON.parse((m as MessageEvent).data as string) as Snapshot;
          hadData = true;
          failures = 0;
          this.view.clear();
          this.toolSeen.clear();
          for (const agent of snap.agents ?? []) this.applyAgent(agent);
          const omkc = snap.sources?.omkc?.connected === true ? 'omkc 源已连接' : 'omkc 源未连接';
          this.view.setStatus(`omkc-status :${port} · ● sse · ${omkc}`);
        } catch {
          /* ignore malformed frames */
        }
      });
      es.addEventListener('agent', (m) => {
        try {
          hadData = true;
          this.applyAgent(JSON.parse((m as MessageEvent).data as string) as AgentState);
        } catch {
          /* ignore malformed frames */
        }
      });
      es.onopen = () => {
        if (!done) this.view.setStatus(`omkc-status :${port} · ● sse`);
      };
      es.onerror = () => {
        // Status only: EventSource retries on its own; teardown is decided
        // exclusively by the hysteresed health probe above.
        if (!done) this.view.setStatus(`omkc-status :${port} · ○ reconnecting`);
      };
    });
  }

  private applyAgent(a: AgentState): void {
    const key = `${a.sessionId}:${a.agentId}`;
    const badges: string[] = [];
    if (a.kind === 'main') badges.push('main');
    if (a.home) badges.push(a.home);
    badges.push(a.source);
    this.view.upsert(key, {
      id: shortId(a.agentId),
      model: a.model,
      ctx:
        typeof a.contextTokens === 'number'
          ? typeof a.maxContextTokens === 'number'
            ? `${fmtTokens(a.contextTokens)}/${fmtTokens(a.maxContextTokens)}`
            : fmtTokens(a.contextTokens)
          : undefined,
      phase: a.phase ?? (a.busy ? 'busy' : 'idle'),
      running: a.busy,
      stale: a.stale,
      badges,
    });
    for (const sub of a.subagents ?? []) {
      this.view.upsert(`${key}/${sub.subagentId}`, {
        id: shortId(sub.subagentId),
        model: sub.name,
        ctx: typeof sub.contextTokens === 'number' ? fmtTokens(sub.contextTokens) : undefined,
        phase: sub.status,
        running: sub.status === 'running' || sub.status === 'started',
        done: sub.status === 'completed',
        failed: sub.status === 'failed' || sub.status === 'killed',
        indent: true,
      });
    }
    this.diffToolCall(key, a.lastToolCall);
  }

  /** Emit tool-log lines when the folded lastToolCall advances. */
  private diffToolCall(key: string, call: ToolCallInfo | undefined): void {
    if (!call) return;
    const sig = `${call.ts}:${call.isError ?? ''}`;
    const prev = this.toolSeen.get(key);
    if (prev === sig) return;
    const prevTs = prev?.split(':')[0];
    if (prevTs !== String(call.ts)) {
      // New call.
      let desc = call.description ?? '';
      if (desc.length > 120) desc = `${desc.slice(0, 120)}…`;
      this.view.logTool(call.name, desc, false);
    } else if (call.isError !== undefined) {
      // Result landed on the call we already logged (no result text in the schema).
      this.view.logTool(call.name, call.isError ? 'error' : 'ok', call.isError === true);
    }
    this.toolSeen.set(key, sig);
  }
}
