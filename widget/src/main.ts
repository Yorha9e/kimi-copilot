import './style.css';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { MoaCard } from './bus';
import { KapPanel } from './kap';

// Hide-to-tray button (the frameless window has no native controls).
document.getElementById('hideBtn')?.addEventListener('click', () => {
  void getCurrentWindow().hide();
});

const card = new MoaCard();
card.wireFullButton();
void card.start();

const kap = new KapPanel();
void kap.start();
