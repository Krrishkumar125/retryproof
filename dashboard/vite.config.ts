import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// base './' keeps every asset path relative, so the build works under /retryproof/ on GitHub Pages.
export default defineConfig({
  base: "./",
  plugins: [react()],
  server: { fs: { allow: [".."] } },
  build: { outDir: "dist", emptyOutDir: true },
});
