/**
 * Shared DOM renderer for the agent-status panel. Both status backends
 * (omkc-status SSE, kap-server WS) project their quite different event
 * schemas into the same row model below; the panel DOM never knows which
 * backend is feeding it. Untrusted strings go through `textContent` only.
 */

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el;
}

export interface AgentRowData {
  /** Display id (already shortened by the caller). */
  id: string;
  model?: string;
  /** Preformatted context counter, e.g. "12.3k/200k". */
  ctx?: string;
  phase: string;
  running?: boolean;
  done?: boolean;
  failed?: boolean;
  stale?: boolean;
  /** Render as an indented sub-agent row. */
  indent?: boolean;
  /** Corner badges, e.g. ["omkc", "wire"] or ["main"]. */
  badges?: string[];
}

const TOOL_LOG_LIMIT = 200;

export class AgentTable {
  private rows = new Map<string, HTMLElement>();

  setStatus(text: string): void {
    $('kapStatus').textContent = text;
  }

  /** Drop all rows and the tool log (used when switching backends). */
  clear(): void {
    this.rows.clear();
    $('kapAgents').textContent = '';
    $('kapTools').textContent = '';
  }

  upsert(key: string, d: AgentRowData): void {
    let el = this.rows.get(key);
    if (!el) {
      el = document.createElement('div');
      this.rows.set(key, el);
      $('kapAgents').appendChild(el);
    }
    el.className =
      'kap-agent' +
      (d.running ? ' running' : '') +
      (d.done ? ' done' : '') +
      (d.failed ? ' failed' : '') +
      (d.stale ? ' stale' : '') +
      (d.indent ? ' sub' : '');
    el.textContent = '';
    const aid = document.createElement('span');
    aid.className = 'aid';
    aid.textContent = (d.indent ? '↳ ' : '') + d.id;
    el.appendChild(aid);
    for (const b of d.badges ?? []) {
      const badge = document.createElement('span');
      badge.className = 'kbadge';
      badge.textContent = b;
      el.appendChild(badge);
    }
    const model = document.createElement('span');
    model.className = 'model';
    model.textContent = d.model ?? '';
    el.appendChild(model);
    const phase = document.createElement('span');
    phase.className = 'phase';
    phase.textContent = d.phase;
    el.appendChild(phase);
    const ctx = document.createElement('span');
    ctx.className = 'ctx';
    ctx.textContent = d.ctx ?? '';
    el.appendChild(ctx);
  }

  remove(key: string): void {
    const el = this.rows.get(key);
    if (el) {
      el.remove();
      this.rows.delete(key);
    }
  }

  logTool(name: string, detail: string, isError: boolean): void {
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
}

export function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

export function shortId(id: string): string {
  return id.length <= 12 ? id : `${id.slice(0, 6)}…${id.slice(-4)}`;
}
