import { spawn, type ChildProcess } from "node:child_process";
import {
  DEFAULT_GCLOUD_TIMEOUT_MS,
  DEFAULT_OAUTH_TIMEOUT_MS,
  MAX_PROFILES,
  MAX_PROJECTS,
  ValidationError,
  assertValidChromeProfileDirectory,
  assertValidGcloudProfileName,
  assertValidGcpProjectId,
  type AuthStatus,
  type GcloudProfile,
} from "./types.ts";

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const SIGKILL_GRACE_MS = 2_000;
const MAX_AUTH_ACCOUNTS = 1_024;
const MAX_RAW_PROJECT_ENTRIES = 8_192;
const MAX_ACCOUNT_LENGTH = 320;
const MAX_ERROR_DETAIL_CHARS = 512;
const SYSTEM_PROJECT_PREFIX = "sys-";
const WINDOWS_BATCH_FILE_PATTERN = /\.(?:cmd|bat)$/i;
const CMD_METACHAR_PATTERN = /[&|<>^%!\r\n]/;

export interface CommandRunOptions {
  readonly timeoutMs: number;
  readonly env?: NodeJS.ProcessEnv;
}

export interface CommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options: CommandRunOptions,
) => Promise<CommandResult>;

export interface GcloudAuthAccount {
  readonly account: string;
  readonly isActive: boolean;
}

export interface GcloudProject {
  readonly projectId: string;
  readonly name: string;
  readonly isSystemProject: boolean;
}

export interface ProfileAuthEvaluationInput {
  readonly account: string | null;
  readonly credentialedAccounts: ReadonlySet<string>;
  readonly accessTokenValid: boolean | null;
  readonly adcValid: boolean;
  readonly requireAdc: boolean;
  readonly lastAdcAccount: string | null;
}

export interface GcloudClientOptions {
  readonly gcloudBinary?: string;
  readonly runner?: CommandRunner;
  readonly commandTimeoutMs?: number;
  readonly oauthTimeoutMs?: number;
}

export interface GcloudOAuthOptions {
  readonly account: string | null;
  readonly updateAdc: boolean;
  readonly force: boolean;
  readonly chromeBinaryPath: string;
  readonly chromeProfileDirectory: string;
  readonly chromeUserDataDir: string | null;
  readonly chromeOpenerPath: string;
  readonly nodeBinaryPath?: string;
}

export interface GcloudOAuthLoginResult {
  readonly adcUpdated: boolean;
}

interface BoundedBufferState {
  readonly chunks: Buffer[];
  totalBytes: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertPositiveFiniteMs(value: unknown, fieldName: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new ValidationError(`${fieldName} must be a positive finite number`);
  }
  return value;
}

function assertValidPathString(value: unknown, fieldName: string): string {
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

function assertValidBrowserPath(value: unknown, fieldName: string): string {
  const validPath = assertValidPathString(value, fieldName);
  if (
    validPath.includes('"') ||
    validPath.includes("\n") ||
    validPath.includes("\r")
  ) {
    throw new ValidationError(
      `${fieldName} must not contain quotes or newline characters`,
    );
  }
  return validPath;
}

function assertValidGcloudAccount(value: unknown): string {
  if (typeof value !== "string") {
    throw new ValidationError("gcloud account must be a string");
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

function parseJsonArray(rawJson: unknown, context: string): unknown[] {
  if (typeof rawJson !== "string") {
    throw new ValidationError(`${context} must be a string`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ValidationError(`Invalid JSON in ${context}: ${reason}`);
  }
  if (!Array.isArray(parsed)) {
    throw new ValidationError(`${context} JSON root must be an array`);
  }
  return parsed;
}

function extractOptionalTrimmedString(
  section: unknown,
  key: string,
): string | null {
  if (!isPlainRecord(section)) {
    return null;
  }
  const value = section[key];
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new ValidationError(`property ${key} must be a string or null`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseSingleGcloudProfile(item: unknown): GcloudProfile {
  if (!isPlainRecord(item)) {
    throw new ValidationError("gcloud configuration entry must be an object");
  }
  const name = assertValidGcloudProfileName(item["name"]);
  const rawActive = item["is_active"];
  if (rawActive !== undefined && typeof rawActive !== "boolean") {
    throw new ValidationError("gcloud configuration is_active must be boolean");
  }

  const properties = item["properties"];
  if (
    properties !== undefined &&
    properties !== null &&
    !isPlainRecord(properties)
  ) {
    throw new ValidationError("gcloud configuration properties must be object");
  }
  const core = isPlainRecord(properties) ? properties["core"] : undefined;
  const compute = isPlainRecord(properties) ? properties["compute"] : undefined;

  return {
    name,
    isActive: rawActive === true,
    account: extractOptionalTrimmedString(core, "account"),
    project: extractOptionalTrimmedString(core, "project"),
    region: extractOptionalTrimmedString(compute, "region"),
    zone: extractOptionalTrimmedString(compute, "zone"),
  };
}

function compareProfiles(a: GcloudProfile, b: GcloudProfile): number {
  if (a.isActive !== b.isActive) {
    return a.isActive ? -1 : 1;
  }
  if (a.name < b.name) {
    return -1;
  }
  if (a.name > b.name) {
    return 1;
  }
  return 0;
}

export function parseGcloudConfigurationsJson(rawJson: string): GcloudProfile[] {
  const entries = parseJsonArray(rawJson, "gcloud configurations");
  if (entries.length > MAX_PROFILES) {
    throw new ValidationError(
      `gcloud configurations exceed maximum of ${MAX_PROFILES} profiles`,
    );
  }
  return entries.map(parseSingleGcloudProfile).sort(compareProfiles);
}

function parseSingleAuthAccount(item: unknown): GcloudAuthAccount {
  if (!isPlainRecord(item)) {
    throw new ValidationError("gcloud auth entry must be an object");
  }
  const rawAccount = item["account"];
  if (typeof rawAccount !== "string") {
    throw new ValidationError("gcloud auth entry account must be a string");
  }
  const trimmedAccount = rawAccount.trim();
  if (trimmedAccount.length === 0) {
    throw new ValidationError("gcloud auth entry account must not be empty");
  }
  const rawStatus = item["status"];
  if (
    rawStatus !== undefined &&
    rawStatus !== null &&
    typeof rawStatus !== "string"
  ) {
    throw new ValidationError("gcloud auth entry status must be a string");
  }
  return {
    account: trimmedAccount,
    isActive: rawStatus === "ACTIVE",
  };
}

export function parseGcloudAuthListJson(rawJson: string): GcloudAuthAccount[] {
  const entries = parseJsonArray(rawJson, "gcloud auth list");
  if (entries.length > MAX_AUTH_ACCOUNTS) {
    throw new ValidationError(
      `gcloud auth list exceeds maximum of ${MAX_AUTH_ACCOUNTS} accounts`,
    );
  }
  return entries.map(parseSingleAuthAccount);
}

function parseSingleGcloudProject(item: unknown): GcloudProject | null {
  if (!isPlainRecord(item)) {
    throw new ValidationError("gcloud project entry must be an object");
  }
  const rawLifecycle = item["lifecycleState"];
  if (rawLifecycle !== undefined && rawLifecycle !== null) {
    if (typeof rawLifecycle !== "string") {
      throw new ValidationError("gcloud project lifecycleState must be a string");
    }
    if (rawLifecycle !== "ACTIVE") {
      return null;
    }
  }
  const projectId = assertValidGcpProjectId(item["projectId"]);
  const rawName = item["name"];
  if (rawName !== undefined && rawName !== null && typeof rawName !== "string") {
    throw new ValidationError("gcloud project name must be a string");
  }
  const trimmedName = typeof rawName === "string" ? rawName.trim() : "";
  return {
    projectId,
    name: trimmedName.length > 0 ? trimmedName : projectId,
    isSystemProject: projectId.startsWith(SYSTEM_PROJECT_PREFIX),
  };
}

function compareProjects(a: GcloudProject, b: GcloudProject): number {
  if (a.projectId < b.projectId) {
    return -1;
  }
  if (a.projectId > b.projectId) {
    return 1;
  }
  return 0;
}

export function parseGcloudProjectsJson(rawJson: string): GcloudProject[] {
  const entries = parseJsonArray(rawJson, "gcloud projects");
  const limit = Math.min(entries.length, MAX_RAW_PROJECT_ENTRIES);
  const byId = new Map<string, GcloudProject>();
  for (let i = 0; i < limit; i += 1) {
    const parsed = parseSingleGcloudProject(entries[i]);
    if (parsed !== null && !byId.has(parsed.projectId)) {
      byId.set(parsed.projectId, parsed);
    }
  }
  return Array.from(byId.values()).sort(compareProjects).slice(0, MAX_PROJECTS);
}

function hasAccountCaseInsensitive(
  accounts: ReadonlySet<string>,
  target: string,
): boolean {
  const targetLower = target.toLowerCase();
  if (accounts.has(target) || accounts.has(targetLower)) {
    return true;
  }
  for (const entry of accounts) {
    if (entry.toLowerCase() === targetLower) {
      return true;
    }
  }
  return false;
}

export function evaluateProfileAuthStatus(
  input: ProfileAuthEvaluationInput,
): AuthStatus {
  if (!isPlainRecord(input)) {
    throw new ValidationError("auth evaluation input must be an object");
  }
  if (input.account !== null && typeof input.account !== "string") {
    throw new ValidationError("account must be a string or null");
  }
  if (input.account === null) {
    return { kind: "needs_login", reason: "no_account", account: null };
  }
  if (!hasAccountCaseInsensitive(input.credentialedAccounts, input.account)) {
    return {
      kind: "needs_login",
      reason: "account_not_logged_in",
      account: input.account,
    };
  }
  if (input.accessTokenValid === false) {
    return {
      kind: "needs_login",
      reason: "token_expired",
      account: input.account,
    };
  }
  if (input.requireAdc) {
    const adcAccountMatches =
      input.lastAdcAccount === null ||
      input.lastAdcAccount.toLowerCase() === input.account.toLowerCase();
    if (!input.adcValid || !adcAccountMatches) {
      return {
        kind: "needs_login",
        reason: "adc_missing_or_expired",
        account: input.account,
      };
    }
  }
  if (input.accessTokenValid === null) {
    return {
      kind: "unknown",
      detail: "Access token validity was not verified",
    };
  }
  return {
    kind: "valid",
    account: input.account,
    adcValid: input.adcValid,
  };
}

export function getDefaultGcloudBinary(
  platform: NodeJS.Platform = process.platform,
): string {
  if (
    typeof platform !== "string" ||
    platform.trim().length === 0 ||
    platform.includes("\0")
  ) {
    throw new ValidationError("platform must be a non-empty string");
  }
  return platform === "win32" ? "gcloud.cmd" : "gcloud";
}

export function buildBrowserEnvValue(
  nodeBinaryPath: string,
  chromeOpenerPath: string,
): string {
  const validNode = assertValidBrowserPath(
    nodeBinaryPath,
    "nodeBinaryPath",
  ).replaceAll("\\", "/");
  const validOpener = assertValidBrowserPath(
    chromeOpenerPath,
    "chromeOpenerPath",
  ).replaceAll("\\", "/");
  return `"${validNode}" "${validOpener}" %s`;
}

function appendBoundedChunk(
  state: BoundedBufferState,
  chunk: Buffer | string,
): void {
  const remaining = MAX_OUTPUT_BYTES - state.totalBytes;
  if (remaining <= 0) {
    return;
  }
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
  const slice =
    buffer.length <= remaining ? buffer : buffer.subarray(0, remaining);
  state.chunks.push(slice);
  state.totalBytes += slice.length;
}

function validateRunnerInputs(
  command: string,
  args: readonly string[],
  options: CommandRunOptions,
): number {
  assertValidPathString(command, "command");
  if (!Array.isArray(args)) {
    throw new ValidationError("args must be an array of strings");
  }
  for (const arg of args) {
    if (typeof arg !== "string" || arg.includes("\0")) {
      throw new ValidationError("args entries must be strings without NUL");
    }
  }
  if (!isPlainRecord(options)) {
    throw new ValidationError("options must be an object");
  }
  return assertPositiveFiniteMs(options.timeoutMs, "timeoutMs");
}

function safeKillChild(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    child.kill(signal);
  } catch {
    // Process already exited before signal delivery.
  }
}

function attachTimeoutGuards(
  child: ChildProcess,
  timeoutMs: number,
  onTimeout: () => void,
): () => void {
  let killTimer: NodeJS.Timeout | null = null;
  const timeoutTimer = setTimeout(() => {
    onTimeout();
    safeKillChild(child, "SIGTERM");
    killTimer = setTimeout(() => {
      safeKillChild(child, "SIGKILL");
    }, SIGKILL_GRACE_MS);
    killTimer.unref();
  }, timeoutMs);

  return () => {
    clearTimeout(timeoutTimer);
    if (killTimer !== null) {
      clearTimeout(killTimer);
      killTimer = null;
    }
  };
}

function assertNoCmdMetacharacters(value: string, fieldName: string): void {
  if (CMD_METACHAR_PATTERN.test(value)) {
    throw new ValidationError(
      `${fieldName} contains disallowed Windows command shell metacharacters`,
    );
  }
}

function resolveSpawnInvocation(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): { readonly executable: string; readonly argv: readonly string[] } {
  if (platform !== "win32" || !WINDOWS_BATCH_FILE_PATTERN.test(command)) {
    return { executable: command, argv: [...args] };
  }
  assertNoCmdMetacharacters(command, "command");
  for (const arg of args) {
    assertNoCmdMetacharacters(arg, "arg");
  }
  const rawComSpec = env["ComSpec"] ?? env["COMSPEC"];
  const comSpec =
    typeof rawComSpec === "string" &&
    rawComSpec.trim().length > 0 &&
    !rawComSpec.includes("\0")
      ? rawComSpec
      : "cmd.exe";
  return { executable: comSpec, argv: ["/d", "/c", command, ...args] };
}

export function createDefaultCommandRunner(): CommandRunner {
  return (command, args, options) => {
    const timeoutMs = validateRunnerInputs(command, args, options);
    const spawnEnv = options.env ?? process.env;
    const invocation = resolveSpawnInvocation(
      command,
      args,
      process.platform,
      spawnEnv,
    );

    return new Promise<CommandResult>((resolve, reject) => {
      const child = spawn(invocation.executable, [...invocation.argv], {
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
        env: spawnEnv,
      });

      const stdoutState: BoundedBufferState = { chunks: [], totalBytes: 0 };
      const stderrState: BoundedBufferState = { chunks: [], totalBytes: 0 };
      let timedOut = false;
      let settled = false;

      const clearTimers = attachTimeoutGuards(child, timeoutMs, () => {
        timedOut = true;
      });

      child.stdout?.on("data", (chunk: Buffer | string) => {
        appendBoundedChunk(stdoutState, chunk);
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        appendBoundedChunk(stderrState, chunk);
      });

      child.on("error", (error: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimers();
        reject(error);
      });

      child.on("close", (exitCode: number | null) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimers();
        resolve({
          stdout: Buffer.concat(stdoutState.chunks).toString("utf8"),
          stderr: Buffer.concat(stderrState.chunks).toString("utf8"),
          exitCode,
          timedOut,
        });
      });
    });
  };
}

function assertCommandSucceeded(result: CommandResult, context: string): void {
  if (result.timedOut) {
    throw new Error(`${context} timed out`);
  }
  if (result.exitCode !== 0) {
    const rawDetail = result.stderr.trim();
    const detail =
      rawDetail.length > MAX_ERROR_DETAIL_CHARS
        ? rawDetail.slice(0, MAX_ERROR_DETAIL_CHARS)
        : rawDetail;
    const suffix = detail.length > 0 ? `: ${detail}` : "";
    throw new Error(
      `${context} failed with exit code ${String(result.exitCode)}${suffix}`,
    );
  }
}

interface ValidatedOAuthConfig {
  readonly account: string | null;
  readonly updateAdc: boolean;
  readonly force: boolean;
  readonly chromeBinaryPath: string;
  readonly chromeProfileDirectory: string;
  readonly chromeUserDataDir: string | null;
  readonly browserEnvValue: string;
}

function validateOAuthOptions(options: GcloudOAuthOptions): ValidatedOAuthConfig {
  if (!isPlainRecord(options)) {
    throw new ValidationError("OAuth options must be an object");
  }
  if (typeof options.updateAdc !== "boolean") {
    throw new ValidationError("updateAdc must be a boolean");
  }
  if (typeof options.force !== "boolean") {
    throw new ValidationError("force must be a boolean");
  }

  const chromeBinaryPath = assertValidPathString(
    options.chromeBinaryPath,
    "chromeBinaryPath",
  );
  const chromeProfileDirectory = assertValidChromeProfileDirectory(
    options.chromeProfileDirectory,
  );
  const chromeUserDataDir =
    options.chromeUserDataDir === null
      ? null
      : assertValidPathString(options.chromeUserDataDir, "chromeUserDataDir");
  const nodeBinaryPath =
    options.nodeBinaryPath === undefined
      ? process.execPath
      : options.nodeBinaryPath;
  const browserEnvValue = buildBrowserEnvValue(
    nodeBinaryPath,
    options.chromeOpenerPath,
  );
  const account =
    options.account === null ? null : assertValidGcloudAccount(options.account);

  return {
    account,
    updateAdc: options.updateAdc,
    force: options.force,
    chromeBinaryPath,
    chromeProfileDirectory,
    chromeUserDataDir,
    browserEnvValue,
  };
}

export class GcloudClient {
  private readonly gcloudBinary: string;
  private readonly runner: CommandRunner;
  private readonly commandTimeoutMs: number;
  private readonly oauthTimeoutMs: number;

  constructor(options: GcloudClientOptions = {}) {
    if (
      typeof options !== "object" ||
      options === null ||
      Array.isArray(options)
    ) {
      throw new ValidationError("GcloudClient options must be an object");
    }
    this.gcloudBinary =
      options.gcloudBinary === undefined
        ? getDefaultGcloudBinary()
        : assertValidPathString(options.gcloudBinary, "gcloudBinary");
    if (options.runner !== undefined && typeof options.runner !== "function") {
      throw new ValidationError("runner must be a function");
    }
    this.runner = options.runner ?? createDefaultCommandRunner();
    this.commandTimeoutMs =
      options.commandTimeoutMs === undefined
        ? DEFAULT_GCLOUD_TIMEOUT_MS
        : assertPositiveFiniteMs(options.commandTimeoutMs, "commandTimeoutMs");
    this.oauthTimeoutMs =
      options.oauthTimeoutMs === undefined
        ? DEFAULT_OAUTH_TIMEOUT_MS
        : assertPositiveFiniteMs(options.oauthTimeoutMs, "oauthTimeoutMs");
  }

  async listProfiles(): Promise<GcloudProfile[]> {
    const result = await this.runner(
      this.gcloudBinary,
      [
        "config",
        "configurations",
        "list",
        "--format=json(name,is_active,properties.core.account,properties.core.project,properties.compute.region,properties.compute.zone)",
      ],
      { timeoutMs: this.commandTimeoutMs },
    );
    assertCommandSucceeded(result, "gcloud config configurations list");
    return parseGcloudConfigurationsJson(result.stdout);
  }

  async listAuthAccounts(): Promise<GcloudAuthAccount[]> {
    const result = await this.runner(
      this.gcloudBinary,
      ["auth", "list", "--format=json"],
      { timeoutMs: this.commandTimeoutMs },
    );
    assertCommandSucceeded(result, "gcloud auth list");
    return parseGcloudAuthListJson(result.stdout);
  }

  async activateProfile(profileName: string): Promise<void> {
    const validName = assertValidGcloudProfileName(profileName);
    const result = await this.runner(
      this.gcloudBinary,
      ["config", "configurations", "activate", validName],
      { timeoutMs: this.commandTimeoutMs },
    );
    assertCommandSucceeded(
      result,
      `gcloud config configurations activate ${validName}`,
    );
  }

  async listProjects(account?: string | null): Promise<GcloudProject[]> {
    const args: string[] = [
      "projects",
      "list",
      "--format=json(projectId,name,lifecycleState)",
    ];
    if (account !== undefined && account !== null) {
      if (typeof account !== "string") {
        throw new ValidationError("gcloud account must be a string");
      }
      if (account.length > 0) {
        args.push(`--account=${assertValidGcloudAccount(account)}`);
      }
    }
    const result = await this.runner(this.gcloudBinary, args, {
      timeoutMs: this.commandTimeoutMs,
    });
    assertCommandSucceeded(result, "gcloud projects list");
    return parseGcloudProjectsJson(result.stdout);
  }

  async setProject(projectId: string): Promise<void> {
    const validProjectId = assertValidGcpProjectId(projectId);
    const result = await this.runner(
      this.gcloudBinary,
      ["config", "set", "project", validProjectId],
      { timeoutMs: this.commandTimeoutMs },
    );
    assertCommandSucceeded(result, `gcloud config set project ${validProjectId}`);
  }

  async checkAccessTokenValid(account: string): Promise<boolean> {
    const validAccount = assertValidGcloudAccount(account);
    const result = await this.runner(
      this.gcloudBinary,
      ["auth", "print-access-token", `--account=${validAccount}`],
      { timeoutMs: this.commandTimeoutMs },
    );
    return (
      !result.timedOut &&
      result.exitCode === 0 &&
      result.stdout.trim().length > 0
    );
  }

  async checkAdcValid(): Promise<boolean> {
    const result = await this.runner(
      this.gcloudBinary,
      ["auth", "application-default", "print-access-token"],
      { timeoutMs: this.commandTimeoutMs },
    );
    return (
      !result.timedOut &&
      result.exitCode === 0 &&
      result.stdout.trim().length > 0
    );
  }

  async runOAuthLogin(
    options: GcloudOAuthOptions,
  ): Promise<GcloudOAuthLoginResult> {
    const validated = validateOAuthOptions(options);
    const args: string[] = ["auth", "login"];
    if (validated.account !== null) {
      args.push(validated.account);
    }
    if (validated.updateAdc) {
      args.push("--update-adc");
    }
    if (validated.force) {
      args.push("--force");
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      BROWSER: validated.browserEnvValue,
      GCLOUD_CHROME_BINARY: validated.chromeBinaryPath,
      GCLOUD_CHROME_PROFILE_DIR: validated.chromeProfileDirectory,
    };
    if (validated.chromeUserDataDir !== null) {
      env["GCLOUD_CHROME_USER_DATA_DIR"] = validated.chromeUserDataDir;
    } else {
      delete env["GCLOUD_CHROME_USER_DATA_DIR"];
    }

    const result = await this.runner(this.gcloudBinary, args, {
      timeoutMs: this.oauthTimeoutMs,
      env,
    });
    assertCommandSucceeded(result, "gcloud auth login");
    return { adcUpdated: validated.updateAdc };
  }
}
