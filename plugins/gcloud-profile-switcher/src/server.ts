import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { getDedicatedChromeUserDataDir } from "./chrome-profiles.ts";
import { ConfigStore } from "./config-store.ts";
import { GcloudClient } from "./gcloud-profiles.ts";
import {
  ProfileSwitcherOrchestrator,
  type ActivateProfileRequest,
  type ListProjectsRequest,
  type ListProjectsResult,
} from "./orchestrator.ts";
import {
  ValidationError,
  type ActivationResult,
  type DashboardState,
  type PluginSettingsPatch,
} from "./types.ts";

export const APP_RESOURCE_URI = "ui://gcloud-profile-switcher/app.html";
export const APP_MIME_TYPE = "text/html;profile=mcp-app";
export const SERVER_NAME = "gcloud-profile-switcher";
export const SERVER_VERSION = "0.1.0";

const RESOURCE_URI_META_KEY = "ui/resourceUri";
const ANTIGRAVITY_UI_META_KEY = "com.google.antigravity/ui";
const APP_DISPLAY_TITLE = "gcloud Profiles";
const MAX_CLI_ARGS = 128;
const MAX_APP_HTML_CHARS = 8 * 1024 * 1024;

const ENV_DATA_DIR = "GCLOUD_SWITCHER_DATA_DIR";
const ENV_APP_HTML = "GCLOUD_SWITCHER_APP_HTML";
const ENV_CHROME_OPENER = "GCLOUD_SWITCHER_CHROME_OPENER";

const CLI_FLAG_SPECS = [
  { flag: "--data-dir", field: "dataDir" },
  { flag: "--app-html", field: "appHtmlPath" },
  { flag: "--chrome-opener", field: "chromeOpenerPath" },
] as const;

export interface ServerArgs {
  readonly dataDir: string;
  readonly appHtmlPath: string;
  readonly chromeOpenerPath: string;
}

export interface ServerCliDefaults {
  readonly defaultDataDir: string;
  readonly defaultAppHtmlPath: string;
  readonly defaultChromeOpenerPath: string;
}

export type ServerOrchestratorPort = Pick<
  ProfileSwitcherOrchestrator,
  | "getDashboardState"
  | "setProfileMapping"
  | "updateSettings"
  | "activateProfile"
  | "listProjectsForAccount"
>;

export interface McpAppServerOptions {
  readonly orchestrator: ServerOrchestratorPort;
  readonly loadAppHtml: () => Promise<string>;
  readonly resolveDedicatedChromeUserDataDir?: () => string;
}

interface ValidatedMcpAppServerOptions {
  readonly orchestrator: ServerOrchestratorPort;
  readonly loadAppHtml: () => Promise<string>;
  readonly resolveDedicatedChromeUserDataDir: () => string;
}

interface MutableServerArgs {
  dataDir: string;
  appHtmlPath: string;
  chromeOpenerPath: string;
}

const EMPTY_ARGS_SCHEMA = z.object({});

const VERIFY_TOKENS_SCHEMA = z.object({
  verifyTokens: z
    .boolean()
    .optional()
    .describe(
      "When true, verify access token validity for all gcloud profiles rather than only the active profile.",
    ),
});

const ACTIVATE_PROFILE_SCHEMA = z.object({
  profileName: z
    .string()
    .min(1)
    .describe("Name of the gcloud configuration profile to activate."),
  projectId: z
    .string()
    .nullable()
    .optional()
    .describe(
      "Optional GCP project ID to activate (uses matching local config or runs gcloud config set project).",
    ),
  chromeProfileDirectory: z
    .string()
    .min(1)
    .nullable()
    .optional()
    .describe(
      "Optional Chrome profile directory override to persist and launch for this profile.",
    ),
  openConsole: z
    .boolean()
    .optional()
    .describe("Override whether to open Google Cloud Console after switching."),
  launchChrome: z
    .boolean()
    .optional()
    .describe("Whether to launch the mapped Chrome profile."),
  forceOAuth: z
    .boolean()
    .optional()
    .describe("Force a fresh gcloud OAuth login even if tokens appear valid."),
  updateAdc: z
    .boolean()
    .optional()
    .describe("Optional flag indicating whether ADC updates are desired."),
});

const LIST_PROJECTS_SCHEMA = z.object({
  account: z
    .string()
    .nullable()
    .optional()
    .describe("Google account email to list accessible GCP projects for."),
  profileName: z
    .string()
    .nullable()
    .optional()
    .describe(
      "Optional gcloud configuration profile name used to scope local projects.",
    ),
  includeSystemProjects: z
    .boolean()
    .optional()
    .describe("When true, include sys-* system projects in the result."),
});

const SET_MAPPING_SCHEMA = z.object({
  profileName: z
    .string()
    .min(1)
    .describe("Name of the gcloud configuration profile."),
  chromeProfileDirectory: z
    .string()
    .min(1)
    .nullable()
    .describe("Chrome profile directory to map, or null to clear the mapping."),
});

const UPDATE_SETTINGS_SCHEMA = z.object({
  openConsoleOnSwitch: z.boolean().optional(),
  updateAdcOnAuth: z.boolean().optional(),
  lastAdcAccount: z.string().nullable().optional(),
  chromeBinaryPath: z.string().nullable().optional(),
  chromeUserDataDir: z.string().nullable().optional(),
  useDedicatedChromeDir: z
    .boolean()
    .optional()
    .describe(
      "When true, configure Chrome User Data Directory to the dedicated gcloud Chrome profiles folder.",
    ),
});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertValidPathValue(value: unknown, fieldName: string): string {
  if (typeof value !== "string") {
    throw new ValidationError(`${fieldName} must be a string`);
  }
  if (value.trim().length === 0) {
    throw new ValidationError(`${fieldName} must not be empty or whitespace`);
  }
  if (value.includes("\0")) {
    throw new ValidationError(`${fieldName} must not contain NUL bytes`);
  }
  return value;
}

function readOptionalEnvPath(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const value = env[key];
  if (value === undefined) {
    return undefined;
  }
  return assertValidPathValue(value, key);
}

function validateCliDefaults(defaults: ServerCliDefaults): ServerArgs {
  if (!isPlainRecord(defaults)) {
    throw new ValidationError("defaults must be a plain object");
  }
  return {
    dataDir: assertValidPathValue(defaults.defaultDataDir, "defaultDataDir"),
    appHtmlPath: assertValidPathValue(
      defaults.defaultAppHtmlPath,
      "defaultAppHtmlPath",
    ),
    chromeOpenerPath: assertValidPathValue(
      defaults.defaultChromeOpenerPath,
      "defaultChromeOpenerPath",
    ),
  };
}

function parseFlagToken(
  argv: readonly string[],
  index: number,
  target: MutableServerArgs,
): number {
  const token = argv[index];
  if (typeof token !== "string") {
    throw new ValidationError("argv entries must be strings");
  }

  for (const spec of CLI_FLAG_SPECS) {
    if (token === spec.flag) {
      const nextIndex = index + 1;
      if (nextIndex >= argv.length) {
        throw new ValidationError(`${spec.flag} requires a value`);
      }
      target[spec.field] = assertValidPathValue(argv[nextIndex], spec.flag);
      return nextIndex;
    }
    const prefix = `${spec.flag}=`;
    if (token.startsWith(prefix)) {
      target[spec.field] = assertValidPathValue(
        token.slice(prefix.length),
        spec.flag,
      );
      return index;
    }
  }
  return index;
}

export function parseServerCliArgs(
  argv: readonly string[],
  defaults: ServerCliDefaults,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ServerArgs {
  if (!Array.isArray(argv)) {
    throw new ValidationError("argv must be an array of strings");
  }
  if (argv.length > MAX_CLI_ARGS) {
    throw new ValidationError(`argv exceeds maximum of ${MAX_CLI_ARGS} entries`);
  }
  if (!isPlainRecord(env)) {
    throw new ValidationError("env must be a plain object");
  }

  const validDefaults = validateCliDefaults(defaults);
  const resolved: MutableServerArgs = {
    dataDir: readOptionalEnvPath(env, ENV_DATA_DIR) ?? validDefaults.dataDir,
    appHtmlPath:
      readOptionalEnvPath(env, ENV_APP_HTML) ?? validDefaults.appHtmlPath,
    chromeOpenerPath:
      readOptionalEnvPath(env, ENV_CHROME_OPENER) ??
      validDefaults.chromeOpenerPath,
  };

  for (let i = 0; i < argv.length; i += 1) {
    i = parseFlagToken(argv, i, resolved);
  }
  return { ...resolved };
}

function validateServerOptions(
  options: McpAppServerOptions,
): ValidatedMcpAppServerOptions {
  if (!isPlainRecord(options)) {
    throw new ValidationError("createMcpAppServer options must be an object");
  }
  const orchestrator = options.orchestrator as unknown;
  if (!isPlainRecord(orchestrator)) {
    throw new ValidationError("orchestrator must be an object");
  }
  for (const method of [
    "getDashboardState",
    "setProfileMapping",
    "updateSettings",
    "activateProfile",
    "listProjectsForAccount",
  ] as const) {
    if (typeof orchestrator[method] !== "function") {
      throw new ValidationError(`orchestrator.${method} must be a function`);
    }
  }
  if (typeof options.loadAppHtml !== "function") {
    throw new ValidationError("loadAppHtml must be a function");
  }
  if (
    options.resolveDedicatedChromeUserDataDir !== undefined &&
    typeof options.resolveDedicatedChromeUserDataDir !== "function"
  ) {
    throw new ValidationError(
      "resolveDedicatedChromeUserDataDir must be a function",
    );
  }
  return {
    orchestrator: options.orchestrator,
    loadAppHtml: options.loadAppHtml,
    resolveDedicatedChromeUserDataDir:
      options.resolveDedicatedChromeUserDataDir ??
      (() => getDedicatedChromeUserDataDir()),
  };
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return String(error);
}

function toToolErrorResult(error: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: formatErrorMessage(error) }],
    isError: true,
  };
}

function formatDashboardSummary(dashboard: DashboardState): string {
  const count = dashboard.profiles.length;
  if (count === 0) {
    return "No gcloud profiles found.";
  }
  const active = dashboard.activeProfileName ?? "none";
  const label = count === 1 ? "profile" : "profiles";
  return `Loaded ${count} gcloud ${label} (active: ${active}).`;
}

function formatActivationSummary(result: ActivationResult): string {
  const parts = [
    `Activated gcloud profile "${result.profileName}"`,
    `Chrome profile "${result.chromeProfileDirectory}"`,
    `OAuth: ${result.oauthOutcome.status}`,
  ];
  if (result.openedUrl !== null) {
    parts.push(`opened ${result.openedUrl}`);
  }
  return `${parts.join(" | ")}.`;
}

function formatMappingSummary(
  profileName: string,
  chromeProfileDirectory: string | null,
): string {
  if (chromeProfileDirectory === null) {
    return `Cleared Chrome profile override for "${profileName}".`;
  }
  return `Mapped gcloud profile "${profileName}" to Chrome profile "${chromeProfileDirectory}".`;
}

function formatProjectsSummary(result: ListProjectsResult): string {
  const count = result.projects.length;
  const label = count === 1 ? "project" : "projects";
  if (result.warning !== null) {
    return `Loaded ${count} GCP ${label} (warning: ${result.warning}).`;
  }
  return `Loaded ${count} GCP ${label}.`;
}

function buildSettingsPatch(
  args: z.infer<typeof UPDATE_SETTINGS_SCHEMA>,
  resolveDedicatedChromeUserDataDir: () => string,
): PluginSettingsPatch {
  const patch: Record<string, unknown> = {};
  if (args.openConsoleOnSwitch !== undefined) {
    patch["openConsoleOnSwitch"] = args.openConsoleOnSwitch;
  }
  if (args.updateAdcOnAuth !== undefined) {
    patch["updateAdcOnAuth"] = args.updateAdcOnAuth;
  }
  if (args.lastAdcAccount !== undefined) {
    patch["lastAdcAccount"] = args.lastAdcAccount;
  }
  if (args.chromeBinaryPath !== undefined) {
    patch["chromeBinaryPath"] = args.chromeBinaryPath;
  }
  if (args.chromeUserDataDir !== undefined) {
    patch["chromeUserDataDir"] = args.chromeUserDataDir;
  }
  if (args.useDedicatedChromeDir === true) {
    patch["chromeUserDataDir"] = assertValidPathValue(
      resolveDedicatedChromeUserDataDir(),
      "dedicatedChromeUserDataDir",
    );
  }
  return patch as PluginSettingsPatch;
}

function buildActivateRequest(
  args: z.infer<typeof ACTIVATE_PROFILE_SCHEMA>,
): ActivateProfileRequest {
  return {
    profileName: args.profileName,
    ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
    ...(args.chromeProfileDirectory !== undefined
      ? { chromeProfileDirectory: args.chromeProfileDirectory }
      : {}),
    ...(args.openConsole !== undefined
      ? { openConsole: args.openConsole }
      : {}),
    ...(args.launchChrome !== undefined
      ? { launchChrome: args.launchChrome }
      : {}),
    ...(args.forceOAuth !== undefined ? { forceOAuth: args.forceOAuth } : {}),
    ...(args.updateAdc !== undefined ? { updateAdc: args.updateAdc } : {}),
  };
}

function buildListProjectsRequest(
  args: z.infer<typeof LIST_PROJECTS_SCHEMA>,
): ListProjectsRequest {
  return {
    ...(args.account !== undefined ? { account: args.account } : {}),
    ...(args.profileName !== undefined
      ? { profileName: args.profileName }
      : {}),
    ...(args.includeSystemProjects !== undefined
      ? { includeSystemProjects: args.includeSystemProjects }
      : {}),
  };
}

function buildManagerToolMeta(): Record<string, unknown> {
  return {
    ui: { resourceUri: APP_RESOURCE_URI },
    [RESOURCE_URI_META_KEY]: APP_RESOURCE_URI,
    [ANTIGRAVITY_UI_META_KEY]: {
      entrypoints: [
        { type: "aux_pane", title: APP_DISPLAY_TITLE },
        { type: "global", title: APP_DISPLAY_TITLE },
      ],
    },
  };
}

function buildAppOnlyToolMeta(): Record<string, unknown> {
  return {
    ui: { visibility: ["app"] },
  };
}

async function executeToolSafely(
  action: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  try {
    return await action();
  } catch (error: unknown) {
    return toToolErrorResult(error);
  }
}

function toDashboardToolResult(dashboard: DashboardState): CallToolResult {
  return {
    content: [{ type: "text", text: formatDashboardSummary(dashboard) }],
    structuredContent: { dashboard },
  };
}

function registerAppHtmlResource(
  server: McpServer,
  loadAppHtml: () => Promise<string>,
): void {
  const resourceMeta = { ui: { prefersBorder: false } };
  server.registerResource(
    APP_DISPLAY_TITLE,
    APP_RESOURCE_URI,
    {
      title: APP_DISPLAY_TITLE,
      description:
        "Interactive MCP App UI for gcloud configurations and Chrome profiles.",
      mimeType: APP_MIME_TYPE,
      _meta: resourceMeta,
    },
    async () => {
      const html = await loadAppHtml();
      if (typeof html !== "string" || html.trim().length === 0) {
        throw new ValidationError("UI resource HTML is empty or invalid");
      }
      return {
        contents: [
          {
            uri: APP_RESOURCE_URI,
            mimeType: APP_MIME_TYPE,
            text: html,
            _meta: resourceMeta,
          },
        ],
      };
    },
  );
}

function registerDashboardReadTool(
  server: McpServer,
  orchestrator: ServerOrchestratorPort,
  name: string,
  title: string,
  description: string,
  meta?: Record<string, unknown>,
): void {
  server.registerTool(
    name,
    {
      title,
      description,
      inputSchema: VERIFY_TOKENS_SCHEMA,
      ...(meta !== undefined ? { _meta: meta } : {}),
    },
    async (args) =>
      executeToolSafely(async () => {
        const options =
          args.verifyTokens !== undefined
            ? { verifyTokens: args.verifyTokens }
            : undefined;
        const dashboard = await orchestrator.getDashboardState(options);
        return toDashboardToolResult(dashboard);
      }),
  );
}

function registerModelTools(
  server: McpServer,
  orchestrator: ServerOrchestratorPort,
): void {
  server.registerTool(
    "open_gcloud_profile_manager",
    {
      title: APP_DISPLAY_TITLE,
      description:
        "Open the interactive gcloud Profile Switcher UI and load current gcloud and Chrome profile state.",
      inputSchema: EMPTY_ARGS_SCHEMA,
      _meta: buildManagerToolMeta(),
    },
    async () =>
      executeToolSafely(async () =>
        toDashboardToolResult(await orchestrator.getDashboardState()),
      ),
  );

  registerDashboardReadTool(
    server,
    orchestrator,
    "list_gcloud_profiles",
    "List gcloud Profiles",
    "List configured gcloud profiles, their auth status, and their resolved Chrome profiles.",
  );

  server.registerTool(
    "activate_gcloud_profile",
    {
      title: "Activate gcloud Profile",
      description:
        "Activate a gcloud configuration, launch or create its mapped Chrome profile, and run OAuth if required.",
      inputSchema: ACTIVATE_PROFILE_SCHEMA,
    },
    async (args) =>
      executeToolSafely(async () => {
        const response = await orchestrator.activateProfile(
          buildActivateRequest(args),
        );
        return {
          content: [
            { type: "text", text: formatActivationSummary(response.result) },
          ],
          structuredContent: {
            result: response.result,
            dashboard: response.dashboard,
          },
        };
      }),
  );
}

function registerAppOnlyTools(
  server: McpServer,
  orchestrator: ServerOrchestratorPort,
  resolveDedicatedChromeUserDataDir: () => string,
): void {
  const appMeta = buildAppOnlyToolMeta();

  registerDashboardReadTool(
    server,
    orchestrator,
    "app_refresh_dashboard",
    "Refresh Dashboard",
    "Refresh gcloud and Chrome profile dashboard state.",
    appMeta,
  );

  server.registerTool(
    "app_set_profile_mapping",
    {
      title: "Set Chrome Profile Mapping",
      description:
        "Map a gcloud profile to a Chrome profile directory, or clear the override with null.",
      inputSchema: SET_MAPPING_SCHEMA,
      _meta: appMeta,
    },
    async (args) =>
      executeToolSafely(async () => {
        const dashboard = await orchestrator.setProfileMapping(
          args.profileName,
          args.chromeProfileDirectory,
        );
        return {
          content: [
            {
              type: "text",
              text: formatMappingSummary(
                args.profileName,
                args.chromeProfileDirectory,
              ),
            },
          ],
          structuredContent: { dashboard },
        };
      }),
  );

  server.registerTool(
    "app_update_settings",
    {
      title: "Update Switcher Settings",
      description: "Persist gcloud Profile Switcher plugin settings.",
      inputSchema: UPDATE_SETTINGS_SCHEMA,
      _meta: appMeta,
    },
    async (args) =>
      executeToolSafely(async () => {
        const dashboard = await orchestrator.updateSettings(
          buildSettingsPatch(args, resolveDedicatedChromeUserDataDir),
        );
        return {
          content: [{ type: "text", text: "Updated plugin settings." }],
          structuredContent: { dashboard },
        };
      }),
  );

  server.registerTool(
    "app_list_projects",
    {
      title: "List GCP Projects",
      description:
        "List accessible and locally configured GCP projects for a gcloud account.",
      inputSchema: LIST_PROJECTS_SCHEMA,
      _meta: appMeta,
    },
    async (args) =>
      executeToolSafely(async () => {
        const response = await orchestrator.listProjectsForAccount(
          buildListProjectsRequest(args),
        );
        return {
          content: [{ type: "text", text: formatProjectsSummary(response) }],
          structuredContent: {
            projects: response.projects,
            warning: response.warning,
          },
        };
      }),
  );
}

export function createMcpAppServer(options: McpAppServerOptions): McpServer {
  const { orchestrator, loadAppHtml, resolveDedicatedChromeUserDataDir } =
    validateServerOptions(options);
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  registerAppHtmlResource(server, loadAppHtml);
  registerModelTools(server, orchestrator);
  registerAppOnlyTools(server, orchestrator, resolveDedicatedChromeUserDataDir);

  return server;
}

export function resolveDefaultServerCliDefaults(
  moduleDir: string,
  homeDir: string = homedir(),
): ServerCliDefaults {
  const validModuleDir = assertValidPathValue(moduleDir, "moduleDir");
  const validHomeDir = assertValidPathValue(homeDir, "homeDir");
  return {
    defaultDataDir: join(
      validHomeDir,
      ".gemini",
      "config",
      "plugins-data",
      SERVER_NAME,
    ),
    defaultAppHtmlPath: join(validModuleDir, "app.html"),
    defaultChromeOpenerPath: join(validModuleDir, "chrome-opener.mjs"),
  };
}

function createFileAppHtmlLoader(appHtmlPath: string): () => Promise<string> {
  const validPath = assertValidPathValue(appHtmlPath, "appHtmlPath");
  return async () => {
    const html = await readFile(validPath, "utf8");
    if (html.length > MAX_APP_HTML_CHARS) {
      throw new ValidationError(
        `UI HTML exceeds maximum size of ${MAX_APP_HTML_CHARS} characters`,
      );
    }
    return html;
  };
}

export async function startStdioServer(
  argv: readonly string[] = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<McpServer> {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const defaults = resolveDefaultServerCliDefaults(moduleDir);
  const args = parseServerCliArgs(argv, defaults, env);

  const configStore = new ConfigStore(args.dataDir);
  const gcloudClient = new GcloudClient();
  const orchestrator = new ProfileSwitcherOrchestrator({
    configStore,
    gcloudClient,
    chromeOpenerPath: args.chromeOpenerPath,
  });

  const server = createMcpAppServer({
    orchestrator,
    loadAppHtml: createFileAppHtmlLoader(args.appHtmlPath),
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}

function isExecutedDirectly(): boolean {
  const entryArg = process.argv[1];
  if (typeof entryArg !== "string" || entryArg.trim().length === 0) {
    return false;
  }
  return resolve(entryArg) === resolve(fileURLToPath(import.meta.url));
}

if (isExecutedDirectly()) {
  startStdioServer().catch((error: unknown) => {
    const detail =
      error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`[${SERVER_NAME}] Fatal startup error: ${detail}\n`);
    process.exit(1);
  });
}
