#!/usr/bin/env node

// src/chrome-opener.ts
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// src/chrome-profiles.ts
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, posix, win32 } from "node:path";

// src/types.ts
var MAX_CHROME_PROFILE_DIR_LENGTH = 128;
var CHROME_PROFILE_DIR_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 .@_-]{0,127}$/;
var ValidationError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "ValidationError";
  }
};
function assertValidChromeProfileDirectory(value) {
  if (typeof value !== "string") {
    throw new ValidationError("Chrome profile directory must be a string");
  }
  if (value.length === 0 || value.length > MAX_CHROME_PROFILE_DIR_LENGTH) {
    throw new ValidationError(
      `Chrome profile directory length must be between 1 and ${MAX_CHROME_PROFILE_DIR_LENGTH}`
    );
  }
  if (value.trim() !== value) {
    throw new ValidationError(
      "Chrome profile directory must not have leading or trailing whitespace"
    );
  }
  if (value.includes("..")) {
    throw new ValidationError(
      "Chrome profile directory must not contain path traversal segments"
    );
  }
  if (!CHROME_PROFILE_DIR_PATTERN.test(value)) {
    throw new ValidationError(
      `Invalid Chrome profile directory: ${JSON.stringify(value)}`
    );
  }
  return value;
}

// src/chrome-profiles.ts
var MAX_LOCAL_STATE_CHARS = 16 * 1024 * 1024;
var DEFAULT_LAUNCH_TIMEOUT_MS = 1e4;
var MAX_LAUNCH_TIMEOUT_MS = 6e4;
function isPlainRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function assertPlainObject(value, fieldName) {
  if (!isPlainRecord(value)) {
    throw new ValidationError(`${fieldName} must be a plain object`);
  }
}
function assertNonEmptyPath(value, fieldName) {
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
function assertValidPlatform(platform) {
  if (typeof platform !== "string" || platform.trim().length === 0) {
    throw new ValidationError("platform must be a non-empty string");
  }
  return platform;
}
function assertValidEnv(env) {
  if (!isPlainRecord(env)) {
    throw new ValidationError("env must be a plain object");
  }
  return env;
}
function readNonEmptyEnv(env, keys) {
  for (const key of keys) {
    const value = env[key];
    if (typeof value === "string" && value.trim().length > 0 && !value.includes("\0")) {
      return value.trim();
    }
  }
  return null;
}
function validateLaunchUrl(rawUrl) {
  const url = assertNonEmptyPath(rawUrl, "url").trim();
  if (url.startsWith("-")) {
    throw new ValidationError("Launch URL must not start with '-'");
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new ValidationError(`Invalid launch URL: ${JSON.stringify(url)}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ValidationError(
      `Unsupported launch URL scheme: ${parsed.protocol}`
    );
  }
  return url;
}
function getDefaultChromeBinaryCandidates(platform = process.platform, env = process.env) {
  const validPlatform = assertValidPlatform(platform);
  const validEnv = assertValidEnv(env);
  if (validPlatform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
      "/Applications/Chromium.app/Contents/MacOS/Chromium"
    ];
  }
  if (validPlatform === "win32") {
    const roots = /* @__PURE__ */ new Set();
    const programFiles = readNonEmptyEnv(validEnv, [
      "PROGRAMFILES",
      "ProgramFiles"
    ]);
    const programFilesX86 = readNonEmptyEnv(validEnv, [
      "PROGRAMFILES(X86)",
      "ProgramFiles(x86)"
    ]);
    const localAppData = readNonEmptyEnv(validEnv, [
      "LOCALAPPDATA",
      "LocalAppData"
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
    return Array.from(
      roots,
      (root) => win32.join(root, "Google", "Chrome", "Application", "chrome.exe")
    );
  }
  return [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium"
  ];
}
function buildChromeLaunchArgs(profileDirectory, url, userDataDir) {
  const validProfileDir = assertValidChromeProfileDirectory(profileDirectory);
  const validUserDataDir = userDataDir === void 0 || userDataDir === null ? null : assertNonEmptyPath(userDataDir, "userDataDir");
  const validUrl = url === void 0 || url === null ? null : validateLaunchUrl(url);
  const args = [`--profile-directory=${validProfileDir}`];
  if (validUserDataDir !== null) {
    args.push(`--user-data-dir=${validUserDataDir}`);
  }
  args.push("--no-first-run", "--no-default-browser-check");
  if (validUrl !== null) {
    args.push(validUrl);
  }
  return args;
}
function resolveChromeBinary(configuredPath, platform = process.platform, existsFn = existsSync, env = process.env) {
  const validPlatform = assertValidPlatform(platform);
  if (typeof existsFn !== "function") {
    throw new ValidationError("existsFn must be a function");
  }
  if (configuredPath !== void 0 && configuredPath !== null) {
    const validConfigured = assertNonEmptyPath(
      configuredPath,
      "configuredPath"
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
    `Chrome binary not found for platform ${validPlatform}. Checked: ${candidates.join(", ")}`
  );
}
function validateLaunchTimeout(timeoutMs) {
  if (timeoutMs === void 0) {
    return DEFAULT_LAUNCH_TIMEOUT_MS;
  }
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_LAUNCH_TIMEOUT_MS) {
    throw new ValidationError(
      `timeoutMs must be a finite number between 1 and ${MAX_LAUNCH_TIMEOUT_MS}`
    );
  }
  return timeoutMs;
}
function awaitChildSpawn(child, timeoutMs) {
  return new Promise((resolve2, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      child.off("spawn", onSpawn);
      child.off("error", onError);
    };
    const onSpawn = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      child.unref();
      resolve2(child.pid ?? null);
    };
    const onError = (error) => {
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
async function launchChromeProfile(options) {
  assertPlainObject(options, "options");
  const args = buildChromeLaunchArgs(
    options.profileDirectory,
    options.url,
    options.userDataDir
  );
  const timeoutMs = validateLaunchTimeout(options.timeoutMs);
  const binaryPath = resolveChromeBinary(
    options.chromeBinaryPath,
    options.platform ?? process.platform,
    options.existsSyncFn ?? existsSync,
    options.env ?? process.env
  );
  const spawnFn = options.spawnFn ?? spawn;
  if (typeof spawnFn !== "function") {
    throw new ValidationError("spawnFn must be a function");
  }
  const spawnOptions = {
    detached: true,
    stdio: "ignore"
  };
  const child = spawnFn(binaryPath, args, spawnOptions);
  const pid = await awaitChildSpawn(child, timeoutMs);
  return {
    binaryPath,
    profileDirectory: options.profileDirectory,
    args,
    pid
  };
}

// src/chrome-opener.ts
var MAX_OPENER_URL_LENGTH = 32768;
var ENV_PROFILE_DIR = "GCLOUD_CHROME_PROFILE_DIR";
var ENV_CHROME_BINARY = "GCLOUD_CHROME_BINARY";
var ENV_CHROME_USER_DATA_DIR = "GCLOUD_CHROME_USER_DATA_DIR";
function isPlainRecord2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function assertPlainObject2(value, fieldName) {
  if (!isPlainRecord2(value)) {
    throw new ValidationError(`${fieldName} must be a plain object`);
  }
}
function validateOpenerUrl(argv) {
  const rawUrl = argv[0];
  if (typeof rawUrl !== "string") {
    throw new ValidationError("Missing launch URL in argv[0]");
  }
  if (rawUrl.includes("\0")) {
    throw new ValidationError("Launch URL must not contain NUL bytes");
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_OPENER_URL_LENGTH) {
    throw new ValidationError(
      `Launch URL length must be between 1 and ${MAX_OPENER_URL_LENGTH}`
    );
  }
  if (trimmed.startsWith("-")) {
    throw new ValidationError("Launch URL must not start with '-'");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError(`Invalid launch URL: ${JSON.stringify(trimmed)}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ValidationError(
      `Unsupported launch URL scheme: ${parsed.protocol}`
    );
  }
  if (parsed.hostname.length === 0) {
    throw new ValidationError(
      `Launch URL must include a hostname: ${JSON.stringify(trimmed)}`
    );
  }
  return trimmed;
}
function readRequiredProfileDirectory(env) {
  const rawProfileDir = env[ENV_PROFILE_DIR];
  if (typeof rawProfileDir !== "string" || rawProfileDir.trim().length === 0) {
    throw new ValidationError(
      `${ENV_PROFILE_DIR} must be set to a non-empty Chrome profile directory`
    );
  }
  return assertValidChromeProfileDirectory(rawProfileDir);
}
function normalizeOptionalEnvPath(rawValue, envName) {
  if (rawValue === void 0) {
    return null;
  }
  if (typeof rawValue !== "string") {
    throw new ValidationError(`${envName} must be a string when defined`);
  }
  if (rawValue.includes("\0")) {
    throw new ValidationError(`${envName} must not contain NUL bytes`);
  }
  const trimmed = rawValue.trim();
  return trimmed.length === 0 ? null : trimmed;
}
function parseOpenerRequest(options) {
  assertPlainObject2(options, "options");
  const argv = options.argv ?? process.argv.slice(2);
  if (!Array.isArray(argv)) {
    throw new ValidationError("argv must be an array of strings");
  }
  const env = options.env ?? process.env;
  assertPlainObject2(env, "env");
  const launchFn = options.launchFn ?? launchChromeProfile;
  if (typeof launchFn !== "function") {
    throw new ValidationError("launchFn must be a function");
  }
  const url = validateOpenerUrl(argv);
  const profileDirectory = readRequiredProfileDirectory(env);
  const chromeBinaryPath = normalizeOptionalEnvPath(
    env[ENV_CHROME_BINARY],
    ENV_CHROME_BINARY
  );
  const userDataDir = normalizeOptionalEnvPath(
    env[ENV_CHROME_USER_DATA_DIR],
    ENV_CHROME_USER_DATA_DIR
  );
  return {
    launchOptions: {
      profileDirectory,
      url,
      chromeBinaryPath,
      userDataDir,
      env
    },
    launchFn
  };
}
async function runChromeOpener(options = {}) {
  const { launchOptions, launchFn } = parseOpenerRequest(options);
  return await launchFn(launchOptions);
}
function isDirectExecution(metaUrl, argv1) {
  if (typeof argv1 !== "string" || argv1.length === 0) {
    return false;
  }
  return resolve(fileURLToPath(metaUrl)) === resolve(argv1);
}
if (isDirectExecution(import.meta.url, process.argv[1])) {
  void runChromeOpener({
    argv: process.argv.slice(2),
    env: process.env
  }).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`chrome-opener: ${message}
`);
    process.exitCode = 1;
  });
}
export {
  runChromeOpener
};
