import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
    plugins: [react(), tailwindcss()],
    resolve: { dedupe: ["react", "react-dom"] },
    build: {
        rollupOptions: {
            input: resolve(import.meta.dirname, "login.tsx"),
            output: {
                entryFileNames: "_gate/login.js",
                assetFileNames: "_gate/[name][extname]",
            },
        },
    },
});
