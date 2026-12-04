import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { dirname, resolve } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type {
  ActivateProfileRequest,
  ActivateProfileResponse,
  GetDashboardStateOptions,
  ProfileSwitcherOrchestrator,
} from "../src/orchestrator.ts";
import {
  APP_MIME_TYPE,
  APP_RESOURCE_URI,
  SERVER_NAME,
  SERVER_VERSION,
  createMcpAppServer,
  parseServerCliArgs,
  type ServerArgs,
} from "../src/server.ts";
import {
  ValidationError,
  createDefaultConfig,
  type ActivationResult,
  type DashboardState,
  type GcpProject,
  type PluginSettingsPatch,
} from "../src/types.ts";

const execFileAsync = promisify(execFile);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const SERVER_MODULE_URL = pathToFileURL(
  resolve(TEST_DIR, "../src/server.ts"),
).href;

interface ListProjectsRequest {
  readonly account: string;
  readonly profileName?: string | null;
  readonly includeSystemProjects?: boolean;
}

interface ListProjectsResult {
  readonly projects: GcpProject[];
  readonly warning: string | null;
}

type ServerOrchestratorPort = Pick<
  ProfileSwitcherOrchestrator,
  "getDashboardState" | "setProfileMapping" | "updateSettings" | "activateProfile"
> & {
  listProjectsForAccount(
    request: ListProjectsRequest,
  ): Promise<ListProjectsResult>;
};

interface OrchestratorCallLog {
  readonly getDashboardState: Array<GetDashboardStateOptions | undefined>;
  readonly setProfileMapping: Array<{
    readonly gcloudProfileName: string;
    readonly chromeProfileDirectory: string | null;
  }>;
  readonly updateSettings: PluginSettingsPatch[];
  readonly activateProfile: ActivateProfileRequest[];
  readonly listProjectsForAccount: ListProjectsRequest[];
}

interface FakeOrchestratorOptions {
  readonly dashboard?: DashboardState;
  readonly activationResult?: ActivationResult;
  readonly projectsResult?: ListProjectsResult;
  readonly onGetDashboardState?: (
    options?: GetDashboardStateOptions,
  ) => Promise<DashboardState>;
  readonly onSetProfileMapping?: (
    gcloudProfileName: string,
    chromeProfileDirectory: string | null,
  ) => Promise<DashboardState>;
  readonly onUpdateSettings?: (
    patch: PluginSettingsPatch,
  ) => Promise<DashboardState>;
  readonly onActivateProfile?: (
    request: ActivateProfileRequest,
  ) => Promise<ActivateProfileResponse>;
  readonly onListProjectsForAccount?: (
    request: ListProjectsRequest,
  ) => Promise<ListProjectsResult>;
}

const DEFAULT_CLI_DEFAULTS = {
  defaultDataDir: "/var/lib/gcloud-profile-switcher",
  defaultAppHtmlPath: "/opt/gcloud-profile-switcher/bin/app.html",
  defaultChromeOpenerPath: "/opt/gcloud-profile-switcher/bin/chrome-opener.mjs",
} as const;

const SAMPLE_HTML =
  "<!doctype html><html><head><title>gcloud Profiles</title></head><body><div id='app'></div></body></html>";

const SAMPLE_CHROME_PROFILE = {
  directory: "Profile 2",
  displayName: "Work",
  email: "alice@company.com",
  gaiaName: "Alice",
  hostedDomain: "company.com",
  existsOnDisk: true,
} as const;

function makeDashboardState(
  overrides: Partial<DashboardState> = {},
): DashboardState {
  return {
    profiles: [
      {
        gcloud: {
          name: "work",
          isActive: true,
          account: "alice@company.com",
          project: "company-prod",
          region: "us-central1",
          zone: "us-central1-a",
        },
        chromeResolution: {
          kind: "email_match",
          profile: { ...SAMPLE_CHROME_PROFILE },
        },
        authStatus: {
          kind: "valid",
          account: "alice@company.com",
          adcValid: true,
        },
        mappedChromeDirectory: null,
      },
    ],
    chromeProfiles: [{ ...SAMPLE_CHROME_PROFILE }],
    chromeDiscovery: {
      readable: true,
      userDataDir: "/Users/alice/Library/Application Support/Google/Chrome",
      localStatePath:
        "/Users/alice/Library/Application Support/Google/Chrome/Local State",
      reason: null,
    },
    config: createDefaultConfig(),
    activeProfileName: "work",
    warnings: [],
    ...overrides,
  };
}

function makeActivationResult(
  overrides: Partial<ActivationResult> = {},
): ActivationResult {
  return {
    profileName: "work",
    activated: true,
    chromeProfileDirectory: "Profile 2",
    chromeCreated: false,
    chromeLaunched: true,
    oauthOutcome: { status: "skipped_valid" },
    openedUrl:
      "https://console.cloud.google.com/?project=company-prod&authuser=alice%40company.com",
    ...overrides,
  };
}

function createFakeOrchestrator(options: FakeOrchestratorOptions = {}): {
  readonly orchestrator: ServerOrchestratorPort;
  readonly calls: OrchestratorCallLog;
} {
  const dashboard = options.dashboard ?? makeDashboardState();
  const activationResult = options.activationResult ?? makeActivationResult();
  const projectsResult: ListProjectsResult = options.projectsResult ?? {
    projects: [],
    warning: null,
  };
  const calls: OrchestratorCallLog = {
    getDashboardState: [],
    setProfileMapping: [],
    updateSettings: [],
    activateProfile: [],
    listProjectsForAccount: [],
  };

  const orchestrator: ServerOrchestratorPort = {
    async getDashboardState(
      getOpts?: GetDashboardStateOptions,
    ): Promise<DashboardState> {
      calls.getDashboardState.push(getOpts);
      if (options.onGetDashboardState) {
        return options.onGetDashboardState(getOpts);
      }
      return dashboard;
    },
    async setProfileMapping(
      gcloudProfileName: string,
      chromeProfileDirectory: string | null,
    ): Promise<DashboardState> {
      calls.setProfileMapping.push({
        gcloudProfileName,
        chromeProfileDirectory,
      });
      if (options.onSetProfileMapping) {
        return options.onSetProfileMapping(
          gcloudProfileName,
          chromeProfileDirectory,
        );
      }
      return dashboard;
    },
    async updateSettings(patch: PluginSettingsPatch): Promise<DashboardState> {
      calls.updateSettings.push(patch);
      if (options.onUpdateSettings) {
        return options.onUpdateSettings(patch);
      }
      return dashboard;
    },
    async activateProfile(
      request: ActivateProfileRequest,
    ): Promise<ActivateProfileResponse> {
      calls.activateProfile.push(request);
      if (options.onActivateProfile) {
        return options.onActivateProfile(request);
      }
      return { result: activationResult, dashboard };
    },
    async listProjectsForAccount(
      request: ListProjectsRequest,
    ): Promise<ListProjectsResult> {
      calls.listProjectsForAccount.push(request);
      if (options.onListProjectsForAccount) {
        return options.onListProjectsForAccount(request);
      }
      return projectsResult;
    },
  };

  return { orchestrator, calls };
}

async function connectTestClient(
  t: TestContext,
  options: {
    readonly orchestrator?: ServerOrchestratorPort;
    readonly loadAppHtml?: () => Promise<string>;
    readonly resolveDedicatedChromeUserDataDir?: () => string;
  } = {},
): Promise<{
  readonly client: Client;
  readonly calls: OrchestratorCallLog;
}> {
  const fake = createFakeOrchestrator();
  const orchestrator = options.orchestrator ?? fake.orchestrator;
  const loadAppHtml = options.loadAppHtml ?? (async () => SAMPLE_HTML);

  const server = createMcpAppServer({
    orchestrator,
    loadAppHtml,
    ...(options.resolveDedicatedChromeUserDataDir !== undefined
      ? {
          resolveDedicatedChromeUserDataDir:
            options.resolveDedicatedChromeUserDataDir,
        }
      : {}),
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "server-test-client", version: "1.0.0" });

  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  t.after(async () => {
    await client.close();
    await server.close();
  });

  return { client, calls: fake.calls };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getFirstTextContent(result: unknown): string {
  if (!isPlainRecord(result) || !Array.isArray(result["content"])) {
    assert.fail("tool result must include content array");
  }
  const textItem = result["content"].find(
    (item): item is { readonly type: "text"; readonly text: string } =>
      isPlainRecord(item) &&
      item["type"] === "text" &&
      typeof item["text"] === "string",
  );
  assert.ok(textItem !== undefined, "tool result must include a text content block");
  assert.ok(
    textItem.text.trim().length > 0,
    "tool text content must not be empty",
  );
  return textItem.text;
}

function assertAntigravityEntrypoints(
  meta: Record<string, unknown> | undefined,
): void {
  if (meta === undefined) {
    assert.fail("open_gcloud_profile_manager must define _meta");
  }
  const agyUi = meta["com.google.antigravity/ui"];
  if (!isPlainRecord(agyUi)) {
    assert.fail('_meta["com.google.antigravity/ui"] must be an object');
  }
  assert.deepEqual(agyUi["entrypoints"], [
    { type: "aux_pane", title: "gcloud Profiles" },
    { type: "global", title: "gcloud Profiles" },
  ]);
}

function assertNoUiResourceMeta(
  meta: Record<string, unknown> | undefined,
  toolName: string,
): void {
  if (meta === undefined) {
    return;
  }
  assert.equal(
    meta["ui/resourceUri"],
    undefined,
    `${toolName} must not set _meta["ui/resourceUri"]`,
  );
  assert.equal(
    "ui/resourceUri" in meta,
    false,
    `${toolName} must not include "ui/resourceUri" in _meta`,
  );
  if (isPlainRecord(meta["ui"])) {
    assert.equal(
      meta["ui"]["resourceUri"],
      undefined,
      `${toolName} must not set _meta.ui.resourceUri`,
    );
    assert.equal(
      "resourceUri" in meta["ui"],
      false,
      `${toolName} must not include "resourceUri" in _meta.ui`,
    );
  }
}

describe("server module constants and side-effect safety", () => {
  it("exports the contracted protocol constants", () => {
    assert.equal(APP_RESOURCE_URI, "ui://gcloud-profile-switcher/app.html");
    assert.equal(APP_MIME_TYPE, "text/html;profile=mcp-app");
    assert.equal(SERVER_NAME, "gcloud-profile-switcher");
    assert.equal(SERVER_VERSION, "0.1.0");
  });

  it("does not start a stdio transport when imported as a module", async () => {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        `const mod = await import(${JSON.stringify(SERVER_MODULE_URL)}); console.log(mod.SERVER_NAME);`,
      ],
      { timeout: 5_000 },
    );
    assert.equal(stdout.trim(), "gcloud-profile-switcher");
    assert.equal(stderr.trim(), "");
  });
});

describe("parseServerCliArgs", () => {
  it("returns defaults when argv and env are empty", () => {
    const parsed: ServerArgs = parseServerCliArgs([], DEFAULT_CLI_DEFAULTS, {});
    assert.deepEqual(parsed, {
      dataDir: DEFAULT_CLI_DEFAULTS.defaultDataDir,
      appHtmlPath: DEFAULT_CLI_DEFAULTS.defaultAppHtmlPath,
      chromeOpenerPath: DEFAULT_CLI_DEFAULTS.defaultChromeOpenerPath,
    });
  });

  it("uses env vars when CLI flags are absent", () => {
    const parsed = parseServerCliArgs([], DEFAULT_CLI_DEFAULTS, {
      GCLOUD_SWITCHER_DATA_DIR: "/env/data",
      GCLOUD_SWITCHER_APP_HTML: "/env/app.html",
      GCLOUD_SWITCHER_CHROME_OPENER: "/env/chrome-opener.mjs",
    });
    assert.deepEqual(parsed, {
      dataDir: "/env/data",
      appHtmlPath: "/env/app.html",
      chromeOpenerPath: "/env/chrome-opener.mjs",
    });
  });

  it("prefers CLI --flag=value arguments over env vars and defaults", () => {
    const parsed = parseServerCliArgs(
      [
        "--data-dir=/cli/data",
        "--app-html=/cli/app.html",
        "--chrome-opener=/cli/chrome-opener.mjs",
      ],
      DEFAULT_CLI_DEFAULTS,
      {
        GCLOUD_SWITCHER_DATA_DIR: "/env/data",
        GCLOUD_SWITCHER_APP_HTML: "/env/app.html",
        GCLOUD_SWITCHER_CHROME_OPENER: "/env/chrome-opener.mjs",
      },
    );
    assert.deepEqual(parsed, {
      dataDir: "/cli/data",
      appHtmlPath: "/cli/app.html",
      chromeOpenerPath: "/cli/chrome-opener.mjs",
    });
  });

  it("supports space-separated --data-dir <path> and preserves equals signs in paths", () => {
    const parsed = parseServerCliArgs(
      ["--data-dir", "/tmp/path=with=equals/data"],
      DEFAULT_CLI_DEFAULTS,
      { GCLOUD_SWITCHER_DATA_DIR: "/env/data" },
    );
    assert.equal(parsed.dataDir, "/tmp/path=with=equals/data");
    assert.equal(parsed.appHtmlPath, DEFAULT_CLI_DEFAULTS.defaultAppHtmlPath);

    const equalsForm = parseServerCliArgs(
      ["--data-dir=/tmp/a=b/c"],
      DEFAULT_CLI_DEFAULTS,
      {},
    );
    assert.equal(equalsForm.dataDir, "/tmp/a=b/c");
  });

  it("uses the last value when a CLI flag is provided multiple times", () => {
    const parsed = parseServerCliArgs(
      ["--data-dir=/first", "--data-dir", "/second"],
      DEFAULT_CLI_DEFAULTS,
      {},
    );
    assert.equal(parsed.dataDir, "/second");
  });

  it("rejects missing value after space-separated flag with ValidationError", () => {
    assert.throws(
      () => parseServerCliArgs(["--data-dir"], DEFAULT_CLI_DEFAULTS, {}),
      ValidationError,
    );
  });

  it("rejects empty or whitespace-only CLI flag values with ValidationError", () => {
    const badInvocations: ReadonlyArray<readonly string[]> = [
      ["--data-dir="],
      ["--data-dir=   "],
      ["--data-dir", ""],
      ["--data-dir", "   "],
      ["--app-html="],
      ["--chrome-opener="],
    ];
    for (const argv of badInvocations) {
      assert.throws(
        () => parseServerCliArgs(argv, DEFAULT_CLI_DEFAULTS, {}),
        ValidationError,
        `Expected ValidationError for argv=${JSON.stringify(argv)}`,
      );
    }
  });

  it("rejects NUL bytes in CLI args, env vars, or defaults with ValidationError", () => {
    assert.throws(
      () =>
        parseServerCliArgs(
          ["--data-dir=/tmp/bad\0dir"],
          DEFAULT_CLI_DEFAULTS,
          {},
        ),
      ValidationError,
    );
    assert.throws(
      () =>
        parseServerCliArgs(
          ["--app-html=/tmp/app\0.html"],
          DEFAULT_CLI_DEFAULTS,
          {},
        ),
      ValidationError,
    );
    assert.throws(
      () =>
        parseServerCliArgs(
          ["--chrome-opener=/tmp/open\0.mjs"],
          DEFAULT_CLI_DEFAULTS,
          {},
        ),
      ValidationError,
    );
    assert.throws(
      () =>
        parseServerCliArgs([], DEFAULT_CLI_DEFAULTS, {
          GCLOUD_SWITCHER_DATA_DIR: "/env/bad\0dir",
        }),
      ValidationError,
    );
    assert.throws(
      () =>
        parseServerCliArgs([], {
          ...DEFAULT_CLI_DEFAULTS,
          defaultDataDir: "",
        }),
      ValidationError,
    );
    assert.throws(
      () =>
        parseServerCliArgs([], {
          ...DEFAULT_CLI_DEFAULTS,
          defaultAppHtmlPath: "/bad\0html",
        }),
      ValidationError,
    );
  });
});

describe("createMcpAppServer — identity, UI resource, and metadata", () => {
  it("validates required options defensively", () => {
    const { orchestrator } = createFakeOrchestrator();
    assert.throws(
      () =>
        createMcpAppServer({
          orchestrator: null as unknown as ServerOrchestratorPort,
          loadAppHtml: async () => SAMPLE_HTML,
        }),
      ValidationError,
    );
    assert.throws(
      () =>
        createMcpAppServer({
          orchestrator,
          loadAppHtml: "not-a-fn" as unknown as () => Promise<string>,
        }),
      ValidationError,
    );
  });

  it("exposes server identity and registers the MCP App UI resource", async (t) => {
    const { client } = await connectTestClient(t, {
      loadAppHtml: async () => SAMPLE_HTML,
    });

    const serverVersion = client.getServerVersion();
    assert.equal(serverVersion?.name, SERVER_NAME);
    assert.equal(serverVersion?.version, SERVER_VERSION);

    const listed = await client.listResources();
    const uiResource = listed.resources.find(
      (resource) => resource.uri === APP_RESOURCE_URI,
    );
    assert.ok(uiResource !== undefined, "UI resource must be registered");
    assert.equal(uiResource.mimeType, APP_MIME_TYPE);

    const resourceMeta = uiResource._meta as Record<string, unknown> | undefined;
    const uiMeta = isPlainRecord(resourceMeta?.["ui"])
      ? resourceMeta["ui"]
      : undefined;
    assert.equal(uiMeta?.["prefersBorder"], false);

    const readResult = await client.readResource({ uri: APP_RESOURCE_URI });
    assert.equal(readResult.contents.length, 1);
    const content = readResult.contents[0];
    assert.ok(content !== undefined);
    assert.equal(content.uri, APP_RESOURCE_URI);
    assert.equal(content.mimeType, APP_MIME_TYPE);
    assert.equal("text" in content ? content.text : undefined, SAMPLE_HTML);
  });

  it("rejects UI resource reads when loadAppHtml returns empty or whitespace HTML", async (t) => {
    const { client: emptyClient } = await connectTestClient(t, {
      loadAppHtml: async () => "",
    });
    await assert.rejects(
      () => emptyClient.readResource({ uri: APP_RESOURCE_URI }),
      /empty|html|invalid/i,
    );

    const { client: whitespaceClient } = await connectTestClient(t, {
      loadAppHtml: async () => "   \n\t  ",
    });
    await assert.rejects(
      () => whitespaceClient.readResource({ uri: APP_RESOURCE_URI }),
      /empty|html|invalid/i,
    );
  });

  it("propagates loadAppHtml I/O failures when reading the UI resource", async (t) => {
    const { client } = await connectTestClient(t, {
      loadAppHtml: async () => {
        const error = new Error("ENOENT: app.html missing") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      },
    });
    await assert.rejects(
      () => client.readResource({ uri: APP_RESOURCE_URI }),
      /ENOENT/,
    );
  });

  it("registers all 7 expected tool names", async (t) => {
    const { client } = await connectTestClient(t);
    const { tools } = await client.listTools();

    const names = tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, [
      "activate_gcloud_profile",
      "app_list_projects",
      "app_refresh_dashboard",
      "app_set_profile_mapping",
      "app_update_settings",
      "list_gcloud_profiles",
      "open_gcloud_profile_manager",
    ]);
  });

  it("registers open_gcloud_profile_manager with UI resource URIs and Antigravity entrypoints", async (t) => {
    const { client } = await connectTestClient(t);
    const { tools } = await client.listTools();
    const openTool = tools.find(
      (tool) => tool.name === "open_gcloud_profile_manager",
    );
    const openMeta = openTool?._meta as Record<string, unknown> | undefined;

    assert.equal(
      isPlainRecord(openMeta?.["ui"]) ? openMeta["ui"]["resourceUri"] : undefined,
      APP_RESOURCE_URI,
    );
    assert.equal(openMeta?.["ui/resourceUri"], APP_RESOURCE_URI);
    assertAntigravityEntrypoints(openMeta);
  });

  it("registers list_gcloud_profiles and activate_gcloud_profile without inline UI resource metadata", async (t) => {
    const { client } = await connectTestClient(t);
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    for (const modelToolName of [
      "list_gcloud_profiles",
      "activate_gcloud_profile",
    ]) {
      const tool = byName.get(modelToolName);
      assert.ok(tool !== undefined, `${modelToolName} must be registered`);
      const meta = tool._meta as Record<string, unknown> | undefined;
      assertNoUiResourceMeta(meta, modelToolName);
    }
  });

  it("registers app-only tools with visibility ['app'] and without UI resourceUri metadata", async (t) => {
    const { client } = await connectTestClient(t);
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    for (const appOnlyToolName of [
      "app_list_projects",
      "app_refresh_dashboard",
      "app_set_profile_mapping",
      "app_update_settings",
    ]) {
      const tool = byName.get(appOnlyToolName);
      assert.ok(tool !== undefined, `${appOnlyToolName} must be registered`);
      const meta = tool._meta as Record<string, unknown> | undefined;
      const ui = isPlainRecord(meta?.["ui"]) ? meta["ui"] : undefined;
      assert.deepEqual(
        ui?.["visibility"],
        ["app"],
        `${appOnlyToolName} must have app-only visibility`,
      );
      assertNoUiResourceMeta(meta, appOnlyToolName);
    }
  });
});

describe("createMcpAppServer — model & UI tool invocations", () => {
  it("open_gcloud_profile_manager works with empty {} args and returns text + dashboard", async (t) => {
    const dashboard = makeDashboardState();
    const fake = createFakeOrchestrator({ dashboard });
    const { client } = await connectTestClient(t, {
      orchestrator: fake.orchestrator,
    });

    const result = await client.callTool({
      name: "open_gcloud_profile_manager",
      arguments: {},
    });

    assert.notEqual(result.isError, true);
    getFirstTextContent(result);
    assert.equal(fake.calls.getDashboardState.length, 1);
    assert.deepEqual(result.structuredContent, { dashboard });
  });

  it("list_gcloud_profiles forwards optional verifyTokens and handles empty profile lists", async (t) => {
    const emptyDashboard = makeDashboardState({
      profiles: [],
      activeProfileName: null,
    });
    const fake = createFakeOrchestrator({ dashboard: emptyDashboard });
    const { client } = await connectTestClient(t, {
      orchestrator: fake.orchestrator,
    });

    const defaultResult = await client.callTool({
      name: "list_gcloud_profiles",
      arguments: {},
    });
    assert.notEqual(defaultResult.isError, true);
    getFirstTextContent(defaultResult);
    assert.deepEqual(defaultResult.structuredContent, {
      dashboard: emptyDashboard,
    });

    const verifiedResult = await client.callTool({
      name: "list_gcloud_profiles",
      arguments: { verifyTokens: true },
    });
    assert.notEqual(verifiedResult.isError, true);
    assert.equal(fake.calls.getDashboardState.length, 2);
    assert.equal(fake.calls.getDashboardState[1]?.verifyTokens, true);
  });

  it("activate_gcloud_profile forwards arguments and returns result + dashboard", async (t) => {
    const dashboard = makeDashboardState({ activeProfileName: "prod" });
    const activationResult = makeActivationResult({
      profileName: "prod",
      chromeProfileDirectory: "Profile 2",
      chromeLaunched: false,
      oauthOutcome: { status: "authenticated", adcUpdated: false },
      openedUrl: null,
    });
    const fake = createFakeOrchestrator({ dashboard, activationResult });
    const { client } = await connectTestClient(t, {
      orchestrator: fake.orchestrator,
    });

    const response = await client.callTool({
      name: "activate_gcloud_profile",
      arguments: {
        profileName: "prod",
        chromeProfileDirectory: "Profile 2",
        forceOAuth: true,
        updateAdc: false,
        launchChrome: false,
        openConsole: false,
      },
    });

    assert.notEqual(response.isError, true);
    getFirstTextContent(response);
    assert.equal(fake.calls.activateProfile.length, 1);

    const captured = fake.calls.activateProfile[0];
    assert.ok(captured !== undefined);
    assert.equal(captured.profileName, "prod");
    assert.equal(captured.chromeProfileDirectory, "Profile 2");
    assert.equal(captured.forceOAuth, true);
    assert.equal(captured.updateAdc, false);
    assert.equal(captured.launchChrome, false);
    assert.equal(captured.openConsole, false);

    assert.deepEqual(response.structuredContent, {
      result: activationResult,
      dashboard,
    });
  });

  it("activate_gcloud_profile forwards updateAdc true and omits updateAdc when unspecified", async (t) => {
    const fake = createFakeOrchestrator();
    const { client } = await connectTestClient(t, {
      orchestrator: fake.orchestrator,
    });

    const withTrue = await client.callTool({
      name: "activate_gcloud_profile",
      arguments: { profileName: "work", updateAdc: true },
    });
    assert.notEqual(withTrue.isError, true);

    const omitted = await client.callTool({
      name: "activate_gcloud_profile",
      arguments: { profileName: "work" },
    });
    assert.notEqual(omitted.isError, true);

    assert.equal(fake.calls.activateProfile.length, 2);
    assert.equal(fake.calls.activateProfile[0]?.updateAdc, true);
    assert.equal(fake.calls.activateProfile[1]?.updateAdc, undefined);
    assert.equal(
      "updateAdc" in (fake.calls.activateProfile[1] ?? {}),
      false,
    );
  });

  it("activate_gcloud_profile forwards optional projectId and omits it when unspecified", async (t) => {
    const fake = createFakeOrchestrator();
    const { client } = await connectTestClient(t, {
      orchestrator: fake.orchestrator,
    });

    const withProject = await client.callTool({
      name: "activate_gcloud_profile",
      arguments: {
        profileName: "work",
        projectId: "mistymountain-assets",
      },
    });
    assert.notEqual(withProject.isError, true);

    const withoutProject = await client.callTool({
      name: "activate_gcloud_profile",
      arguments: { profileName: "work" },
    });
    assert.notEqual(withoutProject.isError, true);

    assert.equal(fake.calls.activateProfile.length, 2);
    assert.equal(
      fake.calls.activateProfile[0]?.projectId,
      "mistymountain-assets",
    );
    assert.equal(fake.calls.activateProfile[1]?.projectId, undefined);
    assert.equal(
      "projectId" in (fake.calls.activateProfile[1] ?? {}),
      false,
    );
  });

  it("activate_gcloud_profile returns isError: true cleanly when orchestrator throws ValidationError", async (t) => {
    const fake = createFakeOrchestrator({
      onActivateProfile: async () => {
        throw new ValidationError("Unknown gcloud profile: nonexistent");
      },
    });
    const { client } = await connectTestClient(t, {
      orchestrator: fake.orchestrator,
    });

    const errorResponse = await client.callTool({
      name: "activate_gcloud_profile",
      arguments: { profileName: "nonexistent" },
    });

    assert.equal(errorResponse.isError, true);
    const errorText = getFirstTextContent(errorResponse);
    assert.match(errorText, /Unknown gcloud profile: nonexistent/);

    // Server remains healthy for subsequent tool calls after a ValidationError
    const followup = await client.callTool({
      name: "list_gcloud_profiles",
      arguments: {},
    });
    assert.notEqual(followup.isError, true);
  });

  it("app_refresh_dashboard calls getDashboardState and returns structuredContent.dashboard", async (t) => {
    const dashboard = makeDashboardState();
    const fake = createFakeOrchestrator({ dashboard });
    const { client } = await connectTestClient(t, {
      orchestrator: fake.orchestrator,
    });

    const response = await client.callTool({
      name: "app_refresh_dashboard",
      arguments: {},
    });

    assert.notEqual(response.isError, true);
    assert.equal(fake.calls.getDashboardState.length, 1);
    assert.deepEqual(response.structuredContent, { dashboard });
  });

  it("app_set_profile_mapping sets and clears Chrome profile mappings", async (t) => {
    const dashboard = makeDashboardState();
    const fake = createFakeOrchestrator({ dashboard });
    const { client } = await connectTestClient(t, {
      orchestrator: fake.orchestrator,
    });

    const setResponse = await client.callTool({
      name: "app_set_profile_mapping",
      arguments: {
        profileName: "work",
        chromeProfileDirectory: "Profile 2",
      },
    });
    assert.notEqual(setResponse.isError, true);
    assert.deepEqual(setResponse.structuredContent, { dashboard });

    const clearResponse = await client.callTool({
      name: "app_set_profile_mapping",
      arguments: {
        profileName: "work",
        chromeProfileDirectory: null,
      },
    });
    assert.notEqual(clearResponse.isError, true);
    assert.deepEqual(clearResponse.structuredContent, { dashboard });

    assert.deepEqual(fake.calls.setProfileMapping, [
      { gcloudProfileName: "work", chromeProfileDirectory: "Profile 2" },
      { gcloudProfileName: "work", chromeProfileDirectory: null },
    ]);
  });

  it("app_update_settings forwards settings patch and returns structuredContent.dashboard", async (t) => {
    const dashboard = makeDashboardState();
    const fake = createFakeOrchestrator({ dashboard });
    const { client } = await connectTestClient(t, {
      orchestrator: fake.orchestrator,
    });

    const patch: PluginSettingsPatch = {
      openConsoleOnSwitch: false,
      updateAdcOnAuth: false,
      chromeBinaryPath: "/opt/chrome/google-chrome",
      chromeUserDataDir: null,
    };
    const response = await client.callTool({
      name: "app_update_settings",
      arguments: { ...patch },
    });

    assert.notEqual(response.isError, true);
    assert.deepEqual(response.structuredContent, { dashboard });
    assert.equal(fake.calls.updateSettings.length, 1);
    assert.deepEqual(fake.calls.updateSettings[0], patch);
  });

  it("app_update_settings resolves dedicated Chrome dir when useDedicatedChromeDir is true", async (t) => {
    const dedicatedDir = "/Users/alice/.config/gcloud-chrome-profiles";
    const refreshedDashboard = makeDashboardState({
      config: {
        ...createDefaultConfig(),
        chromeUserDataDir: dedicatedDir,
      },
    });
    const fake = createFakeOrchestrator({ dashboard: refreshedDashboard });
    let resolverCalls = 0;

    const { client } = await connectTestClient(t, {
      orchestrator: fake.orchestrator,
      resolveDedicatedChromeUserDataDir: () => {
        resolverCalls += 1;
        return dedicatedDir;
      },
    });

    const response = await client.callTool({
      name: "app_update_settings",
      arguments: { useDedicatedChromeDir: true },
    });

    assert.notEqual(response.isError, true);
    assert.equal(resolverCalls, 1);
    assert.equal(fake.calls.updateSettings.length, 1);
    assert.deepEqual(fake.calls.updateSettings[0], {
      chromeUserDataDir: dedicatedDir,
    });
    assert.equal(
      "useDedicatedChromeDir" in (fake.calls.updateSettings[0] ?? {}),
      false,
    );
    assert.deepEqual(response.structuredContent, {
      dashboard: refreshedDashboard,
    });
  });

  it("app_update_settings uses default dedicated Chrome dir when resolver is omitted and ignores useDedicatedChromeDir: false", async (t) => {
    const dashboard = makeDashboardState();
    const fake = createFakeOrchestrator({ dashboard });
    const { client } = await connectTestClient(t, {
      orchestrator: fake.orchestrator,
    });

    const enableResponse = await client.callTool({
      name: "app_update_settings",
      arguments: {
        useDedicatedChromeDir: true,
        openConsoleOnSwitch: false,
      },
    });
    assert.notEqual(enableResponse.isError, true);
    assert.equal(fake.calls.updateSettings.length, 1);
    const enabledPatch = fake.calls.updateSettings[0];
    assert.equal(enabledPatch?.openConsoleOnSwitch, false);
    const resolvedDir = enabledPatch?.chromeUserDataDir;
    if (typeof resolvedDir !== "string") {
      assert.fail("Expected chromeUserDataDir to be a string");
    }
    assert.ok(
      resolvedDir.replaceAll("\\", "/").endsWith("/gcloud-chrome-profiles"),
    );

    const noopResponse = await client.callTool({
      name: "app_update_settings",
      arguments: {
        useDedicatedChromeDir: false,
        updateAdcOnAuth: false,
      },
    });
    assert.notEqual(noopResponse.isError, true);
    assert.equal(fake.calls.updateSettings.length, 2);
    assert.deepEqual(fake.calls.updateSettings[1], { updateAdcOnAuth: false });
  });

  it("app_list_projects forwards account, profileName, and includeSystemProjects and returns projects and warning", async (t) => {
    const sampleProjects: GcpProject[] = [
      {
        projectId: "pmgraham-home-apps",
        name: "Home Apps",
        isSystemProject: false,
        configName: "home-apps",
      },
      {
        projectId: "sys-1234567890",
        name: "Apps Script",
        isSystemProject: true,
        configName: null,
      },
    ];
    const fake = createFakeOrchestrator({
      projectsResult: { projects: sampleProjects, warning: null },
    });
    const { client } = await connectTestClient(t, {
      orchestrator: fake.orchestrator,
    });

    const fullResponse = await client.callTool({
      name: "app_list_projects",
      arguments: {
        account: "pmgraham@gmail.com",
        profileName: "default",
        includeSystemProjects: true,
      },
    });
    assert.notEqual(fullResponse.isError, true);
    getFirstTextContent(fullResponse);
    assert.deepEqual(fullResponse.structuredContent, {
      projects: sampleProjects,
      warning: null,
    });
    assert.equal(fake.calls.listProjectsForAccount.length, 1);
    assert.deepEqual(fake.calls.listProjectsForAccount[0], {
      account: "pmgraham@gmail.com",
      profileName: "default",
      includeSystemProjects: true,
    });

    const minimalResponse = await client.callTool({
      name: "app_list_projects",
      arguments: { account: "pmgraham@gmail.com" },
    });
    assert.notEqual(minimalResponse.isError, true);
    assert.equal(fake.calls.listProjectsForAccount.length, 2);
    assert.equal(
      fake.calls.listProjectsForAccount[1]?.account,
      "pmgraham@gmail.com",
    );
  });

  it("app_list_projects returns non-null warning in structuredContent when fallback occurs", async (t) => {
    const fallbackProjects: GcpProject[] = [
      {
        projectId: "pmgraham-core",
        name: "pmgraham-core",
        isSystemProject: false,
        configName: "default",
      },
    ];
    const warning = "Live project listing failed; showing locally configured projects.";
    const fake = createFakeOrchestrator({
      projectsResult: { projects: fallbackProjects, warning },
    });
    const { client } = await connectTestClient(t, {
      orchestrator: fake.orchestrator,
    });

    const response = await client.callTool({
      name: "app_list_projects",
      arguments: { account: "pmgraham@gmail.com" },
    });
    assert.notEqual(response.isError, true);
    getFirstTextContent(response);
    assert.deepEqual(response.structuredContent, {
      projects: fallbackProjects,
      warning,
    });
  });

  it("app-only tools surface ValidationError as isError: true without crashing", async (t) => {
    const fake = createFakeOrchestrator({
      onSetProfileMapping: async () => {
        throw new ValidationError("Unknown Chrome profile directory");
      },
      onUpdateSettings: async () => {
        throw new ValidationError("Invalid chromeBinaryPath setting");
      },
      onListProjectsForAccount: async () => {
        throw new ValidationError("Invalid gcloud account");
      },
    });
    const { client } = await connectTestClient(t, {
      orchestrator: fake.orchestrator,
    });

    const mappingError = await client.callTool({
      name: "app_set_profile_mapping",
      arguments: { profileName: "work", chromeProfileDirectory: "Profile 99" },
    });
    assert.equal(mappingError.isError, true);
    assert.match(
      getFirstTextContent(mappingError),
      /Unknown Chrome profile directory/,
    );

    const settingsError = await client.callTool({
      name: "app_update_settings",
      arguments: { chromeBinaryPath: "/opt/invalid-chrome" },
    });
    assert.equal(settingsError.isError, true);
    assert.match(
      getFirstTextContent(settingsError),
      /Invalid chromeBinaryPath setting/,
    );

    const projectsError = await client.callTool({
      name: "app_list_projects",
      arguments: { account: "--bad-account" },
    });
    assert.equal(projectsError.isError, true);
    assert.match(getFirstTextContent(projectsError), /Invalid gcloud account/);
  });
});
