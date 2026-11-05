import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
// @ts-expect-error The API is a plain Node module shared with the production server.
import { createApiMiddleware, disposeAgent } from './server/api.mjs';
// @ts-expect-error The model runtime is shared with the production server.
import { initModelRuntime } from './server/agent.mjs';
// @ts-expect-error Storage uses the same personal directory in both modes.
import { getStorageInfo } from './server/course-store.mjs';

export default defineConfig({
  plugins: [react(), {
    name: 'course-api',
    async configureServer(server) {
      const { directory } = await getStorageInfo();
      await initModelRuntime(directory);
      server.middlewares.use(createApiMiddleware());
      server.httpServer?.once('close', disposeAgent);
    },
    async configurePreviewServer(server) {
      const { directory } = await getStorageInfo();
      await initModelRuntime(directory);
      server.middlewares.use(createApiMiddleware());
      server.httpServer.once('close', disposeAgent);
    },
    closeBundle() { disposeAgent(); },
  }],
  server: { host: '127.0.0.1', port: 5173 },
  build: {
    // pdfjs 本体压缩后约 670kB（gzip 200kB），是 PDF 阅读器的固有体量，无法再拆。
    // 其余 chunk 都在 300kB 以下，这个阈值只用于压掉 pdfjs 的相关噪声提示。
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      output: {
        entryFileNames: 'assets/app.js',
        chunkFileNames: 'assets/[name].js',
        assetFileNames: 'assets/[name][extname]',
        // 按「体积 + 改动频率」拆第三方依赖，避免单个 app.js 接近 1.7MB。
        // 拆开后依赖未变时可命中浏览器缓存；分组顺序很重要（react-markdown 要先于 react 判断）。
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('pdfjs-dist')) return 'vendor-pdf';
          if (id.includes('@xyflow') || id.includes('dagre')) return 'vendor-graph';
          // katex / remark / rehype 互相引用，必须同组，否则会产生循环 chunk。
          if (id.includes('katex') || id.includes('react-markdown') || id.includes('remark-')
            || id.includes('rehype-') || id.includes('micromark') || id.includes('mdast')
            || id.includes('hast-util') || id.includes('unified') || id.includes('unist-')) return 'vendor-content';
          if (id.includes('lucide-react')) return 'vendor-icons';
          if (id.includes('react-dom') || id.includes('/react/') || id.includes('scheduler')) return 'vendor-react';
          // 其余小依赖交给 Rollup 归并：建一个兜底 chunk 会与上面的分组形成循环引用。
          return undefined;
        },
      },
    },
  },
});
