import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5174,
    strictPort: true,
    // The browser's own address reaches the server (not localhost:3000): its origin check then also accepts a device
    // of the local network opening the dev server.
    proxy: { "/api": { target: "http://localhost:3000", changeOrigin: false }, "/collab": { target: "ws://localhost:3000", ws: true } },
  },
});
