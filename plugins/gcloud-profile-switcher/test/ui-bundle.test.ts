import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createDefaultConfig,
  type ActivationResult,
  type ChromeProfile,
  type DashboardState,
  type GcpProject,
  type ManagedProfileView,
} from "../src/types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, "../src/ui");
const INDEX_HTML_PATH = path.join(UI_DIR, "index.html");
const STYLES_CSS_PATH = path.join(UI_DIR, "styles.css");
const APP_TS_PATH = path.join(UI_DIR, "app.ts");

function stripTsComments(source: string): string {
  let output = "";
  let i = 0;
  let quote: string | null = null;

  while (i < source.length) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";

    if (quote !== null) {
      output += ch;
      if (ch === "\\" && i + 1 < source.length) {
        output += next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      output += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      continue;
    }

    output += ch;
    i += 1;
  }

  return output;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (pos < haystack.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) {
      break;
    }
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function hasColorSchemeMetaTag(html: string): boolean {
  const metaTags = html.match(/<meta\b[^>]*>/gi) ?? [];
  return metaTags.some(
    (tag) =>
      /\bname=["']color-scheme["']/i.test(tag) &&
      /\bcontent=["']light\s+dark["']/i.test(tag),
  );
}

function extractImportedNames(source: string, specifier: string): Set<string> {
  const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `import\\s*\\{([^}]+)\\}\\s*from\\s*["']${escaped}["']`,
    "g",
  );
  const names = new Set<string>();
  for (const match of source.matchAll(pattern)) {
    const block = match[1] ?? "";
    for (const part of block.split(",")) {
      const cleaned = part.replace(/^type\s+/, "").trim();
      if (cleaned.length === 0) {
        continue;
      }
      const importedName = cleaned.split(/\s+as\s+/)[0]?.trim();
      if (importedName) {
        names.add(importedName);
      }
    }
  }
  return names;
}

function makeChromeProfile(
  overrides: Partial<ChromeProfile> = {},
): ChromeProfile {
  return {
    directory: "Profile 1",
    displayName: "Work Chrome",
    email: "alice@example.com",
    gaiaName: "Alice Example",
    hostedDomain: "example.com",
    existsOnDisk: true,
    ...overrides,
  };
}

function makeManagedProfile(name = "work-prod"): ManagedProfileView {
  return {
    gcloud: {
      name,
      isActive: true,
      account: "alice@example.com",
      project: "acme-prod",
      region: "us-central1",
      zone: "us-central1-a",
    },
    chromeResolution: {
      kind: "email_match",
      profile: makeChromeProfile(),
    },
    authStatus: {
      kind: "valid",
      account: "alice@example.com",
      adcValid: true,
    },
    mappedChromeDirectory: null,
  };
}

function makeDashboard(
  profiles: readonly ManagedProfileView[] = [makeManagedProfile()],
): DashboardState {
  return {
    profiles,
    chromeProfiles: profiles.length > 0 ? [makeChromeProfile()] : [],
    chromeDiscovery: {
      readable: true,
      userDataDir: "/tmp/chrome",
      localStatePath: "/tmp/chrome/Local State",
      reason: null,
    },
    config: createDefaultConfig(),
    activeProfileName: profiles[0]?.gcloud.name ?? null,
    warnings: [],
  };
}

function makeActivationResult(
  overrides: Partial<ActivationResult> = {},
): ActivationResult {
  return {
    profileName: "work-prod",
    activated: true,
    chromeProfileDirectory: "Profile 1",
    chromeCreated: false,
    chromeLaunched: true,
    oauthOutcome: { status: "skipped_valid" },
    openedUrl: "https://console.cloud.google.com/?project=acme-prod",
    ...overrides,
  };
}

async function loadAppModule() {
  return import("../src/ui/app.ts");
}

function extractEnclosingFunction(
  code: string,
  needlePattern: RegExp,
): string | null {
  const match = needlePattern.exec(code);
  if (match === null) {
    return null;
  }
  const needleIdx = match.index;
  const fnDeclPattern =
    /(?:^|\n)(?:export\s+)?(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\(/g;
  let startIdx = 0;
  let endIdx = code.length;
  for (const decl of code.matchAll(fnDeclPattern)) {
    const idx = decl.index ?? 0;
    if (idx <= needleIdx) {
      startIdx = idx;
    } else {
      endIdx = idx;
      break;
    }
  }
  return code.slice(startIdx, endIdx);
}

function makeGcpProject(overrides: Partial<GcpProject> = {}): GcpProject {
  return {
    projectId: "acme-prod",
    name: "Acme Production",
    isSystemProject: false,
    configName: "work-prod",
    ...overrides,
  };
}

type ExtractProjectsFn = (result: unknown) => {
  readonly projects: readonly GcpProject[];
  readonly warning: string | null;
};

async function loadExtractProjectsFromToolResult(): Promise<ExtractProjectsFn> {
  const mod = await loadAppModule();
  const fn = Reflect.get(mod, "extractProjectsFromToolResult");
  assert.equal(
    typeof fn,
    "function",
    "src/ui/app.ts must export extractProjectsFromToolResult",
  );
  return fn as ExtractProjectsFn;
}

describe("src/ui/index.html source contract", () => {
  it("exists and declares HTML5 doctype and light/dark color-scheme meta", async () => {
    const html = await readFile(INDEX_HTML_PATH, "utf8");

    assert.match(html, /<!DOCTYPE html>/);
    assert.equal(
      hasColorSchemeMetaTag(html),
      true,
      'index.html must include <meta name="color-scheme" content="light dark">',
    );
  });

  it("contains single build.mjs inline style and script placeholders inside style/script tags", async () => {
    const html = await readFile(INDEX_HTML_PATH, "utf8");

    assert.equal(
      countOccurrences(html, "/*__INLINE_STYLES__*/"),
      1,
      "index.html must contain /*__INLINE_STYLES__*/ exactly once",
    );
    assert.equal(
      countOccurrences(html, "/*__INLINE_SCRIPT__*/"),
      1,
      "index.html must contain /*__INLINE_SCRIPT__*/ exactly once",
    );
    assert.match(
      html,
      /<style\b[^>]*>[\s\S]*\/\*__INLINE_STYLES__\*\/[\s\S]*<\/style>/i,
      "/*__INLINE_STYLES__*/ must be inside a <style> tag",
    );
    assert.match(
      html,
      /<script\b[^>]*>[\s\S]*\/\*__INLINE_SCRIPT__\*\/[\s\S]*<\/script>/i,
      "/*__INLINE_SCRIPT__*/ must be inside a <script> tag",
    );
  });

  it('provides a semantic <main id="app"> landmark', async () => {
    const html = await readFile(INDEX_HTML_PATH, "utf8");

    assert.match(
      html,
      /<main\b[^>]*\bid=["']app["'][^>]*>/i,
      'index.html must include a semantic <main id="app"> landmark',
    );
    assert.match(html, /<\/main>/i, "index.html must close the <main> landmark");
  });
});

describe("src/ui/styles.css source contract", () => {
  it("declares color-scheme: light dark on :root", async () => {
    const css = await readFile(STYLES_CSS_PATH, "utf8");
    const rootBlocks = [...css.matchAll(/:root\s*\{([^}]*)\}/g)].map(
      (match) => match[1] ?? "",
    );

    assert.ok(rootBlocks.length > 0, "styles.css must define a :root block");
    assert.equal(
      rootBlocks.some((block) => /color-scheme\s*:\s*light\s+dark\b/i.test(block)),
      true,
      ":root must declare color-scheme: light dark",
    );
  });

  it("references Antigravity host CSS variables with explicit fallback values", async () => {
    const css = await readFile(STYLES_CSS_PATH, "utf8");
    const requiredHostVars = [
      "--color-background-primary",
      "--color-text-primary",
      "--font-sans",
    ];

    for (const varName of requiredHostVars) {
      const pattern = new RegExp(`var\\(\\s*${varName}\\s*,\\s*[^\\s,)]`);
      assert.match(
        css,
        pattern,
        `styles.css must reference var(${varName}, <fallback>) with an explicit fallback`,
      );
    }
  });

  it("pairs light-dark() tokens with a @media (prefers-color-scheme: dark) fallback", async () => {
    const css = await readFile(STYLES_CSS_PATH, "utf8");

    assert.match(
      css,
      /light-dark\(\s*[^,)]+,\s*[^\s)]/,
      "styles.css must use light-dark() color tokens",
    );
    assert.match(
      css,
      /@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)/i,
      "styles.css must provide a @media (prefers-color-scheme: dark) fallback",
    );
  });

  it("includes accent-color styling and :focus-visible focus rings", async () => {
    const css = await readFile(STYLES_CSS_PATH, "utf8");

    assert.match(
      css,
      /\baccent-color\s*:\s*[^;}\s][^;}]*/i,
      "styles.css must declare accent-color styling",
    );

    const focusRules = [...css.matchAll(/:focus-visible\b[^{]*\{([^}]*)\}/gi)].map(
      (match) => match[1] ?? "",
    );
    assert.ok(
      focusRules.length > 0,
      "styles.css must define at least one :focus-visible rule",
    );
    assert.equal(
      focusRules.some((block) => /\b(?:outline|box-shadow)\s*:/i.test(block)),
      true,
      ":focus-visible rule must style a visible focus ring (outline or box-shadow)",
    );
  });
});

describe("src/ui/app.ts source and runtime contract", () => {
  it("imports App, applyDocumentTheme, and applyHostStyleVariables from @modelcontextprotocol/ext-apps", async () => {
    const rawSource = await readFile(APP_TS_PATH, "utf8");
    const code = stripTsComments(rawSource);
    const imported = extractImportedNames(code, "@modelcontextprotocol/ext-apps");

    for (const symbol of [
      "App",
      "applyDocumentTheme",
      "applyHostStyleVariables",
    ]) {
      assert.equal(
        imported.has(symbol),
        true,
        `src/ui/app.ts must import ${symbol} from "@modelcontextprotocol/ext-apps"`,
      );
    }
  });

  it("registers ontoolresult and onhostcontextchanged before calling connect()", async () => {
    const rawSource = await readFile(APP_TS_PATH, "utf8");
    const code = stripTsComments(rawSource);

    const onToolResultIdx = code.search(/\.ontoolresult\s*=/);
    const onHostContextIdx = code.search(/\.onhostcontextchanged\s*=/);
    const connectIdx = code.search(/\.connect\s*\(/);

    assert.notEqual(
      onToolResultIdx,
      -1,
      "src/ui/app.ts must register an ontoolresult handler",
    );
    assert.notEqual(
      onHostContextIdx,
      -1,
      "src/ui/app.ts must register an onhostcontextchanged handler",
    );
    assert.notEqual(connectIdx, -1, "src/ui/app.ts must call connect()");
    assert.ok(
      onToolResultIdx < connectIdx,
      "ontoolresult must be registered before calling connect()",
    );
    assert.ok(
      onHostContextIdx < connectIdx,
      "onhostcontextchanged must be registered before calling connect()",
    );
  });

  it("never uses innerHTML, outerHTML, insertAdjacentHTML, or document.write", async () => {
    const rawSource = await readFile(APP_TS_PATH, "utf8");
    const code = stripTsComments(rawSource);

    assert.doesNotMatch(code, /\binnerHTML\b/, "Must not use innerHTML");
    assert.doesNotMatch(code, /\bouterHTML\b/, "Must not use outerHTML");
    assert.doesNotMatch(
      code,
      /\binsertAdjacentHTML\b/,
      "Must not use insertAdjacentHTML",
    );
    assert.doesNotMatch(
      code,
      /\bdocument\s*\.\s*write\b/,
      "Must not use document.write",
    );
  });

  it("guards browser bootstrap so importing in Node without document does not throw", async () => {
    assert.equal(
      typeof (globalThis as { document?: unknown }).document,
      "undefined",
      "Test preconditions require Node environment without global document",
    );

    const rawSource = await readFile(APP_TS_PATH, "utf8");
    const code = stripTsComments(rawSource);
    assert.match(
      code,
      /typeof\s+document\s*!==?\s*["']undefined["']/,
      "src/ui/app.ts must guard browser bootstrap with a typeof document check",
    );

    const mod = await loadAppModule();
    assert.equal(
      typeof mod.extractDashboardFromToolResult,
      "function",
      "src/ui/app.ts must export extractDashboardFromToolResult",
    );
  });

  it("extractDashboardFromToolResult extracts dashboard-only structuredContent", async () => {
    const { extractDashboardFromToolResult } = await loadAppModule();
    const dashboard = makeDashboard();

    const extracted = extractDashboardFromToolResult({
      content: [{ type: "text", text: "Loaded 1 gcloud profile." }],
      structuredContent: { dashboard },
    });

    assert.deepEqual(extracted, {
      dashboard,
      activation: null,
    });
  });

  it("extractDashboardFromToolResult extracts both activation result and dashboard", async () => {
    const { extractDashboardFromToolResult } = await loadAppModule();
    const dashboard = makeDashboard();
    const result = makeActivationResult();

    const extracted = extractDashboardFromToolResult({
      content: [{ type: "text", text: 'Activated gcloud profile "work-prod".' }],
      structuredContent: { result, dashboard },
    });

    assert.deepEqual(extracted, {
      dashboard,
      activation: result,
    });
  });

  it("extractDashboardFromToolResult accepts a valid empty dashboard with 0 profiles", async () => {
    const { extractDashboardFromToolResult } = await loadAppModule();
    const emptyDashboard = makeDashboard([]);

    const extracted = extractDashboardFromToolResult({
      structuredContent: { dashboard: emptyDashboard },
    });

    assert.deepEqual(extracted, {
      dashboard: emptyDashboard,
      activation: null,
    });
  });

  it("extractDashboardFromToolResult returns nulls without throwing for invalid or malformed inputs", async () => {
    const { extractDashboardFromToolResult } = await loadAppModule();
    const invalidInputs: readonly unknown[] = [
      null,
      undefined,
      "not-an-object",
      42,
      true,
      [],
      {},
      { structuredContent: null },
      { structuredContent: "invalid" },
      { structuredContent: [] },
      { structuredContent: {} },
      { structuredContent: { dashboard: null, result: null } },
      { structuredContent: { dashboard: "bad", result: 123 } },
      {
        structuredContent: {
          dashboard: { profiles: "not-an-array" },
          result: { profileName: 999 },
        },
      },
    ];

    for (const input of invalidInputs) {
      const extracted = extractDashboardFromToolResult(input);
      assert.deepEqual(
        extracted,
        { dashboard: null, activation: null },
        `Expected null extraction for input: ${JSON.stringify(input)}`,
      );
    }
  });

  it("imports and uses groupProfilesByAccount and filterAccountGroups from ./state.ts", async () => {
    const rawSource = await readFile(APP_TS_PATH, "utf8");
    const code = stripTsComments(rawSource);
    const imported = extractImportedNames(code, "./state.ts");

    for (const symbol of ["groupProfilesByAccount", "filterAccountGroups"]) {
      assert.equal(
        imported.has(symbol),
        true,
        `src/ui/app.ts must import ${symbol} from "./state.ts"`,
      );
    }

    assert.match(
      code,
      /\bgroupProfilesByAccount\s*\(/,
      "src/ui/app.ts must call groupProfilesByAccount() to render account-grouped cards",
    );
    assert.match(
      code,
      /\bfilterAccountGroups\s*\(/,
      "src/ui/app.ts must call filterAccountGroups() to filter account-grouped cards",
    );
  });

  it('invokes "app_list_projects" and passes projectId when invoking "activate_gcloud_profile"', async () => {
    const rawSource = await readFile(APP_TS_PATH, "utf8");
    const code = stripTsComments(rawSource);

    const listProjectsFn = extractEnclosingFunction(
      code,
      /\bname\s*:\s*["']app_list_projects["']/,
    );
    assert.ok(
      listProjectsFn !== null && /\bcallServerTool\s*\(/.test(listProjectsFn),
      'src/ui/app.ts must invoke the "app_list_projects" tool via callServerTool()',
    );

    const activateFn = extractEnclosingFunction(
      code,
      /\bname\s*:\s*["']activate_gcloud_profile["']/,
    );
    assert.ok(
      activateFn !== null && /\bcallServerTool\s*\(/.test(activateFn),
      'src/ui/app.ts must invoke "activate_gcloud_profile" via callServerTool()',
    );
    assert.match(
      activateFn,
      /\bprojectId\b/,
      'src/ui/app.ts must pass projectId when invoking "activate_gcloud_profile"',
    );
  });

  it("extractProjectsFromToolResult extracts valid projects with null warning", async () => {
    const extractProjectsFromToolResult =
      await loadExtractProjectsFromToolResult();
    const projects: readonly GcpProject[] = [
      makeGcpProject(),
      makeGcpProject({
        projectId: "sys-1234567890",
        name: "Apps Script System Project",
        isSystemProject: true,
        configName: null,
      }),
    ];

    assert.deepEqual(
      extractProjectsFromToolResult({
        content: [{ type: "text", text: "Loaded 2 projects." }],
        structuredContent: { projects, warning: null },
      }),
      { projects, warning: null },
    );

    assert.deepEqual(
      extractProjectsFromToolResult({
        structuredContent: { projects: [], warning: null },
      }),
      { projects: [], warning: null },
    );
  });

  it("extractProjectsFromToolResult extracts valid projects with a warning string", async () => {
    const extractProjectsFromToolResult =
      await loadExtractProjectsFromToolResult();
    const projects: readonly GcpProject[] = [makeGcpProject()];

    assert.deepEqual(
      extractProjectsFromToolResult({
        structuredContent: { projects, warning: "Offline fallback" },
      }),
      { projects, warning: "Offline fallback" },
    );
  });

  it("extractProjectsFromToolResult returns empty projects and null warning for malformed inputs", async () => {
    const extractProjectsFromToolResult =
      await loadExtractProjectsFromToolResult();
    const invalidInputs: readonly unknown[] = [
      null,
      undefined,
      "not-an-object",
      42,
      true,
      [],
      {},
      { structuredContent: null },
      { structuredContent: "invalid" },
      { structuredContent: [] },
      { structuredContent: {} },
      { structuredContent: { projects: null, warning: null } },
      { structuredContent: { projects: "not-an-array", warning: 123 } },
      { structuredContent: { projects: [{ projectId: 123 }], warning: null } },
    ];

    for (const input of invalidInputs) {
      const extracted = extractProjectsFromToolResult(input);
      assert.deepEqual(
        extracted,
        { projects: [], warning: null },
        `Expected empty extraction for input: ${JSON.stringify(input)}`,
      );
    }
  });

  it("renders buildProjectSelectorSection inline inside the selected account card", async () => {
    const rawSource = await readFile(APP_TS_PATH, "utf8");
    const code = stripTsComments(rawSource);

    const buildAccountCardFn = extractEnclosingFunction(
      code,
      /\bfunction\s+buildAccountCard\s*\(/,
    );
    assert.ok(
      buildAccountCardFn !== null,
      "src/ui/app.ts must define buildAccountCard()",
    );
    assert.match(
      buildAccountCardFn,
      /\bbuildProjectSelectorSection\s*\(/,
      "buildAccountCard() must render buildProjectSelectorSection() inline inside the selected account card",
    );
    assert.match(
      buildAccountCardFn,
      /\bif\s*\(\s*isSelected\b|\bisSelected\s*(?:\?\s*\[?\s*buildProjectSelectorSection|&&\s*[^\n;]*buildProjectSelectorSection)/,
      "buildAccountCard() must conditionally render buildProjectSelectorSection() only when isSelected is true",
    );
  });
});
