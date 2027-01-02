import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const COMPRESSIBLE_EXT = /\.(?:js|mjs|css|svg|json|wasm)$/i;
const MIN_COMPRESS_BYTES = 1024;

function precompressAssets(): Plugin {
  let outDir = "dist";
  return {
    name: "nootion-precompress",
    apply: "build",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      const walk = (dir: string) => {
        if (!fs.existsSync(dir)) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
            continue;
          }
          if (!COMPRESSIBLE_EXT.test(entry.name)) continue;
          const raw = fs.readFileSync(full);
          if (raw.byteLength < MIN_COMPRESS_BYTES) continue;
          const br = brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 } });
          if (br.byteLength < raw.byteLength) fs.writeFileSync(`${full}.br`, br);
          const gz = gzipSync(raw, { level: 9 });
          if (gz.byteLength < raw.byteLength) fs.writeFileSync(`${full}.gz`, gz);
        }
      };
      walk(outDir);
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), precompressAssets()],
  // "@/…", which the shadcn command writes in the components it copies.
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          includeDependenciesRecursively: false,
          groups: [
            {
              name: "vendor-react",
              priority: 40,
              test: /node_modules\/(?:react|react-dom|react-router|react-router-dom|scheduler)\//,
            },
            {
              name: "vendor-query",
              priority: 30,
              test: /node_modules\/@tanstack\//,
            },
            {
              name: "vendor-ui",
              priority: 20,
              test: /node_modules\/(?:lucide-react|radix-ui|@radix-ui|motion|motion-dom|motion-utils|framer-motion|@floating-ui)\//,
            },
            {
              name: "vendor-editor",
              priority: 10,
              test: /node_modules\/(?:@tiptap|prosemirror|yjs|y-prosemirror|y-indexeddb|@hocuspocus|lib0)\//,
            },
          ],
        },
      },
    },
  },
  server: {
    port: 5174,
    strictPort: true,
    // The browser's own address reaches the server (not localhost:3000): its origin check then also accepts a device
    // of the local network opening the dev server.
    proxy: { "/api": { target: "http://localhost:3000", changeOrigin: false }, "/collab": { target: "ws://localhost:3000", ws: true } },
  },
});
