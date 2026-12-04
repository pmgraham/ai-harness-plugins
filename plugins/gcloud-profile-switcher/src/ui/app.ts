import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import {
  DEFAULT_GCLOUD_TIMEOUT_MS,
  DEFAULT_OAUTH_TIMEOUT_MS,
  MAX_PROFILES,
  MAX_PROJECTS,
  assertValidChromeProfileDirectory,
  type ActivationResult,
  type ChromeProfile,
  type DashboardState,
  type GcpProject,
  type ManagedProfileView,
  type OAuthOutcome,
} from "../types.ts";
import {
  createInitialUiState,
  filterAccountGroups,
  formatAuthBadge,
  formatChromeBadge,
  groupProfilesByAccount,
  reduceUiState,
  type AccountProfileGroup,
  type UiAction,
  type UiState,
} from "./state.ts";

const APP_INFO = {
  name: "gcloud-profile-switcher-ui",
  version: "0.1.0",
} as const;

const AUTO_MATCH_VALUE = "";
const CUSTOM_DIR_VALUE = "__custom__";
const VERIFY_TOKENS_TIMEOUT_MS = DEFAULT_GCLOUD_TIMEOUT_MS * 2;
const LIST_PROJECTS_TIMEOUT_MS = DEFAULT_GCLOUD_TIMEOUT_MS * 2;
const ACTIVATE_TOOL_TIMEOUT_MS =
  DEFAULT_OAUTH_TIMEOUT_MS + DEFAULT_GCLOUD_TIMEOUT_MS;

export interface ExtractedToolPayload {
  readonly dashboard: DashboardState | null;
  readonly activation: ActivationResult | null;
}

export interface ExtractedProjectsPayload {
  readonly projects: readonly GcpProject[];
  readonly warning: string | null;
}

interface UiDomSlots {
  readonly headerSlot: HTMLElement;
  readonly bannerSlot: HTMLElement;
  readonly warningsSlot: HTMLElement;
  readonly statusSlot: HTMLElement;
  readonly searchInput: HTMLInputElement;
  readonly listSlot: HTMLElement;
  readonly detailSlot: HTMLElement;
  readonly settingsSlot: HTMLElement;
}

interface MappingDraft {
  groupId: string | null;
  selectValue: string;
  customDirectory: string;
}

interface SettingsDraft {
  loadedFromConfig: boolean;
  openConsoleOnSwitch: boolean;
  updateAdcOnAuth: boolean;
  chromeBinaryPath: string;
  chromeUserDataDir: string;
}

interface UiController {
  state: UiState;
  hasHostToolEvent: boolean;
  settingsOpen: boolean;
  projectsRequestSeq: number;
  projectsInFlightKey: string | null;
  readonly selectedProjectByGroup: Map<string, string>;
  readonly includeSystemByGroup: Map<string, boolean>;
  readonly projectsCache: Map<string, ExtractedProjectsPayload>;
  readonly projectsErrorByKey: Map<string, string>;
  readonly mappingDraft: MappingDraft;
  readonly settingsDraft: SettingsDraft;
  readonly app: App;
  readonly slots: UiDomSlots;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidOAuthOutcome(value: unknown): value is OAuthOutcome {
  if (!isPlainRecord(value)) {
    return false;
  }
  const status = value["status"];
  if (status === "skipped_valid") {
    return true;
  }
  if (status === "authenticated") {
    return typeof value["adcUpdated"] === "boolean";
  }
  if (status === "failed") {
    return typeof value["error"] === "string";
  }
  return false;
}

function isValidDashboardState(value: unknown): value is DashboardState {
  if (!isPlainRecord(value)) {
    return false;
  }
  const profiles = value["profiles"];
  if (!Array.isArray(profiles) || profiles.length > MAX_PROFILES) {
    return false;
  }
  if (!Array.isArray(value["chromeProfiles"])) {
    return false;
  }
  if (!isPlainRecord(value["config"])) {
    return false;
  }
  return isPlainRecord(value["chromeDiscovery"]);
}

function isValidActivationResult(value: unknown): value is ActivationResult {
  if (!isPlainRecord(value)) {
    return false;
  }
  if (
    typeof value["profileName"] !== "string" ||
    value["profileName"].trim().length === 0
  ) {
    return false;
  }
  if (
    typeof value["activated"] !== "boolean" ||
    typeof value["chromeProfileDirectory"] !== "string" ||
    typeof value["chromeCreated"] !== "boolean" ||
    typeof value["chromeLaunched"] !== "boolean"
  ) {
    return false;
  }
  return isValidOAuthOutcome(value["oauthOutcome"]);
}

function isValidGcpProject(value: unknown): value is GcpProject {
  if (!isPlainRecord(value)) {
    return false;
  }
  const projectId = value["projectId"];
  if (typeof projectId !== "string" || projectId.trim().length === 0) {
    return false;
  }
  if (typeof value["name"] !== "string") {
    return false;
  }
  if (typeof value["isSystemProject"] !== "boolean") {
    return false;
  }
  const configName = value["configName"];
  return configName === null || typeof configName === "string";
}

export function extractDashboardFromToolResult(
  result: unknown,
): ExtractedToolPayload {
  if (!isPlainRecord(result)) {
    return { dashboard: null, activation: null };
  }
  const structured = result["structuredContent"];
  if (!isPlainRecord(structured)) {
    return { dashboard: null, activation: null };
  }
  const rawDashboard = structured["dashboard"];
  const rawActivation = structured["result"];
  return {
    dashboard: isValidDashboardState(rawDashboard) ? rawDashboard : null,
    activation: isValidActivationResult(rawActivation) ? rawActivation : null,
  };
}

export function extractProjectsFromToolResult(
  result: unknown,
): ExtractedProjectsPayload {
  if (!isPlainRecord(result)) {
    return { projects: [], warning: null };
  }
  const structured = result["structuredContent"];
  if (!isPlainRecord(structured)) {
    return { projects: [], warning: null };
  }
  const rawProjects = structured["projects"];
  if (!Array.isArray(rawProjects) || rawProjects.length > MAX_PROJECTS) {
    return { projects: [], warning: null };
  }

  const rawWarning = structured["warning"];
  let warning: string | null = null;
  if (typeof rawWarning === "string") {
    warning = rawWarning;
  } else if (rawWarning !== undefined && rawWarning !== null) {
    return { projects: [], warning: null };
  }

  const projects: GcpProject[] = [];
  for (const item of rawProjects) {
    if (!isValidGcpProject(item)) {
      return { projects: [], warning: null };
    }
    projects.push({
      projectId: item.projectId,
      name: item.name,
      isSystemProject: item.isSystemProject,
      configName: item.configName,
    });
  }
  return { projects, warning };
}

function extractToolErrorText(result: unknown, fallback: string): string {
  if (!isPlainRecord(result) || !Array.isArray(result["content"])) {
    return fallback;
  }
  const parts: string[] = [];
  for (const item of result["content"]) {
    if (isPlainRecord(item) && item["type"] === "text") {
      const text = item["text"];
      if (typeof text === "string" && text.trim().length > 0) {
        parts.push(text.trim());
      }
    }
  }
  return parts.length > 0 ? parts.join(" ") : fallback;
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return String(error);
}

function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className !== undefined && className.length > 0) {
    el.className = className;
  }
  if (text !== undefined) {
    el.textContent = text;
  }
  return el;
}

function isUiBusy(state: UiState): boolean {
  const kind = state.phase.kind;
  return kind === "loading" || kind === "activating" || kind === "saving_config";
}

function buildProjectsCacheKey(groupId: string, includeSystem: boolean): string {
  return `${groupId}::${includeSystem ? "1" : "0"}`;
}

function localProjectsToGcpProjects(
  group: AccountProfileGroup,
): readonly GcpProject[] {
  return group.localProjects.map((entry) => ({
    projectId: entry.projectId,
    name: entry.projectId,
    isSystemProject: entry.projectId.startsWith("sys-"),
    configName: entry.configName,
  }));
}

function getAccountGroups(
  dashboard: DashboardState | null,
): readonly AccountProfileGroup[] {
  if (dashboard === null || dashboard.profiles.length === 0) {
    return [];
  }
  return groupProfilesByAccount(dashboard.profiles);
}

function findSelectedAccountGroup(
  state: UiState,
  groups: readonly AccountProfileGroup[],
): AccountProfileGroup | null {
  if (groups.length === 0) {
    return null;
  }
  if (state.selectedProfileName !== null) {
    const matched = groups.find((group) =>
      group.profiles.some(
        (profile) => profile.gcloud.name === state.selectedProfileName,
      ),
    );
    if (matched !== undefined) {
      return matched;
    }
  }
  return groups.find((group) => group.isActive) ?? groups[0] ?? null;
}

function resolveAvailableProjects(
  controller: UiController,
  group: AccountProfileGroup,
): readonly GcpProject[] {
  const includeSystem = controller.includeSystemByGroup.get(group.groupId) ?? false;
  const cacheKey = buildProjectsCacheKey(group.groupId, includeSystem);
  const cached = controller.projectsCache.get(cacheKey);
  if (cached !== undefined) {
    return cached.projects;
  }
  return localProjectsToGcpProjects(group);
}

function resolveSelectedProjectId(
  controller: UiController,
  group: AccountProfileGroup,
  projects: readonly GcpProject[],
): string | null {
  const availableIds = new Set(projects.map((project) => project.projectId));
  const stored = controller.selectedProjectByGroup.get(group.groupId);
  if (
    stored !== undefined &&
    (availableIds.size === 0 || availableIds.has(stored))
  ) {
    return stored;
  }
  const primaryProject = group.primaryProfile.gcloud.project;
  if (
    primaryProject !== null &&
    (availableIds.size === 0 || availableIds.has(primaryProject))
  ) {
    return primaryProject;
  }
  return projects[0]?.projectId ?? primaryProject;
}

function formatProjectOptionLabel(project: GcpProject): string {
  const trimmedName = project.name.trim();
  const baseLabel =
    trimmedName.length > 0 && trimmedName !== project.projectId
      ? `${project.projectId} — ${trimmedName}`
      : project.projectId;
  const configName = project.configName?.trim() ?? "";
  return configName.length > 0
    ? `${baseLabel} (config: ${configName})`
    : baseLabel;
}

function formatConfigBadgeLabel(group: AccountProfileGroup): string {
  if (group.profiles.length === 1) {
    return `config: ${group.primaryProfile.gcloud.name}`;
  }
  return `${group.profiles.length} configs`;
}

function formatActivationDetails(activation: ActivationResult): string {
  const segments: string[] = [];
  if (activation.chromeCreated) {
    segments.push(`Created Chrome profile "${activation.chromeProfileDirectory}"`);
  } else {
    segments.push(`Chrome profile "${activation.chromeProfileDirectory}"`);
  }
  segments.push(
    activation.chromeLaunched ? "Chrome launched" : "Chrome not launched",
  );
  if (activation.oauthOutcome.status === "authenticated") {
    segments.push(
      activation.oauthOutcome.adcUpdated
        ? "OAuth + ADC updated"
        : "OAuth refreshed",
    );
  } else if (activation.oauthOutcome.status === "skipped_valid") {
    segments.push("OAuth skipped (valid)");
  }
  if (activation.openedUrl !== null) {
    segments.push(`URL: ${activation.openedUrl}`);
  }
  return segments.join(" · ");
}

function formatChromeOptionLabel(chrome: ChromeProfile): string {
  const name =
    chrome.displayName.trim().length > 0
      ? chrome.displayName.trim()
      : chrome.directory;
  const emailPart = chrome.email !== null ? ` (${chrome.email})` : "";
  return `${name} — ${chrome.directory}${emailPart}`;
}

function formatLocationValue(profile: ManagedProfileView): string {
  const parts: string[] = [];
  if (profile.gcloud.region !== null) {
    parts.push(profile.gcloud.region);
  }
  if (profile.gcloud.zone !== null) {
    parts.push(profile.gcloud.zone);
  }
  return parts.length > 0 ? parts.join(" / ") : "not set";
}

function applyHostContext(ctx: McpUiHostContext | undefined): void {
  if (ctx === undefined) {
    return;
  }
  if (ctx.theme === "light" || ctx.theme === "dark") {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables !== undefined) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function syncDraftsFromState(controller: UiController): void {
  const dashboard = controller.state.dashboard;
  if (dashboard === null) {
    return;
  }

  if (!controller.settingsDraft.loadedFromConfig) {
    controller.settingsDraft.loadedFromConfig = true;
    controller.settingsDraft.openConsoleOnSwitch =
      dashboard.config.openConsoleOnSwitch;
    controller.settingsDraft.updateAdcOnAuth = dashboard.config.updateAdcOnAuth;
    controller.settingsDraft.chromeBinaryPath =
      dashboard.config.chromeBinaryPath ?? "";
    controller.settingsDraft.chromeUserDataDir =
      dashboard.config.chromeUserDataDir ?? "";
  }

  const groups = getAccountGroups(dashboard);
  const selectedGroup = findSelectedAccountGroup(controller.state, groups);
  if (selectedGroup === null) {
    controller.mappingDraft.groupId = null;
    return;
  }
  if (controller.mappingDraft.groupId === selectedGroup.groupId) {
    return;
  }

  const discoveredDirs = new Set(
    dashboard.chromeProfiles.map((profile) => profile.directory),
  );
  controller.mappingDraft.groupId = selectedGroup.groupId;
  const mapped = selectedGroup.primaryProfile.mappedChromeDirectory;
  if (mapped === null) {
    controller.mappingDraft.selectValue = AUTO_MATCH_VALUE;
    controller.mappingDraft.customDirectory = "";
    return;
  }
  if (discoveredDirs.has(mapped)) {
    controller.mappingDraft.selectValue = mapped;
    controller.mappingDraft.customDirectory = "";
    return;
  }
  controller.mappingDraft.selectValue = CUSTOM_DIR_VALUE;
  controller.mappingDraft.customDirectory = mapped;
}

function clearProjectsCache(controller: UiController): void {
  controller.projectsCache.clear();
  controller.projectsErrorByKey.clear();
  controller.projectsInFlightKey = null;
  controller.projectsRequestSeq += 1;
}

function syncActivatedProjectSelection(
  controller: UiController,
  profileName: string,
): void {
  const groups = getAccountGroups(controller.state.dashboard);
  const group = groups.find((entry) =>
    entry.profiles.some((profile) => profile.gcloud.name === profileName),
  );
  if (group === undefined) {
    return;
  }
  const activeProject = group.primaryProfile.gcloud.project;
  if (activeProject !== null) {
    controller.selectedProjectByGroup.set(group.groupId, activeProject);
  }
}

function ensureProjectsLoadedForSelectedGroup(controller: UiController): void {
  const groups = getAccountGroups(controller.state.dashboard);
  const group = findSelectedAccountGroup(controller.state, groups);
  if (group === null) {
    return;
  }
  const includeSystem =
    controller.includeSystemByGroup.get(group.groupId) ?? false;
  void callListProjects(controller, group, includeSystem, false);
}

function dispatch(controller: UiController, action: UiAction): void {
  controller.state = reduceUiState(controller.state, action);
  if (action.type === "config_saved" || action.type === "dashboard_loaded") {
    controller.settingsDraft.loadedFromConfig = false;
    controller.mappingDraft.groupId = null;
  }
  if (action.type === "activation_succeeded") {
    controller.mappingDraft.groupId = null;
    syncActivatedProjectSelection(controller, action.result.profileName);
    clearProjectsCache(controller);
  }
  syncDraftsFromState(controller);
  renderAll(controller);

  if (
    action.type === "dashboard_loaded" ||
    action.type === "activation_succeeded" ||
    action.type === "select_profile"
  ) {
    ensureProjectsLoadedForSelectedGroup(controller);
  }
}

async function callListProjects(
  controller: UiController,
  group: AccountProfileGroup,
  includeSystemProjects: boolean,
  forceRefresh: boolean,
): Promise<void> {
  const cacheKey = buildProjectsCacheKey(group.groupId, includeSystemProjects);
  if (
    !forceRefresh &&
    (controller.projectsCache.has(cacheKey) ||
      controller.projectsInFlightKey === cacheKey)
  ) {
    return;
  }

  controller.projectsRequestSeq += 1;
  const requestSeq = controller.projectsRequestSeq;
  controller.projectsInFlightKey = cacheKey;
  controller.projectsErrorByKey.delete(cacheKey);
  renderProfileList(controller);

  try {
    const result = await controller.app.callServerTool(
      {
        name: "app_list_projects",
        arguments: {
          account: group.account,
          profileName: group.primaryProfile.gcloud.name,
          includeSystemProjects,
        },
      },
      { timeout: LIST_PROJECTS_TIMEOUT_MS },
    );
    if (requestSeq !== controller.projectsRequestSeq) {
      return;
    }
    controller.projectsInFlightKey = null;
    if (result.isError === true) {
      controller.projectsErrorByKey.set(
        cacheKey,
        extractToolErrorText(result, "Failed to load GCP projects."),
      );
      renderProfileList(controller);
      return;
    }
    const extracted = extractProjectsFromToolResult(result);
    controller.projectsCache.set(cacheKey, extracted);
    const nextProject = resolveSelectedProjectId(
      controller,
      group,
      extracted.projects,
    );
    if (nextProject !== null) {
      controller.selectedProjectByGroup.set(group.groupId, nextProject);
    }
    renderProfileList(controller);
  } catch (error: unknown) {
    if (requestSeq !== controller.projectsRequestSeq) {
      return;
    }
    controller.projectsInFlightKey = null;
    controller.projectsErrorByKey.set(cacheKey, formatErrorMessage(error));
    renderProfileList(controller);
  }
}

async function callRefreshDashboard(
  controller: UiController,
  verifyTokens: boolean,
): Promise<void> {
  clearProjectsCache(controller);
  dispatch(controller, { type: "load_started" });
  try {
    const result = await controller.app.callServerTool(
      {
        name: "app_refresh_dashboard",
        arguments: { verifyTokens },
      },
      {
        timeout: verifyTokens
          ? VERIFY_TOKENS_TIMEOUT_MS
          : DEFAULT_GCLOUD_TIMEOUT_MS,
      },
    );
    if (result.isError === true) {
      dispatch(controller, {
        type: "operation_failed",
        message: extractToolErrorText(result, "Failed to refresh profiles."),
      });
      return;
    }
    const { dashboard } = extractDashboardFromToolResult(result);
    if (dashboard === null) {
      dispatch(controller, {
        type: "operation_failed",
        message: "Server returned an invalid dashboard payload.",
      });
      return;
    }
    dispatch(controller, { type: "dashboard_loaded", dashboard });
  } catch (error: unknown) {
    dispatch(controller, {
      type: "operation_failed",
      message: `Refresh failed: ${formatErrorMessage(error)}`,
    });
  }
}

async function callActivateProfile(
  controller: UiController,
  profileName: string,
  forceOAuth: boolean,
  projectId: string | null = null,
): Promise<void> {
  dispatch(controller, { type: "activation_started", profileName });
  try {
    const trimmedProject =
      projectId !== null && projectId.trim().length > 0
        ? projectId.trim()
        : null;
    const toolArgs: Record<string, unknown> = {
      profileName,
      ...(trimmedProject !== null ? { projectId: trimmedProject } : {}),
      ...(forceOAuth ? { forceOAuth: true } : {}),
    };
    const result = await controller.app.callServerTool(
      {
        name: "activate_gcloud_profile",
        arguments: toolArgs,
      },
      { timeout: ACTIVATE_TOOL_TIMEOUT_MS },
    );
    if (result.isError === true) {
      dispatch(controller, {
        type: "operation_failed",
        message: extractToolErrorText(
          result,
          `Failed to activate "${profileName}".`,
        ),
      });
      return;
    }
    const { dashboard, activation } = extractDashboardFromToolResult(result);
    if (dashboard !== null && activation !== null) {
      dispatch(controller, {
        type: "activation_succeeded",
        result: activation,
        dashboard,
      });
      return;
    }
    if (dashboard !== null) {
      dispatch(controller, { type: "dashboard_loaded", dashboard });
      return;
    }
    dispatch(controller, {
      type: "operation_failed",
      message: "Activation returned an unexpected response payload.",
    });
  } catch (error: unknown) {
    dispatch(controller, {
      type: "operation_failed",
      message: `Activation failed: ${formatErrorMessage(error)}`,
    });
  }
}

function resolveMappingDirectoryFromDraft(
  draft: MappingDraft,
): { readonly ok: true; readonly directory: string | null } | { readonly ok: false; readonly message: string } {
  if (draft.selectValue === CUSTOM_DIR_VALUE) {
    try {
      const valid = assertValidChromeProfileDirectory(
        draft.customDirectory.trim(),
      );
      return { ok: true, directory: valid };
    } catch (error: unknown) {
      return { ok: false, message: formatErrorMessage(error) };
    }
  }
  return {
    ok: true,
    directory: draft.selectValue === AUTO_MATCH_VALUE ? null : draft.selectValue,
  };
}

async function saveSingleMemberMapping(
  controller: UiController,
  profileName: string,
  chromeProfileDirectory: string | null,
): Promise<
  | { readonly ok: true; readonly dashboard: DashboardState }
  | { readonly ok: false; readonly message: string }
> {
  const result = await controller.app.callServerTool(
    {
      name: "app_set_profile_mapping",
      arguments: { profileName, chromeProfileDirectory },
    },
    { timeout: DEFAULT_GCLOUD_TIMEOUT_MS },
  );
  if (result.isError === true) {
    return {
      ok: false,
      message: extractToolErrorText(result, "Failed to save Chrome mapping."),
    };
  }
  const { dashboard } = extractDashboardFromToolResult(result);
  if (dashboard === null) {
    return {
      ok: false,
      message: "Server returned an invalid dashboard after saving mapping.",
    };
  }
  return { ok: true, dashboard };
}

async function callSaveMapping(
  controller: UiController,
  group: AccountProfileGroup,
): Promise<void> {
  const resolved = resolveMappingDirectoryFromDraft(controller.mappingDraft);
  if (!resolved.ok) {
    dispatch(controller, { type: "operation_failed", message: resolved.message });
    return;
  }
  const chromeProfileDirectory = resolved.directory;
  const members = group.profiles.slice(0, MAX_PROFILES);

  dispatch(controller, { type: "saving_started" });
  try {
    let latestDashboard: DashboardState | null = null;
    for (const member of members) {
      const outcome = await saveSingleMemberMapping(
        controller,
        member.gcloud.name,
        chromeProfileDirectory,
      );
      if (!outcome.ok) {
        dispatch(controller, {
          type: "operation_failed",
          message: outcome.message,
        });
        return;
      }
      latestDashboard = outcome.dashboard;
    }
    if (latestDashboard === null) {
      dispatch(controller, {
        type: "operation_failed",
        message: "No profile configurations found to update.",
      });
      return;
    }
    const message =
      chromeProfileDirectory === null
        ? `Reset "${group.displayLabel}" to auto-match Chrome profile.`
        : `Mapped "${group.displayLabel}" to Chrome profile "${chromeProfileDirectory}".`;
    dispatch(controller, {
      type: "config_saved",
      dashboard: latestDashboard,
      message,
    });
  } catch (error: unknown) {
    dispatch(controller, {
      type: "operation_failed",
      message: `Save mapping failed: ${formatErrorMessage(error)}`,
    });
  }
}

async function callSaveSettings(controller: UiController): Promise<void> {
  const draft = controller.settingsDraft;
  const binaryPath = draft.chromeBinaryPath.trim();
  const userDataDir = draft.chromeUserDataDir.trim();

  dispatch(controller, { type: "saving_started" });
  try {
    const result = await controller.app.callServerTool(
      {
        name: "app_update_settings",
        arguments: {
          openConsoleOnSwitch: draft.openConsoleOnSwitch,
          updateAdcOnAuth: draft.updateAdcOnAuth,
          chromeBinaryPath: binaryPath.length > 0 ? binaryPath : null,
          chromeUserDataDir: userDataDir.length > 0 ? userDataDir : null,
        },
      },
      { timeout: DEFAULT_GCLOUD_TIMEOUT_MS },
    );
    if (result.isError === true) {
      dispatch(controller, {
        type: "operation_failed",
        message: extractToolErrorText(result, "Failed to update settings."),
      });
      return;
    }
    const { dashboard } = extractDashboardFromToolResult(result);
    if (dashboard === null) {
      dispatch(controller, {
        type: "operation_failed",
        message: "Server returned an invalid dashboard after saving settings.",
      });
      return;
    }
    dispatch(controller, {
      type: "config_saved",
      dashboard,
      message: "Saved global preferences.",
    });
  } catch (error: unknown) {
    dispatch(controller, {
      type: "operation_failed",
      message: `Save settings failed: ${formatErrorMessage(error)}`,
    });
  }
}

async function callUseDedicatedChromeDir(
  controller: UiController,
): Promise<void> {
  dispatch(controller, { type: "saving_started" });
  try {
    const result = await controller.app.callServerTool(
      {
        name: "app_update_settings",
        arguments: { useDedicatedChromeDir: true },
      },
      { timeout: DEFAULT_GCLOUD_TIMEOUT_MS },
    );
    if (result.isError === true) {
      dispatch(controller, {
        type: "operation_failed",
        message: extractToolErrorText(
          result,
          "Failed to enable dedicated Chrome profile folder.",
        ),
      });
      return;
    }
    const { dashboard } = extractDashboardFromToolResult(result);
    if (dashboard === null) {
      dispatch(controller, {
        type: "operation_failed",
        message:
          "Server returned an invalid dashboard after updating Chrome folder.",
      });
      return;
    }
    dispatch(controller, {
      type: "config_saved",
      dashboard,
      message: "Switched to dedicated Chrome profile folder.",
    });
  } catch (error: unknown) {
    dispatch(controller, {
      type: "operation_failed",
      message: `Failed to switch Chrome folder: ${formatErrorMessage(error)}`,
    });
  }
}

function createUseDedicatedChromeButton(
  controller: UiController,
  busy: boolean,
  compact: boolean,
): HTMLButtonElement {
  const btn = createEl(
    "button",
    compact ? "btn btn--primary btn--compact" : "btn",
    "Use Dedicated Chrome Folder (Recommended)",
  );
  btn.type = "button";
  btn.disabled = busy;
  btn.addEventListener("click", () => {
    void callUseDedicatedChromeDir(controller);
  });
  return btn;
}

function buildShell(
  root: HTMLElement,
  onFilterChange: (q: string) => void,
): UiDomSlots {
  const headerSlot = createEl("header", "header");
  const bannerSlot = createEl("div");
  const warningsSlot = createEl("div");
  const statusSlot = createEl("div");

  const workspace = createEl("div", "workspace");
  const listPane = createEl("section", "list-pane");
  listPane.setAttribute("aria-label", "gcloud accounts");

  const searchRow = createEl("div", "search-row");
  const searchInput = createEl("input", "input");
  searchInput.type = "search";
  searchInput.placeholder =
    "Filter by account, project, config, or Chrome profile...";
  searchInput.setAttribute("aria-label", "Filter gcloud accounts");
  searchInput.addEventListener("input", () => {
    onFilterChange(searchInput.value);
  });
  searchRow.append(searchInput);

  const listSlot = createEl("div", "profile-list");
  listPane.append(searchRow, listSlot);

  const detailSlot = createEl("section", "detail-pane");
  detailSlot.setAttribute("aria-label", "Selected account configuration");

  workspace.append(listPane, detailSlot);

  const settingsSlot = createEl("section");
  settingsSlot.setAttribute("aria-label", "Global preferences");

  root.replaceChildren(
    headerSlot,
    bannerSlot,
    warningsSlot,
    statusSlot,
    workspace,
    settingsSlot,
  );

  return {
    headerSlot,
    bannerSlot,
    warningsSlot,
    statusSlot,
    searchInput,
    listSlot,
    detailSlot,
    settingsSlot,
  };
}

function renderHeader(controller: UiController): void {
  const busy = isUiBusy(controller.state);
  const groups = getAccountGroups(controller.state.dashboard);
  const activeGroup = groups.find((group) => group.isActive) ?? null;
  const activeLabel =
    activeGroup?.displayLabel ??
    controller.state.dashboard?.activeProfileName ??
    null;

  const brand = createEl("div", "header-brand");
  const title = createEl("h1", "header-title", "gcloud Profiles");
  const pillClass =
    activeLabel !== null ? "active-pill" : "active-pill active-pill--none";
  const pillText =
    activeLabel !== null ? `Active: ${activeLabel}` : "No active profile";
  brand.append(title, createEl("span", pillClass, pillText));

  const actions = createEl("div", "header-actions");
  const refreshBtn = createEl("button", "btn", "Refresh");
  refreshBtn.type = "button";
  refreshBtn.disabled = busy;
  refreshBtn.addEventListener("click", () => {
    void callRefreshDashboard(controller, false);
  });

  const verifyBtn = createEl("button", "btn", "Verify Auth");
  verifyBtn.type = "button";
  verifyBtn.disabled = busy;
  verifyBtn.addEventListener("click", () => {
    void callRefreshDashboard(controller, true);
  });

  actions.append(refreshBtn, verifyBtn);
  controller.slots.headerSlot.replaceChildren(brand, actions);
}

function renderBanner(controller: UiController): void {
  const banner = controller.state.bannerMessage;
  if (banner === null) {
    controller.slots.bannerSlot.replaceChildren();
    controller.slots.bannerSlot.className = "hidden";
    return;
  }

  controller.slots.bannerSlot.className = "";
  const container = createEl(
    "div",
    `banner ${banner.tone === "error" ? "banner--error" : "banner--success"}`,
  );
  container.setAttribute("role", "status");

  const body = createEl("div", "banner-body");
  body.append(createEl("div", "banner-main", banner.text));

  const activation = controller.state.lastActivation;
  if (activation !== null && banner.text.includes(activation.profileName)) {
    body.append(
      createEl("div", "banner-meta", formatActivationDetails(activation)),
    );
  }

  const dismissBtn = createEl("button", "btn btn--ghost", "Dismiss");
  dismissBtn.type = "button";
  dismissBtn.setAttribute("aria-label", "Dismiss notification");
  dismissBtn.addEventListener("click", () => {
    dispatch(controller, { type: "dismiss_banner" });
  });

  container.append(body, dismissBtn);
  controller.slots.bannerSlot.replaceChildren(container);
}

function renderWarnings(controller: UiController): void {
  const dashboard = controller.state.dashboard;
  if (dashboard === null) {
    controller.slots.warningsSlot.replaceChildren();
    controller.slots.warningsSlot.className = "hidden";
    return;
  }

  const warningSet = new Set<string>(dashboard.warnings);
  if (warningSet.size === 0) {
    controller.slots.warningsSlot.replaceChildren();
    controller.slots.warningsSlot.className = "hidden";
    return;
  }

  controller.slots.warningsSlot.className = "";
  const box = createEl("div", "warnings");
  box.append(createEl("div", "warnings-title", "Notices"));
  const list = createEl("ul", "warnings-list");
  for (const warning of warningSet) {
    list.append(createEl("li", undefined, warning));
  }
  box.append(list);

  if (dashboard.warnings.length > 0 && !dashboard.config.chromeUserDataDir) {
    const actions = createEl("div", "header-actions");
    actions.append(
      createUseDedicatedChromeButton(
        controller,
        isUiBusy(controller.state),
        true,
      ),
    );
    box.append(actions);
  }

  controller.slots.warningsSlot.replaceChildren(box);
}

function renderPhaseStatus(controller: UiController): void {
  const phase = controller.state.phase;
  let message: string | null = null;
  if (phase.kind === "loading") {
    message = "Loading gcloud and Chrome profiles...";
  } else if (phase.kind === "activating") {
    message = `Activating "${phase.profileName}", verifying auth, and launching Chrome...`;
  } else if (phase.kind === "saving_config") {
    message = "Saving configuration...";
  }

  if (message === null) {
    controller.slots.statusSlot.replaceChildren();
    controller.slots.statusSlot.className = "hidden";
    return;
  }

  controller.slots.statusSlot.className = "";
  const bar = createEl("div", "status-bar", message);
  bar.setAttribute("role", "status");
  controller.slots.statusSlot.replaceChildren(bar);
}

function createMetaSpan(label: string, value: string): HTMLElement {
  const wrapper = createEl("span", "profile-meta-item");
  wrapper.append(
    createEl("span", "profile-meta-label", `${label}: `),
    document.createTextNode(value),
  );
  return wrapper;
}

function buildAccountCard(
  controller: UiController,
  group: AccountProfileGroup,
  isSelected: boolean,
  busy: boolean,
): HTMLElement {
  const primary = group.primaryProfile;
  const card = createEl(
    "article",
    isSelected ? "profile-card profile-card--selected" : "profile-card",
  );
  card.tabIndex = 0;
  card.setAttribute("aria-selected", String(isSelected));
  const selectGroup = (): void => {
    dispatch(controller, {
      type: "select_profile",
      profileName: primary.gcloud.name,
    });
  };
  card.addEventListener("click", selectGroup);
  card.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      selectGroup();
    }
  });

  const top = createEl("div", "profile-card-top");
  const titleGroup = createEl("div", "profile-card-title-group");
  titleGroup.append(createEl("span", "profile-name", group.displayLabel));
  if (group.isActive) {
    titleGroup.append(createEl("span", "badge badge--active", "Active"));
  }

  const activateBtn = createEl(
    "button",
    "btn btn--primary btn--compact",
    "Activate & Launch",
  );
  activateBtn.type = "button";
  activateBtn.disabled = busy;
  activateBtn.addEventListener("click", (event: MouseEvent) => {
    event.stopPropagation();
    const projects = resolveAvailableProjects(controller, group);
    const projectId = resolveSelectedProjectId(controller, group, projects);
    void callActivateProfile(controller, primary.gcloud.name, false, projectId);
  });
  top.append(titleGroup, activateBtn);

  let body: HTMLElement;
  if (isSelected) {
    body = buildProjectSelectorSection(controller, group, busy);
  } else {
    body = createEl("div", "profile-meta");
    body.append(
      createMetaSpan("Project", primary.gcloud.project ?? "No project set"),
    );
  }

  const footer = createEl("div", "profile-card-footer");
  const badges = createEl("div", "badge-row");
  badges.append(
    createEl("span", "badge badge--neutral", formatConfigBadgeLabel(group)),
  );
  const authBadge = formatAuthBadge(primary);
  badges.append(
    createEl("span", `badge badge--${authBadge.tone}`, authBadge.label),
  );
  const chromeBadge = formatChromeBadge(primary);
  badges.append(
    createEl(
      "span",
      chromeBadge.willCreate ? "badge badge--create" : "badge badge--neutral",
      `Chrome: ${chromeBadge.label}`,
    ),
  );
  footer.append(badges);

  card.append(top, body, footer);
  return card;
}

function renderProfileList(controller: UiController): void {
  const dashboard = controller.state.dashboard;
  if (dashboard === null) {
    const empty = createEl("div", "empty-state");
    empty.append(
      createEl("p", "empty-state-title", "Waiting for profile data"),
      createEl(
        "p",
        "empty-state-text",
        "Click Refresh to load gcloud accounts and Chrome profiles.",
      ),
    );
    controller.slots.listSlot.replaceChildren(empty);
    return;
  }

  if (dashboard.profiles.length === 0) {
    const empty = createEl("div", "empty-state");
    empty.append(
      createEl("p", "empty-state-title", "No gcloud configurations found"),
      createEl(
        "p",
        "empty-state-text",
        "Create a configuration with `gcloud config configurations create` then click Refresh.",
      ),
    );
    controller.slots.listSlot.replaceChildren(empty);
    return;
  }

  const allGroups = groupProfilesByAccount(dashboard.profiles);
  const visible = filterAccountGroups(allGroups, controller.state.filterQuery);
  if (visible.length === 0) {
    const empty = createEl("div", "empty-state");
    empty.append(
      createEl("p", "empty-state-title", "No matching accounts"),
      createEl(
        "p",
        "empty-state-text",
        `No accounts or projects matched "${controller.state.filterQuery}".`,
      ),
    );
    controller.slots.listSlot.replaceChildren(empty);
    return;
  }

  const selectedGroup = findSelectedAccountGroup(controller.state, allGroups);
  const busy = isUiBusy(controller.state);
  const cards = visible.map((group) =>
    buildAccountCard(
      controller,
      group,
      selectedGroup !== null && group.groupId === selectedGroup.groupId,
      busy,
    ),
  );
  controller.slots.listSlot.replaceChildren(...cards);
}

function buildProjectStatusHint(
  isLoading: boolean,
  errorText: string | undefined,
  warning: string | null,
): HTMLElement | null {
  if (isLoading) {
    return createEl("span", "field-hint", "Loading projects...");
  }
  if (errorText !== undefined) {
    return createEl("span", "field-hint field-hint--error", errorText);
  }
  if (warning !== null && warning.trim().length > 0) {
    return createEl("span", "field-hint field-hint--warning", warning);
  }
  return null;
}

function populateProjectSelectOptions(
  select: HTMLSelectElement,
  projects: readonly GcpProject[],
  selectedProjectId: string | null,
  isLoading: boolean,
): void {
  if (projects.length === 0) {
    const emptyOpt = createEl(
      "option",
      undefined,
      isLoading ? "Loading projects..." : "No projects available",
    );
    emptyOpt.value = "";
    select.append(emptyOpt);
    return;
  }
  for (const project of projects) {
    const opt = createEl("option", undefined, formatProjectOptionLabel(project));
    opt.value = project.projectId;
    select.append(opt);
  }
  if (selectedProjectId !== null) {
    select.value = selectedProjectId;
  }
}

function buildProjectSelectorSection(
  controller: UiController,
  group: AccountProfileGroup,
  busy: boolean,
): HTMLElement {
  const includeSystem =
    controller.includeSystemByGroup.get(group.groupId) ?? false;
  const cacheKey = buildProjectsCacheKey(group.groupId, includeSystem);
  const isLoading = controller.projectsInFlightKey === cacheKey;
  const cached = controller.projectsCache.get(cacheKey);
  const errorText = controller.projectsErrorByKey.get(cacheKey);
  const projects = resolveAvailableProjects(controller, group);
  const selectedProjectId = resolveSelectedProjectId(controller, group, projects);

  const section = createEl("div", "project-section");
  section.addEventListener("click", (event: MouseEvent) => {
    event.stopPropagation();
  });
  section.addEventListener("keydown", (event: KeyboardEvent) => {
    event.stopPropagation();
  });
  const selectField = createEl("div", "field");
  const selectId = "project-select";
  const label = createEl("label", "field-label", "Google Cloud Project");
  label.htmlFor = selectId;

  const select = createEl("select", "select");
  select.id = selectId;
  select.disabled = busy || projects.length === 0;
  populateProjectSelectOptions(select, projects, selectedProjectId, isLoading);
  select.addEventListener("change", () => {
    if (select.value.length > 0) {
      controller.selectedProjectByGroup.set(group.groupId, select.value);
    } else {
      controller.selectedProjectByGroup.delete(group.groupId);
    }
  });
  selectField.append(label, select);

  const controls = createEl("div", "project-controls");
  const sysCheckbox = createCheckboxField(
    "show-system-projects",
    "Show Apps Script (sys-*) projects",
    includeSystem,
    busy || isLoading,
    (checked) => {
      controller.includeSystemByGroup.set(group.groupId, checked);
      void callListProjects(controller, group, checked, true);
    },
  );
  const refreshProjectsBtn = createEl(
    "button",
    "btn btn--compact",
    "Refresh Projects",
  );
  refreshProjectsBtn.type = "button";
  refreshProjectsBtn.disabled = busy || isLoading;
  refreshProjectsBtn.addEventListener("click", () => {
    void callListProjects(controller, group, includeSystem, true);
  });
  controls.append(sysCheckbox, refreshProjectsBtn);

  section.append(selectField, controls);
  const hint = buildProjectStatusHint(
    isLoading,
    errorText,
    cached?.warning ?? null,
  );
  if (hint !== null) {
    section.append(hint);
  }
  return section;
}

function buildMetadataList(group: AccountProfileGroup): HTMLElement {
  const primary = group.primaryProfile;
  const authBadge = formatAuthBadge(primary);
  const chromeBadge = formatChromeBadge(primary);
  const configNames = group.profiles.map((p) => p.gcloud.name).join(", ");
  const rows: readonly (readonly [string, string])[] = [
    ["Account", group.account ?? "(none)"],
    ["Active Project", primary.gcloud.project ?? "No project set"],
    ["Local Configs", configNames],
    ["Region / Zone", formatLocationValue(primary)],
    ["Auth Status", authBadge.label],
    ["Chrome Target", `${chromeBadge.label} [${chromeBadge.directory}]`],
  ];

  const dl = createEl("dl", "meta-grid");
  for (const [term, value] of rows) {
    dl.append(createEl("dt", undefined, term), createEl("dd", undefined, value));
  }
  return dl;
}

function buildMappingForm(
  controller: UiController,
  group: AccountProfileGroup,
  chromeProfiles: readonly ChromeProfile[],
  busy: boolean,
): HTMLElement {
  const form = createEl("form", "form-stack");
  form.addEventListener("submit", (event: SubmitEvent) => {
    event.preventDefault();
    void callSaveMapping(controller, group);
  });

  const selectField = createEl("div", "field");
  const selectId = "chrome-mapping-select";
  const selectLabel = createEl("label", "field-label", "Chrome Profile Mapping");
  selectLabel.htmlFor = selectId;

  const select = createEl("select", "select");
  select.id = selectId;
  select.disabled = busy;

  const autoOpt = createEl("option", undefined, "Auto-match (recommended)");
  autoOpt.value = AUTO_MATCH_VALUE;
  select.append(autoOpt);

  for (const chrome of chromeProfiles) {
    const opt = createEl("option", undefined, formatChromeOptionLabel(chrome));
    opt.value = chrome.directory;
    select.append(opt);
  }

  const customOpt = createEl("option", undefined, "Custom directory name...");
  customOpt.value = CUSTOM_DIR_VALUE;
  select.append(customOpt);
  select.value = controller.mappingDraft.selectValue;

  const customField = createEl("div", "field");
  const customId = "chrome-custom-dir-input";
  const customLabel = createEl(
    "label",
    "field-label",
    "Custom Chrome Directory",
  );
  customLabel.htmlFor = customId;

  const customInput = createEl("input", "input");
  customInput.id = customId;
  customInput.type = "text";
  customInput.placeholder = "e.g. gcloud-work";
  customInput.value = controller.mappingDraft.customDirectory;
  customInput.disabled = busy;
  customInput.addEventListener("input", () => {
    controller.mappingDraft.customDirectory = customInput.value;
  });

  customField.append(
    customLabel,
    customInput,
    createEl(
      "span",
      "field-hint",
      "Chrome creates this directory automatically on launch if it does not exist.",
    ),
  );
  if (controller.mappingDraft.selectValue !== CUSTOM_DIR_VALUE) {
    customField.classList.add("hidden");
  }

  select.addEventListener("change", () => {
    controller.mappingDraft.selectValue = select.value;
    if (select.value === CUSTOM_DIR_VALUE) {
      customField.classList.remove("hidden");
      customInput.focus();
    } else {
      customField.classList.add("hidden");
    }
  });

  selectField.append(selectLabel, select);

  const saveBtn = createEl("button", "btn", "Save Mapping");
  saveBtn.type = "submit";
  saveBtn.disabled = busy;

  form.append(selectField, customField, saveBtn);
  return form;
}

function renderDetailPanel(controller: UiController): void {
  const dashboard = controller.state.dashboard;
  const groups = getAccountGroups(dashboard);
  const group = findSelectedAccountGroup(controller.state, groups);
  if (dashboard === null || group === null) {
    const empty = createEl("div", "empty-state");
    empty.append(
      createEl("p", "empty-state-title", "No account selected"),
      createEl(
        "p",
        "empty-state-text",
        "Select a gcloud account to pick a project, configure its Chrome mapping, or re-authenticate.",
      ),
    );
    controller.slots.detailSlot.replaceChildren(empty);
    return;
  }

  const busy = isUiBusy(controller.state);
  const panel = createEl("div", "panel");

  const header = createEl("div", "panel-header");
  header.append(createEl("h2", "panel-title", group.displayLabel));
  if (group.isActive) {
    header.append(createEl("span", "badge badge--active", "Active"));
  }

  const actions = createEl("div", "action-row");
  const activateBtn = createEl(
    "button",
    "btn btn--primary",
    "Activate & Launch Chrome",
  );
  activateBtn.type = "button";
  activateBtn.disabled = busy;
  activateBtn.addEventListener("click", () => {
    const projects = resolveAvailableProjects(controller, group);
    const projectId = resolveSelectedProjectId(controller, group, projects);
    void callActivateProfile(
      controller,
      group.primaryProfile.gcloud.name,
      false,
      projectId,
    );
  });

  const reauthBtn = createEl(
    "button",
    "btn",
    "Re-authenticate (Force OAuth)",
  );
  reauthBtn.type = "button";
  reauthBtn.disabled = busy;
  reauthBtn.addEventListener("click", () => {
    const projects = resolveAvailableProjects(controller, group);
    const projectId = resolveSelectedProjectId(controller, group, projects);
    void callActivateProfile(
      controller,
      group.primaryProfile.gcloud.name,
      true,
      projectId,
    );
  });
  actions.append(activateBtn, reauthBtn);

  const metaSection = createEl("div");
  metaSection.append(
    createEl("h3", "section-heading", "Account Details"),
    buildMetadataList(group),
  );

  const mappingSection = createEl("div");
  mappingSection.append(
    createEl("h3", "section-heading", "Chrome Association"),
    buildMappingForm(controller, group, dashboard.chromeProfiles, busy),
  );

  panel.append(
    header,
    actions,
    createEl("hr", "divider"),
    metaSection,
    createEl("hr", "divider"),
    mappingSection,
  );
  controller.slots.detailSlot.replaceChildren(panel);
}

function createCheckboxField(
  id: string,
  label: string,
  checked: boolean,
  disabled: boolean,
  onChange: (next: boolean) => void,
): HTMLElement {
  const row = createEl("label", "checkbox-row");
  row.htmlFor = id;
  const input = createEl("input");
  input.id = id;
  input.type = "checkbox";
  input.checked = checked;
  input.disabled = disabled;
  input.addEventListener("change", () => {
    onChange(input.checked);
  });
  row.append(input, document.createTextNode(label));
  return row;
}

function createTextSettingField(
  id: string,
  label: string,
  placeholder: string,
  value: string,
  disabled: boolean,
  onInput: (next: string) => void,
): HTMLElement {
  const field = createEl("div", "field");
  const labelEl = createEl("label", "field-label", label);
  labelEl.htmlFor = id;
  const input = createEl("input", "input");
  input.id = id;
  input.type = "text";
  input.placeholder = placeholder;
  input.value = value;
  input.disabled = disabled;
  input.addEventListener("input", () => {
    onInput(input.value);
  });
  field.append(labelEl, input);
  return field;
}

function renderSettingsAccordion(controller: UiController): void {
  const dashboard = controller.state.dashboard;
  if (dashboard === null) {
    controller.slots.settingsSlot.replaceChildren();
    return;
  }

  const busy = isUiBusy(controller.state);
  const draft = controller.settingsDraft;
  const details = createEl("details", "settings-accordion");
  details.open = controller.settingsOpen;
  details.addEventListener("toggle", () => {
    controller.settingsOpen = details.open;
  });

  details.append(createEl("summary", "settings-summary", "Global Preferences"));

  const form = createEl("form", "settings-body");
  form.addEventListener("submit", (event: SubmitEvent) => {
    event.preventDefault();
    void callSaveSettings(controller);
  });

  form.append(
    createCheckboxField(
      "pref-open-console",
      "Open Google Cloud Console when switching profiles",
      draft.openConsoleOnSwitch,
      busy,
      (next) => {
        draft.openConsoleOnSwitch = next;
      },
    ),
    createCheckboxField(
      "pref-update-adc",
      "Update Application Default Credentials (ADC) during OAuth",
      draft.updateAdcOnAuth,
      busy,
      (next) => {
        draft.updateAdcOnAuth = next;
      },
    ),
    createTextSettingField(
      "pref-chrome-binary",
      "Chrome Binary Path (optional)",
      "Auto-detected if blank",
      draft.chromeBinaryPath,
      busy,
      (next) => {
        draft.chromeBinaryPath = next;
      },
    ),
    createTextSettingField(
      "pref-chrome-userdata",
      "Chrome User Data Directory (optional)",
      dashboard.chromeDiscovery.userDataDir || "Auto-detected if blank",
      draft.chromeUserDataDir,
      busy,
      (next) => {
        draft.chromeUserDataDir = next;
      },
    ),
  );

  const actions = createEl("div", "action-row");
  const saveBtn = createEl("button", "btn", "Save Settings");
  saveBtn.type = "submit";
  saveBtn.disabled = busy;
  actions.append(
    saveBtn,
    createUseDedicatedChromeButton(controller, busy, false),
  );
  form.append(actions);

  details.append(form);
  controller.slots.settingsSlot.replaceChildren(details);
}

function renderAll(controller: UiController): void {
  renderHeader(controller);
  renderBanner(controller);
  renderWarnings(controller);
  renderPhaseStatus(controller);
  renderProfileList(controller);
  renderDetailPanel(controller);
  renderSettingsAccordion(controller);
}

function wireAppLifecycleHandlers(controller: UiController): void {
  controller.app.ontoolinput = (params) => {
    controller.hasHostToolEvent = true;
    const args = params.arguments;
    if (isPlainRecord(args) && typeof args["profileName"] === "string") {
      const name = args["profileName"].trim();
      if (name.length > 0) {
        dispatch(controller, { type: "activation_started", profileName: name });
        return;
      }
    }
    if (controller.state.dashboard === null) {
      dispatch(controller, { type: "load_started" });
    }
  };

  controller.app.ontoolresult = (params) => {
    controller.hasHostToolEvent = true;
    if (params.isError === true) {
      dispatch(controller, {
        type: "operation_failed",
        message: extractToolErrorText(params, "Tool execution failed."),
      });
      return;
    }
    const { dashboard, activation } = extractDashboardFromToolResult(params);
    if (dashboard !== null && activation !== null) {
      dispatch(controller, {
        type: "activation_succeeded",
        result: activation,
        dashboard,
      });
      return;
    }
    if (dashboard !== null) {
      dispatch(controller, { type: "dashboard_loaded", dashboard });
    }
  };

  controller.app.ontoolcancelled = (params) => {
    controller.hasHostToolEvent = true;
    const reason =
      typeof params.reason === "string" && params.reason.trim().length > 0
        ? `Operation cancelled: ${params.reason.trim()}`
        : "Operation was cancelled.";
    dispatch(controller, { type: "operation_failed", message: reason });
  };

  controller.app.onhostcontextchanged = (ctx) => {
    applyHostContext(ctx);
  };
}

async function bootstrapUi(): Promise<void> {
  const root = document.getElementById("app");
  if (root === null) {
    return;
  }

  const app = new App(APP_INFO, {});
  let controllerRef: UiController | null = null;
  const slots = buildShell(root, (query) => {
    if (controllerRef !== null) {
      dispatch(controllerRef, { type: "set_filter", query });
    }
  });

  const controller: UiController = {
    state: createInitialUiState(),
    hasHostToolEvent: false,
    settingsOpen: false,
    projectsRequestSeq: 0,
    projectsInFlightKey: null,
    selectedProjectByGroup: new Map(),
    includeSystemByGroup: new Map(),
    projectsCache: new Map(),
    projectsErrorByKey: new Map(),
    mappingDraft: {
      groupId: null,
      selectValue: AUTO_MATCH_VALUE,
      customDirectory: "",
    },
    settingsDraft: {
      loadedFromConfig: false,
      openConsoleOnSwitch: true,
      updateAdcOnAuth: true,
      chromeBinaryPath: "",
      chromeUserDataDir: "",
    },
    app,
    slots,
  };
  controllerRef = controller;

  renderAll(controller);
  wireAppLifecycleHandlers(controller);

  try {
    await app.connect();
    applyHostContext(app.getHostContext());
    if (!controller.hasHostToolEvent && controller.state.dashboard === null) {
      await callRefreshDashboard(controller, false);
    }
  } catch (error: unknown) {
    dispatch(controller, {
      type: "operation_failed",
      message: `Failed to connect to host: ${formatErrorMessage(error)}`,
    });
  }
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  void bootstrapUi();
}
