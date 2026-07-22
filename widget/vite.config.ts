import { defineConfig } from 'vite';

// Tauri expects a fixed dev port and relative asset paths inside the webview.
export default defineConfig({
  base: './',
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
  },
  build: {
    target: 'es2022',
  },
});
