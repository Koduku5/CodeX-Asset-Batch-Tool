import path from "node:path"
import { fileURLToPath } from "node:url"

import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"
import { uiDemoPlugin } from "./tools/ui-demo-plugin.mjs"

const projectRoot = path.dirname(fileURLToPath(import.meta.url))
const backendTarget = "http://127.0.0.1:4174"
const browserSessionToken = process.env.KA_BROWSER_SESSION_TOKEN
const capabilityMarker = "__KA_BROWSER_CAPABILITY__"

const backendProxy = () => ({
  target: backendTarget,
  changeOrigin: true,
  configure(proxy: { on: (event: "proxyReq", listener: (request: { removeHeader: (name: string) => void; setHeader: (name: string, value: string) => void }) => void) => void }) {
    proxy.on("proxyReq", (request) => {
      if (browserSessionToken) request.setHeader("x-ka-browser-token", browserSessionToken)
      else request.removeHeader("x-ka-browser-token")
    })
  },
})

const browserCapabilityPlugin = {
  name: "ka-browser-capability",
  transformIndexHtml(html: string) {
    return browserSessionToken ? html.replace(capabilityMarker, browserSessionToken) : html
  },
}

export default defineConfig({
  root: path.resolve(projectRoot, "src/ui"),
  base: "./",
  plugins: [react(), tailwindcss(), browserCapabilityPlugin, uiDemoPlugin(projectRoot)],
  resolve: {
    alias: {
      "@": path.resolve(projectRoot, "src/ui"),
    },
  },
  server: {
    host: "127.0.0.1",
    port: 4173,
    strictPort: true,
    proxy: {
      "/api": backendProxy(),
      "/desktop": backendProxy(),
      "/health": backendProxy(),
      "/shutdown": backendProxy(),
    },
  },
  build: {
    outDir: path.resolve(projectRoot, "dist/renderer"),
    emptyOutDir: true,
    sourcemap: process.env.KA_BUILD_SOURCEMAP === "1",
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined
          if (id.includes("node_modules/three")) return "three-vendor"
          if (id.includes("lucide-react")) return "icons"
          if (id.includes("@radix-ui")) return "radix-vendor"
          if (id.includes("react") || id.includes("scheduler")) return "react-vendor"
          return "vendor"
        },
      },
    },
  },
})
