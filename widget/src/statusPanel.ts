/**
 * Agent-status source selection: omkc-status (preferred, folded state over
 * SSE) → kap-server WS (fallback, raw frames) → degraded hint. Re-evaluated
 * from the top whenever the active source is lost, so a later-started
 * omkc-status always wins back the panel.
 */
import { invoke } from '@tauri-apps/api/core';
import { AgentTable } from './agentsView';
import { OmkcStatusSource } from './omkcStatus';
import { KapWsSource, type KapServerInfo } from './kapWs';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class StatusPanel {
  private view = new AgentTable();

  async start(): Promise<void> {
    for (;;) {
      const status = await invoke<{ port: number } | null>('discover_omkc_status').catch(() => null);
      if (status) {
        this.view.clear();
        this.view.setStatus(`omkc-status :${status.port} · 连接中…`);
        await new OmkcStatusSource(this.view).run(status.port);
        continue;
      }
      const kap = await invoke<KapServerInfo | null>('discover_kap_server').catch(() => null);
      if (kap) {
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
