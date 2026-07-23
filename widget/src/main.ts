import './style.css';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { MoaCard } from './bus';
import { StatusPanel } from './statusPanel';

// Hide-to-tray button (the frameless window has no native controls).
document.getElementById('hideBtn')?.addEventListener('click', () => {
  void getCurrentWindow().hide();
});

const card = new MoaCard();
card.wireFullButton();
void card.start();

const panel = new StatusPanel();
void panel.start();
