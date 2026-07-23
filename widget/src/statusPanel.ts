/**
 * Agent-status source selection: omkc-status (preferred, folded state over
 * SSE) → kap-server WS (fallback, raw frames) → degraded hint. Re-evaluated
 * from the top whenever the active source is lost, so a later-started
 * omkc-status always wins back the panel.
 *
 * Anti-flap discipline:
 *  - A healthy stream is never rebuilt: OmkcStatusSource only returns after
 *    3 consecutive health-probe failures, and the panel does NOT clear the
 *    rendered rows on reconnect (the next snapshot replaces them) — a
 *    reconnect is a status-line change, not a full re-render.
 *  - Reconnects after a stream that never delivered data (service up but
 *    mid-scan, probes timing out) back off exponentially (3s → 60s cap)
 *    instead of hot-looping connect/disconnect.
 */
import { invoke } from '@tauri-apps/api/core';
import { AgentTable } from './agentsView';
import { OmkcStatusSource } from './omkcStatus';
import { KapWsSource, type KapServerInfo } from './kapWs';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const BACKOFF_BASE_MS = 3000;
const BACKOFF_CAP_MS = 60_000;

export class StatusPanel {
  private view = new AgentTable();
  /** Consecutive omkc-status attempts that died without ever receiving data. */
  private dryAttempts = 0;

  async start(): Promise<void> {
    for (;;) {
      const status = await invoke<{ port: number } | null>('discover_omkc_status').catch(() => null);
      if (status) {
        this.view.setStatus(`omkc-status :${status.port} · 连接中…`);
        const hadData = await new OmkcStatusSource(this.view).run(status.port);
        if (hadData) {
          this.dryAttempts = 0;
          continue; // proven-good stream lost → reconnect right away
        }
        this.dryAttempts += 1;
        const delay = Math.min(BACKOFF_BASE_MS * 2 ** (this.dryAttempts - 1), BACKOFF_CAP_MS);
        this.view.setStatus(`omkc-status 无响应，${Math.round(delay / 1000)}s 后重试…`);
        await sleep(delay);
        continue;
      }
      const kap = await invoke<KapServerInfo | null>('discover_kap_server').catch(() => null);
      if (kap) {
        this.dryAttempts = 0;
        this.view.clear();
        await new KapWsSource(this.view).run(kap);
        continue;
      }
      this.view.clear();
      this.view.setStatus('未检测到 kap-server（omkc web）— agent 状态不可用');
      await sleep(3000);
    }
  }
}
