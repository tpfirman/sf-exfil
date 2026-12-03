import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * `pnpm --filter @sf-exfil/ui dev` serves the app with hot reload and proxies /api to a running
 * `sf exfil ui --no-open --port 4317`. Open the dev URL with the token from that command:
 * http://localhost:5173/#t=<token>
 */
export default defineConfig({
  plugins: [react()],
  base: './',
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false, target: 'es2022' },
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4317',
        changeOrigin: true,
        configure: (proxy) => {
          // The server only accepts its own origin; the dev server's origin is local too.
          proxy.on('proxyReq', (req) => req.removeHeader('origin'));
        },
      },
    },
  },
});
