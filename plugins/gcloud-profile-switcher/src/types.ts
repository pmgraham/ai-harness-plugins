export const PLUGIN_CONFIG_VERSION = 1 as const;
export const DEFAULT_GCLOUD_TIMEOUT_MS = 15_000;
export const DEFAULT_OAUTH_TIMEOUT_MS = 180_000;
export const MAX_PROFILES = 256;
export const MAX_PROJECTS = 512;

const MAX_GCLOUD_PROFILE_NAME_LENGTH = 63;
const MIN_GCP_PROJECT_ID_LENGTH = 2;
const MAX_GCP_PROJECT_ID_LENGTH = 63;
const MAX_CHROME_PROFILE_DIR_LENGTH = 128;
const GCLOUD_PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const GCP_PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9.:-]{0,61}[a-z0-9]$/;
const CHROME_PROFILE_DIR_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 .@_-]{0,127}$/;
const CLOUD_CONSOLE_BASE_URL = "https://console.cloud.google.com/";

export interface GcloudProfile {
  readonly name: string;
  readonly isActive: boolean;
  readonly account: string | null;
  readonly project: string | null;
  readonly region: string | null;
  readonly zone: string | null;
}

export interface GcpProject {
  readonly projectId: string;
  readonly name: string;
  readonly isSystemProject: boolean;
  readonly configName: string | null;
}

export interface ChromeProfile {
  readonly directory: string;
  readonly displayName: string;
  readonly email: string | null;
  readonly gaiaName: string | null;
  readonly hostedDomain: string | null;
  readonly existsOnDisk: boolean;
}

export type ChromeResolution =
  | { readonly kind: "override"; readonly profile: ChromeProfile }
  | { readonly kind: "email_match"; readonly profile: ChromeProfile }
  | { readonly kind: "name_match"; readonly profile: ChromeProfile }
  | {
      readonly kind: "will_create";
      readonly directory: string;
      readonly displayName: string;
    };

export type AuthStatus =
  | {
      readonly kind: "valid";
      readonly account: string;
      readonly adcValid: boolean;
    }
  | {
      readonly kind: "needs_login";
      readonly reason:
        | "no_account"
        | "account_not_logged_in"
        | "token_expired"
        | "adc_missing_or_expired";
      readonly account: string | null;
    }
  | { readonly kind: "unknown"; readonly detail: string };

export interface ManagedProfileView {
  readonly gcloud: GcloudProfile;
  readonly chromeResolution: ChromeResolution;
  readonly authStatus: AuthStatus;
  readonly mappedChromeDirectory: string | null;
}

export interface ChromeDiscoveryStatus {
  readonly readable: boolean;
  readonly userDataDir: string;
  readonly localStatePath: string;
  readonly reason: string | null;
}

export interface PluginConfig {
  readonly version: typeof PLUGIN_CONFIG_VERSION;
  readonly profileMappings: Readonly<Record<string, string>>;
  readonly openConsoleOnSwitch: boolean;
  readonly updateAdcOnAuth: boolean;
  readonly lastAdcAccount: string | null;
  readonly chromeBinaryPath: string | null;
  readonly chromeUserDataDir: string | null;
}

export interface MutablePluginConfig {
  version: typeof PLUGIN_CONFIG_VERSION;
  profileMappings: Record<string, string>;
  openConsoleOnSwitch: boolean;
  updateAdcOnAuth: boolean;
  lastAdcAccount: string | null;
  chromeBinaryPath: string | null;
  chromeUserDataDir: string | null;
}

export interface PluginSettingsPatch {
  readonly openConsoleOnSwitch?: boolean;
  readonly updateAdcOnAuth?: boolean;
  readonly lastAdcAccount?: string | null;
  readonly chromeBinaryPath?: string | null;
  readonly chromeUserDataDir?: string | null;
}

export type OAuthOutcome =
  | { readonly status: "skipped_valid" }
  | { readonly status: "authenticated"; readonly adcUpdated: boolean }
  | { readonly status: "failed"; readonly error: string };

export interface ActivationResult {
  readonly profileName: string;
  readonly activated: boolean;
  readonly chromeProfileDirectory: string;
  readonly chromeCreated: boolean;
  readonly chromeLaunched: boolean;
  readonly oauthOutcome: OAuthOutcome;
  readonly openedUrl: string | null;
}

export interface DashboardState {
  readonly profiles: readonly ManagedProfileView[];
  readonly chromeProfiles: readonly ChromeProfile[];
  readonly chromeDiscovery: ChromeDiscoveryStatus;
  readonly config: PluginConfig;
  readonly activeProfileName: string | null;
  readonly warnings: readonly string[];
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export function createDefaultConfig(): MutablePluginConfig {
  return {
    version: PLUGIN_CONFIG_VERSION,
    profileMappings: {},
    openConsoleOnSwitch: true,
    updateAdcOnAuth: true,
    lastAdcAccount: null,
    chromeBinaryPath: null,
    chromeUserDataDir: null,
  };
}

export function assertValidGcloudProfileName(value: unknown): string {
  if (typeof value !== "string") {
    throw new ValidationError("gcloud profile name must be a string");
  }
  if (value.length === 0 || value.length > MAX_GCLOUD_PROFILE_NAME_LENGTH) {
    throw new ValidationError(
      `gcloud profile name length must be between 1 and ${MAX_GCLOUD_PROFILE_NAME_LENGTH}`,
    );
  }
  if (!GCLOUD_PROFILE_NAME_PATTERN.test(value)) {
    throw new ValidationError(
      `Invalid gcloud profile name: ${JSON.stringify(value)}`,
    );
  }
  return value;
}

export function assertValidGcpProjectId(value: unknown): string {
  if (typeof value !== "string") {
    throw new ValidationError("GCP project ID must be a string");
  }
  if (
    value.length < MIN_GCP_PROJECT_ID_LENGTH ||
    value.length > MAX_GCP_PROJECT_ID_LENGTH
  ) {
    throw new ValidationError(
      `GCP project ID length must be between ${MIN_GCP_PROJECT_ID_LENGTH} and ${MAX_GCP_PROJECT_ID_LENGTH}`,
    );
  }
  if (value.includes("..")) {
    throw new ValidationError(
      "GCP project ID must not contain path traversal segments",
    );
  }
  if (!GCP_PROJECT_ID_PATTERN.test(value)) {
    throw new ValidationError(`Invalid GCP project ID: ${JSON.stringify(value)}`);
  }
  return value;
}

export function assertValidChromeProfileDirectory(value: unknown): string {
  if (typeof value !== "string") {
    throw new ValidationError("Chrome profile directory must be a string");
  }
  if (value.length === 0 || value.length > MAX_CHROME_PROFILE_DIR_LENGTH) {
    throw new ValidationError(
      `Chrome profile directory length must be between 1 and ${MAX_CHROME_PROFILE_DIR_LENGTH}`,
    );
  }
  if (value.trim() !== value) {
    throw new ValidationError(
      "Chrome profile directory must not have leading or trailing whitespace",
    );
  }
  if (value.includes("..")) {
    throw new ValidationError(
      "Chrome profile directory must not contain path traversal segments",
    );
  }
  if (!CHROME_PROFILE_DIR_PATTERN.test(value)) {
    throw new ValidationError(
      `Invalid Chrome profile directory: ${JSON.stringify(value)}`,
    );
  }
  return value;
}

export function synthesizeChromeDirectoryName(gcloudProfileName: string): string {
  const validName = assertValidGcloudProfileName(gcloudProfileName);
  return assertValidChromeProfileDirectory(`gcloud-${validName}`);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseOptionalBoolean(
  value: unknown,
  fieldName: string,
  defaultValue: boolean,
): boolean {
  if (value === undefined) {
    return defaultValue;
  }
  if (typeof value !== "boolean") {
    throw new ValidationError(`${fieldName} must be a boolean`);
  }
  return value;
}

function parseOptionalNullableString(
  value: unknown,
  fieldName: string,
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new ValidationError(`${fieldName} must be a string or null`);
  }
  if (value.includes("\0")) {
    throw new ValidationError(`${fieldName} must not contain NUL bytes`);
  }
  return value;
}

function parseProfileMappings(rawMappings: unknown): Record<string, string> {
  if (!isPlainRecord(rawMappings)) {
    throw new ValidationError("profileMappings must be a plain object");
  }
  const entries = Object.entries(rawMappings);
  if (entries.length > MAX_PROFILES) {
    throw new ValidationError(
      `profileMappings exceeds maximum of ${MAX_PROFILES} entries`,
    );
  }

  const mappings: Record<string, string> = {};
  for (const [profileName, chromeDir] of entries) {
    const validProfile = assertValidGcloudProfileName(profileName);
    const validDir = assertValidChromeProfileDirectory(chromeDir);
    mappings[validProfile] = validDir;
  }
  return mappings;
}

export function parsePluginConfig(raw: unknown): PluginConfig {
  if (!isPlainRecord(raw)) {
    throw new ValidationError("Plugin config must be a JSON object");
  }
  if (raw["version"] !== PLUGIN_CONFIG_VERSION) {
    throw new ValidationError(
      `Unsupported plugin config version: ${String(raw["version"])}`,
    );
  }

  const defaults = createDefaultConfig();
  const profileMappings = parseProfileMappings(raw["profileMappings"]);
  const openConsoleOnSwitch = parseOptionalBoolean(
    raw["openConsoleOnSwitch"],
    "openConsoleOnSwitch",
    defaults.openConsoleOnSwitch,
  );
  const updateAdcOnAuth = parseOptionalBoolean(
    raw["updateAdcOnAuth"],
    "updateAdcOnAuth",
    defaults.updateAdcOnAuth,
  );
  const lastAdcAccount = parseOptionalNullableString(
    raw["lastAdcAccount"],
    "lastAdcAccount",
  );
  const chromeBinaryPath = parseOptionalNullableString(
    raw["chromeBinaryPath"],
    "chromeBinaryPath",
  );
  const chromeUserDataDir = parseOptionalNullableString(
    raw["chromeUserDataDir"],
    "chromeUserDataDir",
  );

  return {
    version: PLUGIN_CONFIG_VERSION,
    profileMappings,
    openConsoleOnSwitch,
    updateAdcOnAuth,
    lastAdcAccount,
    chromeBinaryPath,
    chromeUserDataDir,
  };
}

export function buildCloudConsoleUrl(
  project: string | null,
  account: string | null,
): string {
  if (project !== null && typeof project !== "string") {
    throw new ValidationError("project must be a string or null");
  }
  if (account !== null && typeof account !== "string") {
    throw new ValidationError("account must be a string or null");
  }

  const url = new URL(CLOUD_CONSOLE_BASE_URL);
  const trimmedProject = project === null ? "" : project.trim();
  const trimmedAccount = account === null ? "" : account.trim();

  if (trimmedProject.length > 0) {
    url.searchParams.set("project", trimmedProject);
  }
  if (trimmedAccount.length > 0) {
    url.searchParams.set("authuser", trimmedAccount);
  }
  return url.toString();
}
