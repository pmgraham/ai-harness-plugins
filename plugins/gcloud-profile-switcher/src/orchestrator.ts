import {
  buildChromeProfileIndex,
  discoverChromeProfiles,
  launchChromeProfile,
  resolveChromeBinary,
  resolveChromeProfileForGcloud,
  type ChromeDiscoveryResult,
  type DiscoverChromeProfilesOptions,
  type LaunchChromeProfileOptions,
  type LaunchChromeProfileResult,
} from "./chrome-profiles.ts";
import type { ConfigStore } from "./config-store.ts";
import {
  evaluateProfileAuthStatus,
  type GcloudAuthAccount,
  type GcloudOAuthLoginResult,
  type GcloudOAuthOptions,
  type GcloudProject,
} from "./gcloud-profiles.ts";
import {
  MAX_PROFILES,
  MAX_PROJECTS,
  ValidationError,
  assertValidChromeProfileDirectory,
  assertValidGcloudProfileName,
  assertValidGcpProjectId,
  buildCloudConsoleUrl,
  type ActivationResult,
  type ChromeDiscoveryStatus,
  type ChromeResolution,
  type DashboardState,
  type GcloudProfile,
  type GcpProject,
  type ManagedProfileView,
  type OAuthOutcome,
  type PluginConfig,
  type PluginSettingsPatch,
} from "./types.ts";

const MAX_CONCURRENT_TOKEN_CHECKS = 4;
const MAX_SETTINGS_PATCH_KEYS = 32;
const MAX_ACCOUNT_LENGTH = 320;
const SYSTEM_PROJECT_PREFIX = "sys-";
const FALLBACK_DISCOVERY_WARNING =
  "Chrome profile discovery failed; profile list may be incomplete.";
const PERMISSION_REASON_PATTERN = /\b(?:EPERM|EACCES)\b/i;
const ENOENT_REASON_PATTERN = /\bENOENT\b/i;

export type ConfigStorePort = Pick<
  ConfigStore,
  "load" | "setProfileMapping" | "updateSettings"
>;

export interface GcloudClientPort {
  listProfiles(): Promise<GcloudProfile[]>;
  listAuthAccounts(): Promise<GcloudAuthAccount[]>;
  activateProfile(profileName: string): Promise<void>;
  listProjects?(account?: string | null): Promise<GcloudProject[]>;
  setProject?(projectId: string): Promise<void>;
  checkAccessTokenValid(account: string): Promise<boolean>;
  checkAdcValid(): Promise<boolean>;
  runOAuthLogin(options: GcloudOAuthOptions): Promise<GcloudOAuthLoginResult>;
}

export type DiscoverChromeFn = (
  options?: DiscoverChromeProfilesOptions,
) => Promise<ChromeDiscoveryResult>;

export type ResolveChromeBinaryFn = (
  configuredPath?: string | null,
) => string;

export type LaunchChromeFn = (
  options: LaunchChromeProfileOptions,
) => Promise<LaunchChromeProfileResult>;

export interface OrchestratorDependencies {
  readonly configStore: ConfigStorePort;
  readonly gcloudClient: GcloudClientPort;
  readonly discoverChrome?: DiscoverChromeFn;
  readonly resolveChromeBinaryFn?: ResolveChromeBinaryFn;
  readonly launchChrome?: LaunchChromeFn;
  readonly chromeOpenerPath: string;
  readonly nodeBinaryPath?: string;
}

export interface GetDashboardStateOptions {
  readonly verifyTokens?: boolean;
}

export interface ActivateProfileRequest {
  readonly profileName: string;
  readonly projectId?: string | null;
  readonly chromeProfileDirectory?: string | null;
  readonly openConsole?: boolean;
  readonly launchChrome?: boolean;
  readonly forceOAuth?: boolean;
  readonly updateAdc?: boolean;
}

export interface ActivateProfileResponse {
  readonly result: ActivationResult;
  readonly dashboard: DashboardState;
}

export interface ListProjectsRequest {
  readonly account?: string | null;
  readonly profileName?: string | null;
  readonly includeSystemProjects?: boolean;
}

export interface ListProjectsResult {
  readonly projects: GcpProject[];
  readonly warning: string | null;
}

interface ValidatedActivateRequest {
  readonly profileName: string;
  readonly projectId: string | null;
  readonly chromeProfileDirectory: string | null;
  readonly openConsole: boolean | undefined;
  readonly launchChrome: boolean;
  readonly forceOAuth: boolean;
  readonly updateAdc: boolean | undefined;
}

interface ValidatedListProjectsRequest {
  readonly account: string | null;
  readonly accountSpecified: boolean;
  readonly profileName: string | null;
  readonly includeSystemProjects: boolean;
}

interface ResolvedActivationTarget {
  readonly targetProfile: GcloudProfile;
  readonly effectiveProjectId: string | null;
  readonly needsSetProject: boolean;
}

interface OAuthActivationParams {
  readonly targetProfile: GcloudProfile;
  readonly config: PluginConfig;
  readonly chromeProfileDirectory: string;
  readonly forceOAuth: boolean;
  readonly updateAdc: boolean;
  readonly shouldLaunchChrome: boolean;
  readonly consoleUrl: string | null;
}

interface ResolvedChromeTarget {
  readonly directory: string;
  readonly created: boolean;
}

interface ValidatedDependencies {
  readonly configStore: ConfigStorePort;
  readonly gcloudClient: GcloudClientPort;
  readonly discoverChrome: DiscoverChromeFn;
  readonly resolveChromeBinaryFn: ResolveChromeBinaryFn;
  readonly launchChrome: LaunchChromeFn;
  readonly chromeOpenerPath: string;
  readonly nodeBinaryPath: string | undefined;
}

interface ActivationOutcomeState {
  readonly chromeLaunched: boolean;
  readonly oauthOutcome: OAuthOutcome;
  readonly openedUrl: string | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertNonEmptyPath(value: unknown, fieldName: string): string {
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

function assertOptionalBoolean(
  value: unknown,
  fieldName: string,
): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new ValidationError(`${fieldName} must be a boolean`);
  }
  return value;
}

function assertObjectWithMethods(
  value: unknown,
  owner: string,
  methods: readonly string[],
): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError(`${owner} must be an object`);
  }
  const record = value as Record<string, unknown>;
  for (const method of methods) {
    if (typeof record[method] !== "function") {
      throw new ValidationError(`${owner}.${method} must be a function`);
    }
  }
}

function assertOptionalFunction<T>(
  value: T | undefined,
  fallback: T,
  fieldName: string,
): T {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "function") {
    throw new ValidationError(`${fieldName} must be a function`);
  }
  return value;
}

function validateDependencies(
  deps: OrchestratorDependencies,
): ValidatedDependencies {
  if (!isPlainRecord(deps)) {
    throw new ValidationError("Orchestrator dependencies must be an object");
  }
  assertObjectWithMethods(deps.configStore, "configStore", [
    "load",
    "setProfileMapping",
    "updateSettings",
  ]);
  assertObjectWithMethods(deps.gcloudClient, "gcloudClient", [
    "listProfiles",
    "listAuthAccounts",
    "activateProfile",
    "checkAccessTokenValid",
    "checkAdcValid",
    "runOAuthLogin",
  ]);
  if (
    deps.gcloudClient.listProjects !== undefined &&
    typeof deps.gcloudClient.listProjects !== "function"
  ) {
    throw new ValidationError("gcloudClient.listProjects must be a function");
  }
  if (
    deps.gcloudClient.setProject !== undefined &&
    typeof deps.gcloudClient.setProject !== "function"
  ) {
    throw new ValidationError("gcloudClient.setProject must be a function");
  }

  const chromeOpenerPath = assertNonEmptyPath(
    deps.chromeOpenerPath,
    "chromeOpenerPath",
  );
  const nodeBinaryPath =
    deps.nodeBinaryPath === undefined
      ? undefined
      : assertNonEmptyPath(deps.nodeBinaryPath, "nodeBinaryPath");

  return {
    configStore: deps.configStore,
    gcloudClient: deps.gcloudClient,
    discoverChrome: assertOptionalFunction(
      deps.discoverChrome,
      discoverChromeProfiles,
      "discoverChrome",
    ),
    resolveChromeBinaryFn: assertOptionalFunction(
      deps.resolveChromeBinaryFn,
      resolveChromeBinary,
      "resolveChromeBinaryFn",
    ),
    launchChrome: assertOptionalFunction(
      deps.launchChrome,
      launchChromeProfile,
      "launchChrome",
    ),
    chromeOpenerPath,
    nodeBinaryPath,
  };
}

function validateDashboardOptions(
  options: GetDashboardStateOptions | undefined,
): boolean {
  if (options === undefined) {
    return false;
  }
  if (!isPlainRecord(options)) {
    throw new ValidationError("getDashboardState options must be an object");
  }
  return assertOptionalBoolean(options.verifyTokens, "verifyTokens") ?? false;
}

function assertValidOptionalAccount(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new ValidationError("account must be a string or null");
  }
  if (value.length === 0 || value.length > MAX_ACCOUNT_LENGTH) {
    throw new ValidationError(
      `gcloud account length must be between 1 and ${MAX_ACCOUNT_LENGTH}`,
    );
  }
  if (value.startsWith("-")) {
    throw new ValidationError("gcloud account must not start with '-'");
  }
  if (/\s/.test(value) || /[\u0000-\u001F\u007F]/.test(value)) {
    throw new ValidationError(
      "gcloud account must not contain whitespace or control characters",
    );
  }
  return value;
}

function validateListProjectsRequest(
  request: ListProjectsRequest | undefined,
): ValidatedListProjectsRequest {
  if (request === undefined) {
    return {
      account: null,
      accountSpecified: false,
      profileName: null,
      includeSystemProjects: false,
    };
  }
  if (!isPlainRecord(request)) {
    throw new ValidationError("listProjectsForAccount request must be an object");
  }
  const account = assertValidOptionalAccount(request.account);
  const profileName =
    request.profileName === undefined || request.profileName === null
      ? null
      : assertValidGcloudProfileName(request.profileName);
  const includeSystemProjects =
    assertOptionalBoolean(
      request.includeSystemProjects,
      "includeSystemProjects",
    ) ?? false;

  return {
    account,
    accountSpecified: request.account !== undefined,
    profileName,
    includeSystemProjects,
  };
}

function validateActivateRequest(
  request: ActivateProfileRequest,
): ValidatedActivateRequest {
  if (!isPlainRecord(request)) {
    throw new ValidationError("activateProfile request must be an object");
  }
  const profileName = assertValidGcloudProfileName(request.profileName);
  const projectId =
    request.projectId === undefined || request.projectId === null
      ? null
      : assertValidGcpProjectId(request.projectId);
  const chromeProfileDirectory =
    request.chromeProfileDirectory === undefined ||
    request.chromeProfileDirectory === null
      ? null
      : assertValidChromeProfileDirectory(request.chromeProfileDirectory);

  return {
    profileName,
    projectId,
    chromeProfileDirectory,
    openConsole: assertOptionalBoolean(request.openConsole, "openConsole"),
    launchChrome:
      assertOptionalBoolean(request.launchChrome, "launchChrome") ?? true,
    forceOAuth:
      assertOptionalBoolean(request.forceOAuth, "forceOAuth") ?? false,
    updateAdc: assertOptionalBoolean(request.updateAdc, "updateAdc"),
  };
}

// --- Pure Functional Core ---

function getOwnMapping(
  mappings: Readonly<Record<string, string>>,
  profileName: string,
): string | null {
  if (!Object.prototype.hasOwnProperty.call(mappings, profileName)) {
    return null;
  }
  return mappings[profileName] ?? null;
}

function buildCredentialedAccountSet(
  authAccounts: readonly GcloudAuthAccount[],
): Set<string> {
  const credentialed = new Set<string>();
  for (const entry of authAccounts) {
    credentialed.add(entry.account.toLowerCase());
  }
  return credentialed;
}

function selectAccountsToVerify(
  profiles: readonly GcloudProfile[],
  credentialedAccounts: ReadonlySet<string>,
  verifyAll: boolean,
): string[] {
  const accounts: string[] = [];
  const seenLower = new Set<string>();
  const limit = Math.min(profiles.length, MAX_PROFILES);

  for (let i = 0; i < limit; i += 1) {
    const profile = profiles[i];
    if (profile === undefined || (!verifyAll && !profile.isActive)) {
      continue;
    }
    if (profile.account === null) {
      continue;
    }
    const lower = profile.account.toLowerCase();
    if (!credentialedAccounts.has(lower) || seenLower.has(lower)) {
      continue;
    }
    seenLower.add(lower);
    accounts.push(profile.account);
  }
  return accounts;
}

function resolveChromeTarget(
  resolution: ChromeResolution,
): ResolvedChromeTarget {
  if (resolution.kind === "will_create") {
    return { directory: resolution.directory, created: true };
  }
  return {
    directory: resolution.profile.directory,
    created: !resolution.profile.existsOnDisk,
  };
}

function buildPermissionDiscoveryWarning(userDataDir: string): string {
  const dirLabel = userDataDir.trim().length > 0 ? ` (${userDataDir})` : "";
  return (
    `OS permissions blocked Chrome profile auto-discovery${dirLabel}. ` +
    `Launching and creating gcloud Chrome profiles still works. ` +
    `Switch to the dedicated Chrome profile folder in Global Preferences, ` +
    `or set a manual Chrome profile mapping override below.`
  );
}

function buildWarnings(
  status: ChromeDiscoveryStatus,
  configuredUserDataDir: string | null,
): string[] {
  if (status.readable) {
    return [];
  }
  const trimmedReason = status.reason?.trim() ?? "";
  if (PERMISSION_REASON_PATTERN.test(trimmedReason)) {
    return [buildPermissionDiscoveryWarning(status.userDataDir)];
  }
  if (
    configuredUserDataDir !== null &&
    ENOENT_REASON_PATTERN.test(trimmedReason)
  ) {
    return [];
  }
  return [
    trimmedReason.length > 0 ? trimmedReason : FALLBACK_DISCOVERY_WARNING,
  ];
}

function buildManagedProfileViews(
  gcloudProfiles: readonly GcloudProfile[],
  chromeDiscovery: ChromeDiscoveryResult,
  config: PluginConfig,
  credentialedAccounts: ReadonlySet<string>,
  tokenValidityByLower: ReadonlyMap<string, boolean>,
  adcValid: boolean,
): ManagedProfileView[] {
  const chromeIndex = buildChromeProfileIndex(chromeDiscovery.profiles);
  const views: ManagedProfileView[] = [];
  const limit = Math.min(gcloudProfiles.length, MAX_PROFILES);

  for (let i = 0; i < limit; i += 1) {
    const gcloud = gcloudProfiles[i];
    if (gcloud === undefined) {
      continue;
    }
    const mappedChromeDirectory = getOwnMapping(
      config.profileMappings,
      gcloud.name,
    );
    const chromeResolution = resolveChromeProfileForGcloud(
      gcloud,
      chromeIndex,
      mappedChromeDirectory,
    );
    const accountLower = gcloud.account?.toLowerCase() ?? null;
    const accessTokenValid =
      accountLower !== null && tokenValidityByLower.has(accountLower)
        ? (tokenValidityByLower.get(accountLower) ?? null)
        : null;

    const authStatus = evaluateProfileAuthStatus({
      account: gcloud.account,
      credentialedAccounts,
      accessTokenValid,
      adcValid,
      requireAdc: config.updateAdcOnAuth,
      lastAdcAccount: config.lastAdcAccount,
    });

    views.push({
      gcloud,
      chromeResolution,
      authStatus,
      mappedChromeDirectory,
    });
  }
  return views;
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return String(error);
}

function compareGcpProjects(a: GcpProject, b: GcpProject): number {
  if (a.projectId < b.projectId) {
    return -1;
  }
  if (a.projectId > b.projectId) {
    return 1;
  }
  return 0;
}

function profileMatchesProjectScope(
  profile: GcloudProfile,
  accountLower: string | null,
  profileName: string | null,
): boolean {
  if (accountLower !== null) {
    return (
      profile.account !== null && profile.account.toLowerCase() === accountLower
    );
  }
  if (profileName !== null) {
    return profile.name === profileName;
  }
  return true;
}

function buildLocalConfigByProject(
  localProfiles: readonly GcloudProfile[],
  account: string | null,
  profileName: string | null,
): Map<string, string> {
  const configByProject = new Map<string, string>();
  const activeProjectIds = new Set<string>();
  const accountLower = account?.toLowerCase() ?? null;
  const limit = Math.min(localProfiles.length, MAX_PROFILES);

  for (let i = 0; i < limit; i += 1) {
    const profile = localProfiles[i];
    if (
      profile === undefined ||
      profile.project === null ||
      !profileMatchesProjectScope(profile, accountLower, profileName)
    ) {
      continue;
    }
    if (
      !configByProject.has(profile.project) ||
      (profile.isActive && !activeProjectIds.has(profile.project))
    ) {
      configByProject.set(profile.project, profile.name);
      if (profile.isActive) {
        activeProjectIds.add(profile.project);
      }
    }
  }
  return configByProject;
}

function mergeAndFilterProjects(
  liveProjects: readonly GcloudProject[],
  localProfiles: readonly GcloudProfile[],
  account: string | null,
  profileName: string | null,
  includeSystemProjects: boolean,
): GcpProject[] {
  const localConfigByProject = buildLocalConfigByProject(
    localProfiles,
    account,
    profileName,
  );
  const merged = new Map<string, GcpProject>();
  const liveLimit = Math.min(liveProjects.length, MAX_PROJECTS);

  for (let i = 0; i < liveLimit; i += 1) {
    const live = liveProjects[i];
    if (live === undefined || merged.has(live.projectId)) {
      continue;
    }
    const configName = localConfigByProject.get(live.projectId) ?? null;
    const isSystemProject =
      live.isSystemProject || live.projectId.startsWith(SYSTEM_PROJECT_PREFIX);
    if (isSystemProject && !includeSystemProjects && configName === null) {
      continue;
    }
    merged.set(live.projectId, {
      projectId: live.projectId,
      name: live.name,
      isSystemProject,
      configName,
    });
  }

  for (const [projectId, configName] of localConfigByProject) {
    if (merged.has(projectId)) {
      continue;
    }
    merged.set(projectId, {
      projectId,
      name: projectId,
      isSystemProject: projectId.startsWith(SYSTEM_PROJECT_PREFIX),
      configName,
    });
  }

  return Array.from(merged.values())
    .sort(compareGcpProjects)
    .slice(0, MAX_PROJECTS);
}

function findMatchingConfigForProject(
  profiles: readonly GcloudProfile[],
  account: string | null,
  projectId: string,
): GcloudProfile | undefined {
  if (account === null) {
    return undefined;
  }
  const accountLower = account.toLowerCase();
  const limit = Math.min(profiles.length, MAX_PROFILES);

  for (let i = 0; i < limit; i += 1) {
    const candidate = profiles[i];
    if (
      candidate !== undefined &&
      candidate.account !== null &&
      candidate.account.toLowerCase() === accountLower &&
      candidate.project === projectId
    ) {
      return candidate;
    }
  }
  return undefined;
}

function resolveActivationTarget(
  profiles: readonly GcloudProfile[],
  requestedProfile: GcloudProfile,
  requestedProjectId: string | null,
): ResolvedActivationTarget {
  if (requestedProjectId === null) {
    return {
      targetProfile: requestedProfile,
      effectiveProjectId: requestedProfile.project,
      needsSetProject: false,
    };
  }
  if (requestedProfile.project === requestedProjectId) {
    return {
      targetProfile: requestedProfile,
      effectiveProjectId: requestedProjectId,
      needsSetProject: false,
    };
  }
  const matchingConfig = findMatchingConfigForProject(
    profiles,
    requestedProfile.account,
    requestedProjectId,
  );
  if (matchingConfig !== undefined) {
    return {
      targetProfile: matchingConfig,
      effectiveProjectId: matchingConfig.project,
      needsSetProject: false,
    };
  }
  return {
    targetProfile: requestedProfile,
    effectiveProjectId: requestedProjectId,
    needsSetProject: true,
  };
}

// --- Orchestrator (Imperative Shell) ---

export class ProfileSwitcherOrchestrator {
  private readonly configStore: ConfigStorePort;
  private readonly gcloudClient: GcloudClientPort;
  private readonly discoverChrome: DiscoverChromeFn;
  private readonly resolveChromeBinaryFn: ResolveChromeBinaryFn;
  private readonly launchChrome: LaunchChromeFn;
  private readonly chromeOpenerPath: string;
  private readonly nodeBinaryPath: string | undefined;

  constructor(deps: OrchestratorDependencies) {
    const validated = validateDependencies(deps);
    this.configStore = validated.configStore;
    this.gcloudClient = validated.gcloudClient;
    this.discoverChrome = validated.discoverChrome;
    this.resolveChromeBinaryFn = validated.resolveChromeBinaryFn;
    this.launchChrome = validated.launchChrome;
    this.chromeOpenerPath = validated.chromeOpenerPath;
    this.nodeBinaryPath = validated.nodeBinaryPath;
  }

  async getDashboardState(
    options?: GetDashboardStateOptions,
  ): Promise<DashboardState> {
    const verifyTokens = validateDashboardOptions(options);
    const config = await this.configStore.load();
    const [gcloudProfiles, authAccounts, chromeDiscovery] = await Promise.all([
      this.gcloudClient.listProfiles(),
      this.gcloudClient.listAuthAccounts(),
      this.discoverChrome({ userDataDir: config.chromeUserDataDir }),
    ]);

    const credentialedAccounts = buildCredentialedAccountSet(authAccounts);
    const accountsToVerify = selectAccountsToVerify(
      gcloudProfiles,
      credentialedAccounts,
      verifyTokens,
    );

    const [tokenValidityByLower, adcValid] = await Promise.all([
      this.verifyAccountTokens(accountsToVerify),
      gcloudProfiles.length > 0
        ? this.gcloudClient.checkAdcValid()
        : Promise.resolve(false),
    ]);

    const profiles = buildManagedProfileViews(
      gcloudProfiles,
      chromeDiscovery,
      config,
      credentialedAccounts,
      tokenValidityByLower,
      adcValid,
    );
    const activeProfile = gcloudProfiles.find((p) => p.isActive) ?? null;

    return {
      profiles,
      chromeProfiles: chromeDiscovery.profiles,
      chromeDiscovery: chromeDiscovery.status,
      config,
      activeProfileName: activeProfile?.name ?? null,
      warnings: buildWarnings(chromeDiscovery.status, config.chromeUserDataDir),
    };
  }

  async setProfileMapping(
    gcloudProfileName: string,
    chromeProfileDirectory: string | null,
  ): Promise<DashboardState> {
    const validProfile = assertValidGcloudProfileName(gcloudProfileName);
    const validDirectory =
      chromeProfileDirectory === null
        ? null
        : assertValidChromeProfileDirectory(chromeProfileDirectory);

    await this.configStore.setProfileMapping(validProfile, validDirectory);
    return this.getDashboardState();
  }

  async updateSettings(patch: PluginSettingsPatch): Promise<DashboardState> {
    if (!isPlainRecord(patch)) {
      throw new ValidationError("settings patch must be a plain object");
    }
    if (Object.keys(patch).length > MAX_SETTINGS_PATCH_KEYS) {
      throw new ValidationError(
        `settings patch exceeds maximum of ${MAX_SETTINGS_PATCH_KEYS} fields`,
      );
    }
    await this.configStore.updateSettings(patch);
    return this.getDashboardState();
  }

  async listProjectsForAccount(
    request?: ListProjectsRequest,
  ): Promise<ListProjectsResult> {
    const validated = validateListProjectsRequest(request);
    const localProfiles = await this.gcloudClient.listProfiles();
    const shouldQueryLive =
      this.gcloudClient.listProjects !== undefined &&
      (!validated.accountSpecified || validated.account !== null);

    let liveProjects: GcloudProject[] = [];
    let warning: string | null = null;
    if (shouldQueryLive && this.gcloudClient.listProjects !== undefined) {
      try {
        liveProjects = await this.gcloudClient.listProjects(
          validated.accountSpecified ? validated.account : undefined,
        );
      } catch (error: unknown) {
        warning = formatErrorMessage(error);
      }
    }

    const projects = mergeAndFilterProjects(
      liveProjects,
      localProfiles,
      validated.account,
      validated.profileName,
      validated.includeSystemProjects,
    );
    return { projects, warning };
  }

  async activateProfile(
    request: ActivateProfileRequest,
  ): Promise<ActivateProfileResponse> {
    const validated = validateActivateRequest(request);
    const { config, targetProfile, effectiveProjectId, needsSetProject } =
      await this.loadActivationContext(validated);
    if (needsSetProject && this.gcloudClient.setProject === undefined) {
      throw new Error(
        "gcloudClient.setProject is required to switch to an unconfigured project",
      );
    }

    const chromeTarget = await this.resolveTargetChrome(targetProfile, config);
    await this.gcloudClient.activateProfile(targetProfile.name);
    if (
      needsSetProject &&
      effectiveProjectId !== null &&
      this.gcloudClient.setProject !== undefined
    ) {
      await this.gcloudClient.setProject(effectiveProjectId);
    }

    const shouldUpdateAdc = validated.updateAdc ?? config.updateAdcOnAuth;
    const needsOAuth =
      validated.forceOAuth ||
      (await this.profileNeedsOAuth(targetProfile, config, shouldUpdateAdc));
    const shouldOpenConsole =
      validated.openConsole ?? config.openConsoleOnSwitch;
    const consoleUrl = shouldOpenConsole
      ? buildCloudConsoleUrl(effectiveProjectId, targetProfile.account)
      : null;

    const outcomeState = needsOAuth
      ? await this.executeOAuthActivation({
          targetProfile,
          config,
          chromeProfileDirectory: chromeTarget.directory,
          forceOAuth: validated.forceOAuth,
          updateAdc: shouldUpdateAdc,
          shouldLaunchChrome: validated.launchChrome,
          consoleUrl,
        })
      : await this.executeValidCredentialActivation(
          config,
          chromeTarget.directory,
          validated.launchChrome,
          consoleUrl,
        );

    const dashboard = await this.getDashboardState();
    return {
      result: {
        profileName: targetProfile.name,
        activated: true,
        chromeProfileDirectory: chromeTarget.directory,
        chromeCreated: chromeTarget.created,
        chromeLaunched: outcomeState.chromeLaunched,
        oauthOutcome: outcomeState.oauthOutcome,
        openedUrl: outcomeState.openedUrl,
      },
      dashboard,
    };
  }

  private async loadActivationContext(
    validated: ValidatedActivateRequest,
  ): Promise<{
    readonly config: PluginConfig;
    readonly targetProfile: GcloudProfile;
    readonly effectiveProjectId: string | null;
    readonly needsSetProject: boolean;
  }> {
    const [loadedConfig, profiles] = await Promise.all([
      this.configStore.load(),
      this.gcloudClient.listProfiles(),
    ]);
    const requestedProfile = profiles.find(
      (p) => p.name === validated.profileName,
    );
    if (requestedProfile === undefined) {
      throw new ValidationError(
        `Unknown gcloud profile: ${validated.profileName}`,
      );
    }
    const target = resolveActivationTarget(
      profiles,
      requestedProfile,
      validated.projectId,
    );
    const config =
      validated.chromeProfileDirectory !== null
        ? await this.configStore.setProfileMapping(
            target.targetProfile.name,
            validated.chromeProfileDirectory,
          )
        : loadedConfig;
    return { config, ...target };
  }

  private async verifyAccountTokens(
    accounts: readonly string[],
  ): Promise<Map<string, boolean>> {
    const validityByLower = new Map<string, boolean>();
    for (
      let offset = 0;
      offset < accounts.length;
      offset += MAX_CONCURRENT_TOKEN_CHECKS
    ) {
      const batch = accounts.slice(offset, offset + MAX_CONCURRENT_TOKEN_CHECKS);
      const results = await Promise.all(
        batch.map(async (account) => ({
          lower: account.toLowerCase(),
          valid: await this.gcloudClient.checkAccessTokenValid(account),
        })),
      );
      for (const entry of results) {
        validityByLower.set(entry.lower, entry.valid);
      }
    }
    return validityByLower;
  }

  private async resolveTargetChrome(
    targetProfile: GcloudProfile,
    config: PluginConfig,
  ): Promise<ResolvedChromeTarget> {
    const chromeDiscovery = await this.discoverChrome({
      userDataDir: config.chromeUserDataDir,
    });
    const chromeIndex = buildChromeProfileIndex(chromeDiscovery.profiles);
    const mappedDirectory = getOwnMapping(
      config.profileMappings,
      targetProfile.name,
    );
    const resolution = resolveChromeProfileForGcloud(
      targetProfile,
      chromeIndex,
      mappedDirectory,
    );
    return resolveChromeTarget(resolution);
  }

  private async profileNeedsOAuth(
    targetProfile: GcloudProfile,
    config: PluginConfig,
    requireAdc: boolean,
  ): Promise<boolean> {
    if (targetProfile.account === null) {
      return true;
    }
    const authAccounts = await this.gcloudClient.listAuthAccounts();
    const credentialedAccounts = buildCredentialedAccountSet(authAccounts);
    const isCredentialed = credentialedAccounts.has(
      targetProfile.account.toLowerCase(),
    );
    if (!isCredentialed) {
      return true;
    }

    const [accessTokenValid, adcValid] = await Promise.all([
      this.gcloudClient.checkAccessTokenValid(targetProfile.account),
      requireAdc
        ? this.gcloudClient.checkAdcValid()
        : Promise.resolve(false),
    ]);

    const status = evaluateProfileAuthStatus({
      account: targetProfile.account,
      credentialedAccounts,
      accessTokenValid,
      adcValid,
      requireAdc,
      lastAdcAccount: config.lastAdcAccount,
    });
    return status.kind !== "valid";
  }

  private async executeValidCredentialActivation(
    config: PluginConfig,
    chromeProfileDirectory: string,
    shouldLaunchChrome: boolean,
    consoleUrl: string | null,
  ): Promise<ActivationOutcomeState> {
    if (!shouldLaunchChrome) {
      return {
        chromeLaunched: false,
        oauthOutcome: { status: "skipped_valid" },
        openedUrl: null,
      };
    }

    const chromeBinaryPath = this.resolveChromeBinaryFn(config.chromeBinaryPath);
    await this.launchChrome({
      profileDirectory: chromeProfileDirectory,
      url: consoleUrl,
      userDataDir: config.chromeUserDataDir,
      chromeBinaryPath,
    });

    return {
      chromeLaunched: true,
      oauthOutcome: { status: "skipped_valid" },
      openedUrl: consoleUrl,
    };
  }

  private buildOAuthOptions(
    params: OAuthActivationParams,
    chromeBinaryPath: string,
  ): GcloudOAuthOptions {
    return {
      account: params.targetProfile.account,
      updateAdc: params.updateAdc,
      force: params.forceOAuth,
      chromeBinaryPath,
      chromeProfileDirectory: params.chromeProfileDirectory,
      chromeUserDataDir: params.config.chromeUserDataDir,
      chromeOpenerPath: this.chromeOpenerPath,
      ...(this.nodeBinaryPath !== undefined
        ? { nodeBinaryPath: this.nodeBinaryPath }
        : {}),
    };
  }

  private async executeOAuthActivation(
    params: OAuthActivationParams,
  ): Promise<ActivationOutcomeState> {
    const {
      targetProfile,
      config,
      chromeProfileDirectory,
      shouldLaunchChrome,
      consoleUrl,
    } = params;
    const chromeBinaryPath = this.resolveChromeBinaryFn(config.chromeBinaryPath);
    const oauthOptions = this.buildOAuthOptions(params, chromeBinaryPath);

    let loginResult: GcloudOAuthLoginResult;
    try {
      loginResult = await this.gcloudClient.runOAuthLogin(oauthOptions);
    } catch (error: unknown) {
      if (error instanceof ValidationError) {
        throw error;
      }
      return {
        chromeLaunched: false,
        oauthOutcome: { status: "failed", error: formatErrorMessage(error) },
        openedUrl: null,
      };
    }

    if (loginResult.adcUpdated && targetProfile.account !== null) {
      await this.configStore.updateSettings({
        lastAdcAccount: targetProfile.account,
      });
    }

    if (shouldLaunchChrome && consoleUrl !== null) {
      await this.launchChrome({
        profileDirectory: chromeProfileDirectory,
        url: consoleUrl,
        userDataDir: config.chromeUserDataDir,
        chromeBinaryPath,
      });
    }

    return {
      chromeLaunched: true,
      oauthOutcome: {
        status: "authenticated",
        adcUpdated: loginResult.adcUpdated,
      },
      openedUrl: shouldLaunchChrome ? consoleUrl : null,
    };
  }
}
