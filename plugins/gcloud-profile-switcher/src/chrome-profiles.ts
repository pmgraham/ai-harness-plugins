import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import {
  MAX_PROFILES,
  ValidationError,
  assertValidChromeProfileDirectory,
  assertValidGcloudProfileName,
  synthesizeChromeDirectoryName,
  type ChromeDiscoveryStatus,
  type ChromeProfile,
  type ChromeResolution,
  type GcloudProfile,
} from "./types.ts";

const LOCAL_STATE_FILENAME = "Local State";
const MAX_LOCAL_STATE_CHARS = 16 * 1024 * 1024;
const MAX_INFO_CACHE_ENTRIES = 1024;
const MAX_DIR_ENTRIES = 4096;
const DEFAULT_LAUNCH_TIMEOUT_MS = 10_000;
const MAX_LAUNCH_TIMEOUT_MS = 60_000;

const FALLBACK_PROFILE_DIR_PATTERN = /^Profile \d+$/;
const SYNTHESIZED_GCLOUD_DIR_PATTERN = /^gcloud-[a-z0-9][a-z0-9-]{0,62}$/;
const RECOVERABLE_FS_ERROR_CODES = new Set([
  "ENOENT",
  "EACCES",
  "EPERM",
  "ENOTDIR",
  "EISDIR",
]);

export type EnvRecord = Readonly<Record<string, string | undefined>>;
export type ExistsSyncFn = (path: string) => boolean;
export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface ChromeProfileIndex {
  readonly byDirectory: ReadonlyMap<string, ChromeProfile>;
  readonly byDirectoryLower: ReadonlyMap<string, ChromeProfile>;
  readonly byEmailLower: ReadonlyMap<string, ChromeProfile>;
  readonly byNameLower: ReadonlyMap<string, ChromeProfile>;
}

export interface DiscoverChromeProfilesOptions {
  readonly userDataDir?: string | null;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly env?: EnvRecord;
}

export interface ChromeDiscoveryResult {
  readonly profiles: readonly ChromeProfile[];
  readonly status: ChromeDiscoveryStatus;
}

export interface LaunchChromeProfileOptions {
  readonly profileDirectory: string;
  readonly url?: string | null;
  readonly userDataDir?: string | null;
  readonly chromeBinaryPath?: string | null;
  readonly platform?: NodeJS.Platform;
  readonly env?: EnvRecord;
  readonly existsSyncFn?: ExistsSyncFn;
  readonly spawnFn?: SpawnFn;
  readonly timeoutMs?: number;
}

export interface LaunchChromeProfileResult {
  readonly binaryPath: string;
  readonly profileDirectory: string;
  readonly args: readonly string[];
  readonly pid: number | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertPlainObject(value: unknown, fieldName: string): void {
  if (!isPlainRecord(value)) {
    throw new ValidationError(`${fieldName} must be a plain object`);
  }
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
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

function assertValidPlatform(platform: unknown): NodeJS.Platform {
  if (typeof platform !== "string" || platform.trim().length === 0) {
    throw new ValidationError("platform must be a non-empty string");
  }
  return platform as NodeJS.Platform;
}

function assertValidEnv(env: unknown): EnvRecord {
  if (!isPlainRecord(env)) {
    throw new ValidationError("env must be a plain object");
  }
  return env as EnvRecord;
}

function readNonEmptyEnv(env: EnvRecord, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = env[key];
    if (
      typeof value === "string" &&
      value.trim().length > 0 &&
      !value.includes("\0")
    ) {
      return value.trim();
    }
  }
  return null;
}

function readOptionalNonEmptyString(
  record: Record<string, unknown>,
  fieldName: string,
): string | null {
  const value = record[fieldName];
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) {
    return null;
  }
  return trimmed;
}

function compareStrings(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function compareChromeProfiles(a: ChromeProfile, b: ChromeProfile): number {
  if (a.directory === "Default" && b.directory !== "Default") {
    return -1;
  }
  if (b.directory === "Default" && a.directory !== "Default") {
    return 1;
  }
  const byDisplay = compareStrings(
    a.displayName.toLowerCase(),
    b.displayName.toLowerCase(),
  );
  if (byDisplay !== 0) {
    return byDisplay;
  }
  return compareStrings(a.directory, b.directory);
}

function tryValidateProfileDirectory(value: string): string | null {
  try {
    return assertValidChromeProfileDirectory(value);
  } catch (error: unknown) {
    if (error instanceof ValidationError) {
      return null;
    }
    throw error;
  }
}

function isFallbackProfileDirectory(name: string): boolean {
  if (tryValidateProfileDirectory(name) === null) {
    return false;
  }
  return (
    name === "Default" ||
    FALLBACK_PROFILE_DIR_PATTERN.test(name) ||
    SYNTHESIZED_GCLOUD_DIR_PATTERN.test(name)
  );
}

function parseInfoCacheEntry(
  rawDir: string,
  rawMeta: unknown,
  existingDirs?: ReadonlySet<string>,
): ChromeProfile | null {
  const directory = tryValidateProfileDirectory(rawDir);
  if (directory === null || !isPlainRecord(rawMeta)) {
    return null;
  }

  const name = readOptionalNonEmptyString(rawMeta, "name");
  const shortcutName = readOptionalNonEmptyString(rawMeta, "shortcut_name");
  const gaiaName = readOptionalNonEmptyString(rawMeta, "gaia_name");
  const email = readOptionalNonEmptyString(rawMeta, "user_name");
  const hostedDomain = readOptionalNonEmptyString(rawMeta, "hosted_domain");

  return {
    directory,
    displayName: name ?? shortcutName ?? gaiaName ?? directory,
    email,
    gaiaName,
    hostedDomain,
    existsOnDisk: existingDirs ? existingDirs.has(directory) : false,
  };
}

function validateLaunchUrl(rawUrl: unknown): string {
  const url = assertNonEmptyPath(rawUrl, "url").trim();
  if (url.startsWith("-")) {
    throw new ValidationError("Launch URL must not start with '-'");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ValidationError(`Invalid launch URL: ${JSON.stringify(url)}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ValidationError(
      `Unsupported launch URL scheme: ${parsed.protocol}`,
    );
  }
  return url;
}

function formatErrorReason(error: unknown): string {
  if (isErrnoException(error) && typeof error.code === "string") {
    const prefix = `${error.code}:`;
    if (error.message.startsWith(prefix)) {
      return error.message;
    }
    return `${error.code}: ${error.message}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function isRecoverableDiscoveryError(error: unknown): boolean {
  if (error instanceof ValidationError) {
    return true;
  }
  return (
    isErrnoException(error) &&
    typeof error.code === "string" &&
    RECOVERABLE_FS_ERROR_CODES.has(error.code)
  );
}

// --- Pure Functional Core ---

export function getDefaultChromeUserDataDir(
  platform: NodeJS.Platform = process.platform,
  homeDir: string = homedir(),
  env: EnvRecord = process.env,
): string {
  const validPlatform = assertValidPlatform(platform);
  const validHome = assertNonEmptyPath(homeDir, "homeDir");
  const validEnv = assertValidEnv(env);

  if (validPlatform === "darwin") {
    return posix.join(
      validHome,
      "Library",
      "Application Support",
      "Google",
      "Chrome",
    );
  }

  if (validPlatform === "win32") {
    const localAppData = readNonEmptyEnv(validEnv, [
      "LOCALAPPDATA",
      "LocalAppData",
    ]);
    const baseDir =
      localAppData ?? win32.join(validHome, "AppData", "Local");
    return win32.join(baseDir, "Google", "Chrome", "User Data");
  }

  const xdgConfigHome = readNonEmptyEnv(validEnv, ["XDG_CONFIG_HOME"]);
  const configRoot = xdgConfigHome ?? posix.join(validHome, ".config");
  return posix.join(configRoot, "google-chrome");
}

export function getDedicatedChromeUserDataDir(
  platform: NodeJS.Platform = process.platform,
  homeDir: string = homedir(),
  env: EnvRecord = process.env,
): string {
  const validPlatform = assertValidPlatform(platform);
  const validHome = assertNonEmptyPath(homeDir, "homeDir");
  const validEnv = assertValidEnv(env);

  if (validPlatform === "darwin") {
    return posix.join(validHome, ".config", "gcloud-chrome-profiles");
  }

  if (validPlatform === "win32") {
    const localAppData = readNonEmptyEnv(validEnv, [
      "LOCALAPPDATA",
      "LocalAppData",
    ]);
    const baseDir =
      localAppData ?? win32.join(validHome, "AppData", "Local");
    return win32.join(baseDir, "gcloud-chrome-profiles");
  }

  const xdgConfigHome = readNonEmptyEnv(validEnv, ["XDG_CONFIG_HOME"]);
  const configRoot = xdgConfigHome ?? posix.join(validHome, ".config");
  return posix.join(configRoot, "gcloud-chrome-profiles");
}

export function getDefaultChromeBinaryCandidates(
  platform: NodeJS.Platform = process.platform,
  env: EnvRecord = process.env,
): readonly string[] {
  const validPlatform = assertValidPlatform(platform);
  const validEnv = assertValidEnv(env);

  if (validPlatform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
  }

  if (validPlatform === "win32") {
    const roots = new Set<string>();
    const programFiles = readNonEmptyEnv(validEnv, [
      "PROGRAMFILES",
      "ProgramFiles",
    ]);
    const programFilesX86 = readNonEmptyEnv(validEnv, [
      "PROGRAMFILES(X86)",
      "ProgramFiles(x86)",
    ]);
    const localAppData = readNonEmptyEnv(validEnv, [
      "LOCALAPPDATA",
      "LocalAppData",
    ]);
    for (const root of [programFiles, programFilesX86, localAppData]) {
      if (root !== null) {
        roots.add(root);
      }
    }
    if (roots.size === 0) {
      roots.add("C:\\Program Files");
      roots.add("C:\\Program Files (x86)");
    }
    return Array.from(roots, (root) =>
      win32.join(root, "Google", "Chrome", "Application", "chrome.exe"),
    );
  }

  return [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
  ];
}

function parseLocalStateInfoCache(rawJson: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new ValidationError("Chrome Local State is not valid JSON");
  }
  if (!isPlainRecord(parsed)) {
    throw new ValidationError("Chrome Local State root must be a JSON object");
  }
  const profileSection = parsed["profile"];
  if (!isPlainRecord(profileSection)) {
    return null;
  }
  const infoCache = profileSection["info_cache"];
  return isPlainRecord(infoCache) ? infoCache : null;
}

export function parseChromeLocalState(
  rawJson: string,
  existingDirs?: ReadonlySet<string>,
): ChromeProfile[] {
  if (typeof rawJson !== "string") {
    throw new ValidationError("Local State payload must be a string");
  }
  if (rawJson.length === 0 || rawJson.length > MAX_LOCAL_STATE_CHARS) {
    throw new ValidationError(
      `Local State payload length must be between 1 and ${MAX_LOCAL_STATE_CHARS}`,
    );
  }
  if (existingDirs !== undefined && !(existingDirs instanceof Set)) {
    throw new ValidationError("existingDirs must be a Set when provided");
  }

  const infoCache = parseLocalStateInfoCache(rawJson);
  if (infoCache === null) {
    return [];
  }

  const profiles: ChromeProfile[] = [];
  const entries = Object.entries(infoCache);
  const limit = Math.min(entries.length, MAX_INFO_CACHE_ENTRIES);

  for (let i = 0; i < limit && profiles.length < MAX_PROFILES; i += 1) {
    const entry = entries[i];
    if (entry === undefined) {
      continue;
    }
    const profile = parseInfoCacheEntry(entry[0], entry[1], existingDirs);
    if (profile !== null) {
      profiles.push(profile);
    }
  }

  profiles.sort(compareChromeProfiles);
  return profiles;
}

export function buildChromeProfileIndex(
  profiles: readonly ChromeProfile[],
): ChromeProfileIndex {
  if (!Array.isArray(profiles)) {
    throw new ValidationError("profiles must be an array");
  }
  if (profiles.length > MAX_PROFILES) {
    throw new ValidationError(
      `profiles exceeds maximum of ${MAX_PROFILES} entries`,
    );
  }

  const byDirectory = new Map<string, ChromeProfile>();
  const byDirectoryLower = new Map<string, ChromeProfile>();
  const byEmailLower = new Map<string, ChromeProfile>();
  const byNameLower = new Map<string, ChromeProfile>();

  for (const profile of profiles) {
    byDirectory.set(profile.directory, profile);

    const dirLower = profile.directory.toLowerCase();
    if (!byDirectoryLower.has(dirLower)) {
      byDirectoryLower.set(dirLower, profile);
    }

    if (profile.email !== null) {
      const emailLower = profile.email.trim().toLowerCase();
      if (emailLower.length > 0 && !byEmailLower.has(emailLower)) {
        byEmailLower.set(emailLower, profile);
      }
    }

    const nameLower = profile.displayName.trim().toLowerCase();
    if (nameLower.length > 0 && !byNameLower.has(nameLower)) {
      byNameLower.set(nameLower, profile);
    }
  }

  return { byDirectory, byDirectoryLower, byEmailLower, byNameLower };
}

function lookupDirectoryCaseInsensitive(
  index: ChromeProfileIndex,
  directory: string,
): ChromeProfile | undefined {
  return (
    index.byDirectory.get(directory) ??
    index.byDirectoryLower.get(directory.toLowerCase())
  );
}

function resolveOverrideResolution(
  index: ChromeProfileIndex,
  overrideDirectory: string,
): ChromeResolution {
  const validOverride = assertValidChromeProfileDirectory(overrideDirectory);
  const existing = index.byDirectory.get(validOverride);
  if (existing !== undefined) {
    return { kind: "override", profile: existing };
  }
  return {
    kind: "override",
    profile: {
      directory: validOverride,
      displayName: validOverride,
      email: null,
      gaiaName: null,
      hostedDomain: null,
      existsOnDisk: false,
    },
  };
}

export function resolveChromeProfileForGcloud(
  gcloud: GcloudProfile,
  index: ChromeProfileIndex,
  overrideDirectory?: string | null,
): ChromeResolution {
  assertPlainObject(gcloud, "gcloud");
  assertPlainObject(index, "index");
  if (
    !(index.byDirectory instanceof Map) ||
    !(index.byEmailLower instanceof Map) ||
    !(index.byNameLower instanceof Map)
  ) {
    throw new ValidationError("index must be a valid ChromeProfileIndex");
  }

  const validGcloudName = assertValidGcloudProfileName(gcloud.name);

  if (overrideDirectory !== undefined && overrideDirectory !== null) {
    return resolveOverrideResolution(index, overrideDirectory);
  }

  const emailLower = gcloud.account?.trim().toLowerCase() ?? "";
  const emailMatch =
    emailLower.length > 0 ? index.byEmailLower.get(emailLower) : undefined;
  if (emailMatch !== undefined) {
    return { kind: "email_match", profile: emailMatch };
  }

  const synthesizedDir = synthesizeChromeDirectoryName(validGcloudName);
  const nameMatch =
    lookupDirectoryCaseInsensitive(index, synthesizedDir) ??
    lookupDirectoryCaseInsensitive(index, validGcloudName) ??
    index.byNameLower.get(validGcloudName.toLowerCase());

  if (nameMatch !== undefined) {
    return { kind: "name_match", profile: nameMatch };
  }

  return {
    kind: "will_create",
    directory: synthesizedDir,
    displayName: validGcloudName,
  };
}

export function buildChromeLaunchArgs(
  profileDirectory: string,
  url?: string | null,
  userDataDir?: string | null,
): string[] {
  const validProfileDir = assertValidChromeProfileDirectory(profileDirectory);
  const validUserDataDir =
    userDataDir === undefined || userDataDir === null
      ? null
      : assertNonEmptyPath(userDataDir, "userDataDir");
  const validUrl =
    url === undefined || url === null ? null : validateLaunchUrl(url);

  const args: string[] = [`--profile-directory=${validProfileDir}`];
  if (validUserDataDir !== null) {
    args.push(`--user-data-dir=${validUserDataDir}`);
  }
  args.push("--no-first-run", "--no-default-browser-check");
  if (validUrl !== null) {
    args.push(validUrl);
  }
  return args;
}

// --- Imperative I/O Shell ---

export function resolveChromeBinary(
  configuredPath?: string | null,
  platform: NodeJS.Platform = process.platform,
  existsFn: ExistsSyncFn = existsSync,
  env: EnvRecord = process.env,
): string {
  const validPlatform = assertValidPlatform(platform);
  if (typeof existsFn !== "function") {
    throw new ValidationError("existsFn must be a function");
  }

  if (configuredPath !== undefined && configuredPath !== null) {
    const validConfigured = assertNonEmptyPath(
      configuredPath,
      "configuredPath",
    );
    if (!existsFn(validConfigured)) {
      throw new Error(`Configured Chrome binary not found: ${validConfigured}`);
    }
    return validConfigured;
  }

  const candidates = getDefaultChromeBinaryCandidates(validPlatform, env);
  for (const candidate of candidates) {
    if (existsFn(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `Chrome binary not found for platform ${validPlatform}. Checked: ${candidates.join(", ")}`,
  );
}

function buildFallbackProfiles(existingDirs: ReadonlySet<string>): ChromeProfile[] {
  const fallback: ChromeProfile[] = [];
  for (const dir of existingDirs) {
    if (fallback.length >= MAX_PROFILES) {
      break;
    }
    if (!isFallbackProfileDirectory(dir)) {
      continue;
    }
    fallback.push({
      directory: dir,
      displayName: dir,
      email: null,
      gaiaName: null,
      hostedDomain: null,
      existsOnDisk: true,
    });
  }
  fallback.sort(compareChromeProfiles);
  return fallback;
}

async function listSubdirectories(userDataDir: string): Promise<Set<string>> {
  const entries = await readdir(userDataDir, { withFileTypes: true });
  const dirs = new Set<string>();
  const limit = Math.min(entries.length, MAX_DIR_ENTRIES);

  for (let i = 0; i < limit; i += 1) {
    const entry = entries[i];
    if (entry !== undefined && entry.isDirectory()) {
      dirs.add(entry.name);
    }
  }
  return dirs;
}

function resolveDiscoveryUserDataDir(
  options: DiscoverChromeProfilesOptions,
): string {
  if (options.userDataDir !== undefined && options.userDataDir !== null) {
    return assertNonEmptyPath(options.userDataDir, "userDataDir");
  }
  return getDefaultChromeUserDataDir(
    options.platform ?? process.platform,
    options.homeDir ?? homedir(),
    options.env ?? process.env,
  );
}

function makeUnreadableDiscoveryResult(
  profiles: readonly ChromeProfile[],
  userDataDir: string,
  localStatePath: string,
  reason: string,
): ChromeDiscoveryResult {
  return {
    profiles,
    status: { readable: false, userDataDir, localStatePath, reason },
  };
}

export async function discoverChromeProfiles(
  options: DiscoverChromeProfilesOptions = {},
): Promise<ChromeDiscoveryResult> {
  assertPlainObject(options, "options");

  const userDataDir = resolveDiscoveryUserDataDir(options);
  const localStatePath = join(userDataDir, LOCAL_STATE_FILENAME);

  let existingDirs: Set<string>;
  try {
    existingDirs = await listSubdirectories(userDataDir);
  } catch (error: unknown) {
    if (!isRecoverableDiscoveryError(error)) {
      throw error;
    }
    return makeUnreadableDiscoveryResult(
      [],
      userDataDir,
      localStatePath,
      `Unable to read Chrome user data directory: ${formatErrorReason(error)}`,
    );
  }

  try {
    const rawJson = await readFile(localStatePath, "utf8");
    const profiles = parseChromeLocalState(rawJson, existingDirs);
    return {
      profiles,
      status: { readable: true, userDataDir, localStatePath, reason: null },
    };
  } catch (error: unknown) {
    if (!isRecoverableDiscoveryError(error)) {
      throw error;
    }
    return makeUnreadableDiscoveryResult(
      buildFallbackProfiles(existingDirs),
      userDataDir,
      localStatePath,
      `Unable to read Chrome Local State: ${formatErrorReason(error)}`,
    );
  }
}

function validateLaunchTimeout(timeoutMs: unknown): number {
  if (timeoutMs === undefined) {
    return DEFAULT_LAUNCH_TIMEOUT_MS;
  }
  if (
    typeof timeoutMs !== "number" ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > MAX_LAUNCH_TIMEOUT_MS
  ) {
    throw new ValidationError(
      `timeoutMs must be a finite number between 1 and ${MAX_LAUNCH_TIMEOUT_MS}`,
    );
  }
  return timeoutMs;
}

function awaitChildSpawn(
  child: ChildProcess,
  timeoutMs: number,
): Promise<number | null> {
  return new Promise<number | null>((resolve, reject) => {
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      child.off("spawn", onSpawn);
      child.off("error", onError);
    };

    const onSpawn = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      child.unref();
      resolve(child.pid ?? null);
    };

    const onError = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    };

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new Error(`Timed out waiting for Chrome process to spawn after ${timeoutMs}ms`));
    }, timeoutMs);

    child.once("spawn", onSpawn);
    child.once("error", onError);
  });
}

export async function launchChromeProfile(
  options: LaunchChromeProfileOptions,
): Promise<LaunchChromeProfileResult> {
  assertPlainObject(options, "options");

  const args = buildChromeLaunchArgs(
    options.profileDirectory,
    options.url,
    options.userDataDir,
  );
  const timeoutMs = validateLaunchTimeout(options.timeoutMs);
  const binaryPath = resolveChromeBinary(
    options.chromeBinaryPath,
    options.platform ?? process.platform,
    options.existsSyncFn ?? existsSync,
    options.env ?? process.env,
  );

  const spawnFn: SpawnFn = options.spawnFn ?? spawn;
  if (typeof spawnFn !== "function") {
    throw new ValidationError("spawnFn must be a function");
  }

  const spawnOptions: SpawnOptions = {
    detached: true,
    stdio: "ignore",
  };
  const child = spawnFn(binaryPath, args, spawnOptions);
  const pid = await awaitChildSpawn(child, timeoutMs);

  return {
    binaryPath,
    profileDirectory: options.profileDirectory,
    args,
    pid,
  };
}
