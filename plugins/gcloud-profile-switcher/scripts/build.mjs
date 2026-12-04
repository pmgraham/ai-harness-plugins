#!/usr/bin/env node
import { build } from "esbuild";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const binDir = path.join(rootDir, "bin");

async function buildBundles() {
  await mkdir(binDir, { recursive: true });

  // 1. Bundle MCP server into self-contained bin/server.mjs
  await build({
    entryPoints: [path.join(rootDir, "src/server.ts")],
    outfile: path.join(binDir, "server.mjs"),
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    sourcemap: false,
    banner: {
      js: [
        "#!/usr/bin/env node",
        "import { createRequire as __createRequire } from 'node:module';",
        "const require = __createRequire(import.meta.url);",
      ].join("\n"),
    },
  });
  await chmod(path.join(binDir, "server.mjs"), 0o755);

  // 2. Bundle Chrome BROWSER opener helper into bin/chrome-opener.mjs
  await build({
    entryPoints: [path.join(rootDir, "src/chrome-opener.ts")],
    outfile: path.join(binDir, "chrome-opener.mjs"),
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    sourcemap: false,
    banner: {
      js: "#!/usr/bin/env node",
    },
  });
  await chmod(path.join(binDir, "chrome-opener.mjs"), 0o755);

  // 3. Bundle single-file MCP App UI into bin/app.html
  const uiBundle = await build({
    entryPoints: [path.join(rootDir, "src/ui/app.ts")],
    bundle: true,
    write: false,
    platform: "browser",
    target: "es2022",
    format: "iife",
    minify: true,
  });

  const jsCode = uiBundle.outputFiles[0]?.text ?? "";
  if (!jsCode) {
    throw new Error("UI bundle produced empty JavaScript output");
  }

  const [htmlTemplate, cssText] = await Promise.all([
    readFile(path.join(rootDir, "src/ui/index.html"), "utf8"),
    readFile(path.join(rootDir, "src/ui/styles.css"), "utf8"),
  ]);

  const safeJs = jsCode.replace(/<\/script>/gi, "<\\/script>");
  const safeCss = cssText.replace(/<\/style>/gi, "<\\/style>");

  const singleFileHtml = htmlTemplate
    .replace("/*__INLINE_STYLES__*/", () => safeCss)
    .replace("/*__INLINE_SCRIPT__*/", () => safeJs);

  if (
    singleFileHtml.includes("/*__INLINE_STYLES__*/") ||
    singleFileHtml.includes("/*__INLINE_SCRIPT__*/")
  ) {
    throw new Error("UI HTML template placeholders were not replaced");
  }

  await writeFile(path.join(binDir, "app.html"), singleFileHtml, "utf8");
  console.log("Built bin/server.mjs, bin/chrome-opener.mjs, bin/app.html");
}

buildBundles().catch((err) => {
  console.error(err);
  process.exit(1);
});
