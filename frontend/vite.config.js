import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: true,
    port: 5173,
    // Only used for `npm run dev` outside Docker. In compose, nginx proxies /api.
    proxy: {
      '/api': 'http://localhost:8080',
    },
  },
});
