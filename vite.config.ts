import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// StarUp Web Console — 前端构建配置（产物输出到 web/dist，由后端静态托管）
export default defineConfig({
  root: 'web',
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3200',
        changeOrigin: true,
      },
    },
  },
});
