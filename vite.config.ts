import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  // Relative base so the app works when hosted in a sub-folder (e.g. GitHub Pages).
  base: "./",
  build: {
    // pdf.js is large by nature; it is split out below so this is not a regression.
    chunkSizeWarningLimit: 800,
    rollupOptions: {
      output: {
        manualChunks: { pdfjs: ["pdfjs-dist/legacy/build/pdf.mjs"] }
      }
    }
  },
  plugins: [
    react(),
    VitePWA({
      registerType: "autoUpdate",
      includeAssets: ["favicon.svg", "apple-touch-icon.png"],
      manifest: {
        id: "./",
        name: "StudyDesk",
        short_name: "StudyDesk",
        description: "A local-first PDF research workspace",
        theme_color: "#f7f7f5",
        background_color: "#f7f7f5",
        display: "standalone",
        orientation: "any",
        start_url: "./",
        scope: "./",
        icons: [
          { src: "pwa-192.png", sizes: "192x192", type: "image/png" },
          { src: "pwa-512.png", sizes: "512x512", type: "image/png" },
          { src: "pwa-512-maskable.png", sizes: "512x512", type: "image/png", purpose: "maskable" }
        ]
      },
      workbox: {
        navigateFallback: "index.html",
        // The default glob omits .mjs, so the PDF.js worker was never cached and
        // PDFs could not be opened offline. Fonts are self-hosted and cached too.
        globPatterns: ["**/*.{js,mjs,css,html,svg,png,woff2,webmanifest}"],
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024
      }
    })
  ]
});
