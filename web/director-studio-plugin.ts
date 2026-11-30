import { build } from "esbuild";
import { resolve } from "node:path";
import type { Plugin } from "vite";

export function directorStudioDocument(): Plugin {
    const virtualId = "director-studio:document";
    return {
        name: "director-studio-document",
        resolveId(id) { if (id === virtualId) return `\0${virtualId}`; },
        async load(id) {
            if (id !== `\0${virtualId}`) return;
            const result = await build({ absWorkingDir: import.meta.dirname, entryPoints: ["src/director-studio/studio/main.tsx"], bundle: true, write: false, metafile: true, minify: true, format: "iife", jsx: "automatic", outfile: "studio.js", define: { "process.env.NODE_ENV": '"production"' } });
            const js = result.outputFiles.find((file) => file.path.endsWith(".js"))!.text;
            const css = result.outputFiles.find((file) => file.path.endsWith(".css"))!.text;
            for (const path of Object.keys(result.metafile!.inputs)) this.addWatchFile(resolve(import.meta.dirname, path));
            const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; connect-src data: blob:; worker-src blob:"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style><body><div id="root">正在打开导演台…</div><script>${js.replace(/<(\/script|script|!--)/gi, "\\x3C$1")}</script></body></html>`;
            return `export default ${JSON.stringify(html)}`;
        },
    };
}
