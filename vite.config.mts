import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  base: './',
  server: {
    // Development-only performance diagnostics also appear in the npm run dev terminal.
    forwardConsole: { logLevels: ['warn', 'error', 'info'] },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
