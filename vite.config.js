import { defineConfig } from 'vite';
import { resolve } from 'path';
import { assetsDiskPlugin } from './scripts/assetsDiskPlugin.js';

// Same URLs as the import maps in the HTML pages. The public server proxies Vite
// but does not serve /node_modules/.vite, so prebundled deps 404 and the page never starts.
const CDN_IMPORTS = {
  three: 'https://unpkg.com/three@0.160.0/build/three.module.js',
  'mindar-face-three': 'https://cdn.jsdelivr.net/npm/mind-ar@1.2.5/dist/mindar-face-three.prod.js',
  '@pixiv/three-vrm': 'https://cdn.jsdelivr.net/npm/@pixiv/three-vrm@2.1.3/lib/three-vrm.module.js',
};

function cdnImportsPlugin() {
  return {
    name: 'cdn-imports',
    enforce: 'pre',
    resolveId(id) {
      if (CDN_IMPORTS[id]) return { id: CDN_IMPORTS[id], external: true };
      if (id.startsWith('three/addons/')) {
        const rest = id.slice('three/addons/'.length);
        return { id: `https://unpkg.com/three@0.160.0/examples/jsm/${rest}`, external: true };
      }
      return null;
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [cdnImportsPlugin(), assetsDiskPlugin()],
  optimizeDeps: {
    exclude: ['three', 'mindar-face-three', '@pixiv/three-vrm'],
  },
  server: {
    allowedHosts: ['video.lovetoreads.com']
  },
  build: {
    outDir: 'dist',
    // NOTE: minification disabled intentionally for diagnostic clarity.
    // MindAR bundles its own @mediapipe/tasks-vision WASM + Emscripten glue; any
    // aggressive property/identifier mangling can break WebAssembly import name
    // matching and trigger LinkError on instantiate (see prior _emval_new_array
    // and __cxa_allocate_exception crashes). Once this build is confirmed
    // stable, you can re-enable `minify: 'esbuild'` as a lower-risk option.
    minify: false,
    sourcemap: true,
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        legacyIndex: resolve(__dirname, 'legacy-index.html'),
        models: resolve(__dirname, 'models.html'),
        settings: resolve(__dirname, 'settings.html'),
        cameras: resolve(__dirname, 'cameras.html'),
        faceFollow: resolve(__dirname, 'face-follow.html'),
        record: resolve(__dirname, 'record.html'),
        podcastSplit: resolve(__dirname, 'podcast-split.html'),
      },
      output: {
        entryFileNames: 'assets/app.[hash].js',
        chunkFileNames: 'assets/[hash].js',
        assetFileNames: 'assets/[hash].[ext]',
      },
    },
    copyPublicDir: true,
  },
  publicDir: 'public',
});
