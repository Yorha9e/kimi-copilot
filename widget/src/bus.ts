/**
 * moamcp half of the card: discovers the Bus (via the Rust `discover_moa_bus`
 * command), picks a task, subscribes to its SSE stream, and renders the
 * debate card — a port of src/frontend.ts with the base URL parameterized and
 * a discovery/reconnect loop around it.
 */
import { invoke } from '@tauri-apps/api/core';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el;
}

interface AgentChip {
  id: string;
  tag: string;
  turns: number;
}

/** fetch with a short timeout — a hung Bus must read as "lost", not freeze the loop. */
async function fetchJson(url: string, timeoutMs = 1500): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export class MoaCard {
  private base = '';
  private es: EventSource | null = null;
  private taskId = '';
  private agents: AgentChip[] = [];
  private turns = 0;
  private rounds: string | number = '–';
  private lastRound = 0;
  private speaking: string | null = null;

  async start(): Promise<void> {
    for (;;) {
      const bus = await invoke<{ port: number } | null>('discover_moa_bus').catch(() => null);
      if (bus) {
        this.showBusRoot();
        await this.run(bus.port); // returns when the Bus is lost
        this.closeEs();
      } else {
        this.showBusWait();
        await sleep(3000);
      }
    }
  }

  // ---- discovery / connection loop ----

  private async run(port: number): Promise<void> {
    this.base = `http://127.0.0.1:${port}`;
    this.setBadge('connected', 'live');
    for (;;) {
      let tasks: string[];
      try {
        const data = (await fetchJson(`${this.base}/tasks`)) as { tasks?: string[] };
        tasks = data.tasks ?? [];
      } catch {
        this.setConn('○ bus lost');
        this.setBadge('bus lost', 'closed');
        return; // back to discovery
      }
      let taskId: string | null;
      if (tasks.length === 1) {
        taskId = tasks[0];
        this.hidePicker();
      } else {
        // 0 or many: let the user pick (0 shows an empty hint) and re-list periodically.
        taskId = await this.pickTask(tasks);
      }
      if (taskId === null) continue; // picker refreshed / no selection yet
      const busAlive = await this.subscribe(taskId);
      if (!busAlive) return; // back to discovery
      // otherwise the user asked to switch tasks → re-list
    }
  }

  private pickTask(tasks: string[]): Promise<string | null> {
    this.hideDebate();
    $('switchBtn').hidden = true;
    const picker = $('picker');
    picker.hidden = false;
    const list = $('pickerList');
    list.textContent = '';
    if (tasks.length === 0) {
      const hint = document.createElement('span');
      hint.className = 'hint';
      hint.textContent = '暂无活跃任务，等待中…';
      list.appendChild(hint);
      // No tasks yet: re-list after a delay (resolve null → loop re-fetches).
      return sleep(3000).then(() => null);
    }
    return new Promise((resolve) => {
      for (const id of tasks) {
        const btn = document.createElement('button');
        btn.className = 'task-item';
        btn.textContent = id;
        btn.addEventListener('click', () => resolve(id), { once: true });
        list.appendChild(btn);
      }
      // Periodic refresh of the list in case tasks come and go.
      sleep(5000).then(() => resolve(null));
    });
  }

  /** Open the SSE stream; resolves false when the Bus is lost, true on a task-switch request. */
  private subscribe(taskId: string): Promise<boolean> {
    this.taskId = taskId;
    this.resetState();
    this.showDebate();
    $('taskId').textContent = taskId;
    $('switchBtn').hidden = false;
    return new Promise((resolve) => {
      const es = new EventSource(`${this.base}/subscribe?task_id=${encodeURIComponent(taskId)}`);
      this.es = es;
      es.onopen = () => {
        this.setConn('● sse');
        setTimeout(() => {
          if (this.agents.length > 0 || this.es !== es) return;
          this.setBadge('waiting', '');
          const cfg = $('config');
          cfg.textContent = '';
          const hint = document.createElement('span');
          hint.className = 'hint';
          hint.textContent =
            'Connected, but no events for this task yet. The debate may not have started, or the Bus process restarted (event log is in-memory).';
          cfg.appendChild(hint);
        }, 3000);
      };
      es.onerror = () => this.setConn('○ reconnecting');
      es.onmessage = (m) => {
        try {
          this.onEvent(JSON.parse(m.data as string) as Record<string, unknown>);
        } catch {
          /* ignore malformed frames */
        }
      };
      // Health probe: EventSource reconnects on its own, but a dead Bus should
      // drop the whole card back to discovery instead of retrying forever.
      // Loss requires 3 CONSECUTIVE failures — one slow answer (or a busy
      // event loop on the Bus) must not tear down a healthy stream.
      let failures = 0;
      const health = setInterval(() => {
        void fetchJson(`${this.base}/tasks`)
          .then(() => {
            failures = 0;
          })
          .catch(() => {
            failures += 1;
            if (failures < 3) {
              this.setConn(`○ probe failed ${failures}/3`);
              return;
            }
            clearInterval(health);
            this.closeEs();
            this.setConn('○ bus lost');
            this.setBadge('bus lost', 'closed');
            resolve(false);
          });
      }, 3000);
      const switchBtn = $('switchBtn') as HTMLButtonElement;
      switchBtn.onclick = () => {
        clearInterval(health);
        this.closeEs();
        resolve(true);
      };
    });
  }

  private closeEs(): void {
    this.es?.close();
    this.es = null;
  }

  // ---- rendering (ported from src/frontend.ts) ----

  private setBadge(text: string, cls: string): void {
    const badge = $('badge');
    badge.textContent = text;
    badge.className = `badge ${cls}`;
  }

  private setConn(text: string): void {
    $('conn').textContent = text;
  }

  private setStage(n: number): void {
    for (let i = 0; i < 4; i++) {
      $(`st${i}`).className = 'step' + (i < n ? ' done' : i === n ? ' active' : '');
      if (i < 3) $(`lk${i}`).className = 'link' + (i < n ? ' done' : '');
    }
  }

  private renderConfig(extras?: Record<string, unknown>): void {
    const box = $('config');
    box.textContent = '';
    const row = (k: string, v: string) => {
      const s = document.createElement('span');
      s.appendChild(document.createTextNode(`${k} `));
      const b = document.createElement('b');
      b.textContent = v;
      s.appendChild(b);
      box.appendChild(s);
    };
    row('agents', String(this.agents.length));
    row('rounds', String(this.rounds));
    if (extras) {
      for (const k of Object.keys(extras)) {
        const raw = extras[k];
        if (raw == null) continue;
        let v = typeof raw === 'string' ? raw : JSON.stringify(raw);
        if (v.length > 80) v = `${v.slice(0, 80)}…`;
        row(k, v);
      }
    }
  }

  private renderAgents(): void {
    const box = $('agents');
    box.textContent = '';
    if (this.agents.length === 0) {
      const empty = document.createElement('span');
      empty.id = 'empty';
      empty.textContent = 'waiting for task_initialized…';
      box.appendChild(empty);
      return;
    }
    for (const a of this.agents) {
      const chip = document.createElement('span');
      chip.className = 'agent' + (a.id === this.speaking ? ' speaking' : '');
      chip.appendChild(document.createTextNode(a.id));
      const sub = document.createElement('span');
      sub.className = 'sub';
      const label =
        a.id === this.speaking ? 'speaking' : a.turns > 0 ? `${a.turns} turn${a.turns > 1 ? 's' : ''}` : 'waiting';
      sub.textContent = (a.tag ? `${a.tag} · ` : '') + label;
      chip.appendChild(sub);
      box.appendChild(chip);
    }
  }

  private setMeta(round: string | number, speaker: string | null): void {
    $('round').textContent = String(round);
    $('rounds').textContent = String(this.rounds);
    $('speaker').textContent = speaker ?? '–';
    $('turns').textContent = String(this.turns);
  }

  private addRoundSep(round: number): void {
    const div = document.createElement('div');
    div.className = 'round-sep';
    div.textContent = `Round ${round}`;
    $('transcript').appendChild(div);
  }

  private addTurn(who: string, round: number, turn: number, text: string, ts?: string): void {
    if (round !== this.lastRound) {
      this.lastRound = round;
      this.addRoundSep(round);
    }
    const div = document.createElement('div');
    div.className = 'turn';
    const head = document.createElement('div');
    head.className = 'head';
    const whoEl = document.createElement('span');
    whoEl.className = 'who';
    whoEl.textContent = who;
    const meta = document.createElement('span');
    meta.textContent = `round ${round} · turn ${turn}`;
    const tsEl = document.createElement('span');
    tsEl.textContent = ts ?? '';
    head.append(whoEl, meta, tsEl);
    const body = document.createElement('div');
    body.className = 'text';
    body.textContent = text || '';
    div.append(head, body);
    $('transcript').appendChild(div);
    div.scrollIntoView({ block: 'nearest' });
  }

  private bumpAgent(id: string): void {
    for (const a of this.agents) if (a.id === id) a.turns++;
  }

  private loadArchive(file: string, cb: (text: string) => void): void {
    fetch(`${this.base}/archive?task_id=${encodeURIComponent(this.taskId)}&file=${file}`)
      .then((r) => (r.ok ? r.text() : Promise.reject(r.status)))
      .then(cb)
      .catch(() => {});
  }

  private onClosed(e: Record<string, unknown>): void {
    this.speaking = null;
    this.renderAgents();
    this.setBadge('closed', 'closed');
    this.setStage(3);
    $('verdict').hidden = false;
    this.loadArchive('result.json', (text) => {
      let r: Record<string, unknown>;
      try {
        r = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }
      const body = $('verdictBody');
      body.textContent = '';
      const parts: Array<[string, string]> = [
        ['status', String(r.status ?? '–')],
        ['rounds', `${r.rounds_completed ?? '–'} / ${r.rounds_configured ?? '–'}`],
        ['turns', String(r.turns ?? '–')],
      ];
      parts.forEach(([k, v], i) => {
        if (i > 0) body.appendChild(document.createTextNode(' · '));
        body.appendChild(document.createTextNode(`${k} `));
        const b = document.createElement('b');
        b.textContent = v;
        body.appendChild(b);
      });
      $('verdictStats').textContent =
        `finished at ${r.finished_at ?? '–'} · archive: ${e.archive ?? `logs/${this.taskId}`}`;
      $('fullBtn').hidden = false;
    });
  }

  private onEvent(e: Record<string, unknown>): void {
    if (e.type === 'task_initialized') {
      const specs: Array<{ id: string; role?: string; model?: string }> =
        (e.agent_specs as Array<{ id: string; role?: string; model?: string }> | undefined) ??
        ((e.agents as string[] | undefined) ?? []).map((id) => ({ id }));
      this.agents = specs.map((s) => ({ id: s.id, tag: s.role ?? s.model ?? '', turns: 0 }));
      this.rounds = (e.rounds as number | undefined) ?? '–';
      this.speaking = null;
      this.renderAgents();
      this.renderConfig(e.extras as Record<string, unknown> | undefined);
      this.setMeta('–', null);
      this.setStage(0);
      this.setBadge('initialized', 'live');
    } else if (e.type === 'debate_started') {
      this.rounds = (e.rounds as number | undefined) ?? this.rounds;
      this.setMeta(1, null);
      this.setStage(1);
      this.setBadge('debating', 'live');
    } else if (e.type === 'turn_submitted') {
      this.turns++;
      this.bumpAgent(e.agent_id as string);
      this.speaking = null;
      this.addTurn(
        e.agent_id as string,
        e.round as number,
        e.turn as number,
        (e.excerpt as string) ?? '',
        e.ts as string | undefined,
      );
      this.renderAgents();
      this.setMeta(e.round as number, null);
    } else if (e.type === 'turn_advanced') {
      this.speaking = e.speaker as string;
      this.renderAgents();
      this.setMeta(e.round as number, e.speaker as string);
    } else if (e.type === 'debate_complete') {
      this.speaking = null;
      this.renderAgents();
      this.setStage(2);
      this.setBadge('debate complete', 'done');
      $('verdict').hidden = false;
      $('verdictBody').textContent =
        `Rounds: ${e.rounds ?? '–'} · Turns: ${e.turns ?? this.turns} — transcript archived on moa_complete.`;
    } else if (e.type === 'task_closed') {
      this.onClosed(e);
    }
  }

  // ---- section visibility / state ----

  private showBusWait(): void {
    $('busWait').hidden = false;
    $('busRoot').hidden = true;
  }

  private showBusRoot(): void {
    $('busWait').hidden = true;
    $('busRoot').hidden = false;
  }

  private hidePicker(): void {
    $('picker').hidden = true;
  }

  private hideDebate(): void {
    for (const id of ['progress', 'agentsCard', 'meta', 'verdict']) $(id).hidden = true;
    $('taskId').textContent = '';
  }

  private showDebate(): void {
    for (const id of ['progress', 'agentsCard', 'meta']) $(id).hidden = false;
    $('verdict').hidden = true;
    this.hidePicker();
  }

  private resetState(): void {
    this.agents = [];
    this.turns = 0;
    this.rounds = '–';
    this.lastRound = 0;
    this.speaking = null;
    $('transcript').textContent = '';
    $('verdictBody').textContent = '';
    $('verdictStats').textContent = '';
    $('fullBtn').hidden = true;
    this.setStage(0);
    this.setMeta('–', null);
    this.setBadge('connecting', '');
    this.setConn('');
    this.renderAgents();
    const cfg = $('config');
    cfg.textContent = '';
    const hint = document.createElement('span');
    hint.className = 'hint';
    hint.textContent = 'waiting for task_initialized…';
    cfg.appendChild(hint);
  }

  wireFullButton(): void {
    $('fullBtn').addEventListener('click', () => {
      $('fullBtn').hidden = true;
      this.loadArchive('events.jsonl', (text) => {
        $('transcript').textContent = '';
        this.lastRound = 0;
        for (const line of text.split('\n')) {
          if (!line) continue;
          try {
            const t = JSON.parse(line) as {
              speaker: string;
              round: number;
              turn: number;
              content: string;
              timestamp?: string;
            };
            this.addTurn(t.speaker, t.round, t.turn, t.content, t.timestamp);
          } catch {
            /* skip malformed lines */
          }
        }
      });
    });
  }
}
