import fs from "node:fs";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const distDir = path.resolve(__dirname, "../internal/dashboard/spadist");

function cleanSpadistKeepPlugin(): Plugin {
  return {
    name: "kman-clean-spadist",
    buildStart() {
      fs.mkdirSync(distDir, { recursive: true });
      for (const entry of fs.readdirSync(distDir)) {
        if (entry === ".keep") continue;
        fs.rmSync(path.join(distDir, entry), { recursive: true, force: true });
      }
      const keepPath = path.join(distDir, ".keep");
      if (!fs.existsSync(keepPath)) {
        fs.writeFileSync(keepPath, "");
      }
    },
  };
}

function stripRadixInlineStylePlugin(): Plugin {
  const target = /(?:\/\*\s*@__PURE__\s*\*\/\s*)?jsx\(\s*"style",\s*\{\s*dangerouslySetInnerHTML:\s*\{\s*__html:\s*`\[data-radix-select-viewport\][^`]*`\s*\},\s*nonce\s*\}\s*\)/g;
  return {
    name: "kman-strip-radix-inline-style",
    transform(code, id) {
      if (!id.includes("@radix-ui/react-select") || !code.includes("data-radix-select-viewport")) {
        return null;
      }
      const updated = code.replace(target, "null");
      if (updated === code) {
        return null;
      }
      return { code: updated, map: null };
    },
  };
}

// The npm packages whose code went into the bundle, with their licences, for the release's SBOM and notices.
function bundledPackagesPlugin(): Plugin {
  return {
    name: "kman-bundled-packages",
    generateBundle(_, bundle) {
      const folders = new Set<string>();
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk") continue;
        for (const [id, { renderedLength }] of Object.entries(chunk.modules)) {
          const folder = /^\0?(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/.exec(id)?.[1];
          if (folder && renderedLength > 0) folders.add(folder);
        }
      }
      const packages = [...folders].map((folder) => {
        const { name, version, license } = JSON.parse(fs.readFileSync(path.join(folder, "package.json"), "utf8"));
        const text = fs.readdirSync(folder).filter((file) => /^(licen[cs]e|notice)/i.test(file)).sort();
        return { name, version, license, notice: text.map((file) => fs.readFileSync(path.join(folder, file), "utf8")).join("\n") };
      });
      packages.sort((a, b) => (a.name + a.version < b.name + b.version ? -1 : 1));
      const file = path.resolve(__dirname, ".vite/packages.json");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(packages, null, 2)}\n`);
    },
  };
}

export default defineConfig({
  base: "/ui/",
  plugins: [react(), tailwindcss(), cleanSpadistKeepPlugin(), bundledPackagesPlugin(), stripRadixInlineStylePlugin()],
  resolve: {
    alias: {
      "react-style-singleton": path.resolve(__dirname, "src/shims/react-style-singleton.ts"),
    },
  },
  build: {
    outDir: distDir,
    emptyOutDir: false,
    sourcemap: false,
    rollupOptions: {
      output: {
        entryFileNames: "assets/[name]-[hash].js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/ui/api": {
        target: "http://kman.localhost:8081",
        changeOrigin: false,
      },
    },
  },
});
