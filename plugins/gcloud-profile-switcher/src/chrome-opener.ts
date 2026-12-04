import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  launchChromeProfile,
  type EnvRecord,
  type LaunchChromeProfileOptions,
  type LaunchChromeProfileResult,
} from "./chrome-profiles.ts";
import {
  ValidationError,
  assertValidChromeProfileDirectory,
} from "./types.ts";

const MAX_OPENER_URL_LENGTH = 32_768;

const ENV_PROFILE_DIR = "GCLOUD_CHROME_PROFILE_DIR";
const ENV_CHROME_BINARY = "GCLOUD_CHROME_BINARY";
const ENV_CHROME_USER_DATA_DIR = "GCLOUD_CHROME_USER_DATA_DIR";

export type LaunchChromeProfileFn = (
  options: LaunchChromeProfileOptions,
) => Promise<LaunchChromeProfileResult>;

export interface RunChromeOpenerOptions {
  readonly argv?: readonly string[];
  readonly env?: EnvRecord;
  readonly launchFn?: LaunchChromeProfileFn;
}

interface ParsedOpenerRequest {
  readonly launchOptions: LaunchChromeProfileOptions;
  readonly launchFn: LaunchChromeProfileFn;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertPlainObject(value: unknown, fieldName: string): void {
  if (!isPlainRecord(value)) {
    throw new ValidationError(`${fieldName} must be a plain object`);
  }
}

function validateOpenerUrl(argv: readonly string[]): string {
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
      `Launch URL length must be between 1 and ${MAX_OPENER_URL_LENGTH}`,
    );
  }
  if (trimmed.startsWith("-")) {
    throw new ValidationError("Launch URL must not start with '-'");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError(`Invalid launch URL: ${JSON.stringify(trimmed)}`);
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ValidationError(
      `Unsupported launch URL scheme: ${parsed.protocol}`,
    );
  }
  if (parsed.hostname.length === 0) {
    throw new ValidationError(
      `Launch URL must include a hostname: ${JSON.stringify(trimmed)}`,
    );
  }

  return trimmed;
}

function readRequiredProfileDirectory(env: EnvRecord): string {
  const rawProfileDir = env[ENV_PROFILE_DIR];
  if (typeof rawProfileDir !== "string" || rawProfileDir.trim().length === 0) {
    throw new ValidationError(
      `${ENV_PROFILE_DIR} must be set to a non-empty Chrome profile directory`,
    );
  }
  return assertValidChromeProfileDirectory(rawProfileDir);
}

function normalizeOptionalEnvPath(
  rawValue: unknown,
  envName: string,
): string | null {
  if (rawValue === undefined) {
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

function parseOpenerRequest(
  options: RunChromeOpenerOptions,
): ParsedOpenerRequest {
  assertPlainObject(options, "options");

  const argv: readonly string[] = options.argv ?? process.argv.slice(2);
  if (!Array.isArray(argv)) {
    throw new ValidationError("argv must be an array of strings");
  }

  const env: EnvRecord = options.env ?? process.env;
  assertPlainObject(env, "env");

  const launchFn: LaunchChromeProfileFn =
    options.launchFn ?? launchChromeProfile;
  if (typeof launchFn !== "function") {
    throw new ValidationError("launchFn must be a function");
  }

  const url = validateOpenerUrl(argv);
  const profileDirectory = readRequiredProfileDirectory(env);
  const chromeBinaryPath = normalizeOptionalEnvPath(
    env[ENV_CHROME_BINARY],
    ENV_CHROME_BINARY,
  );
  const userDataDir = normalizeOptionalEnvPath(
    env[ENV_CHROME_USER_DATA_DIR],
    ENV_CHROME_USER_DATA_DIR,
  );

  return {
    launchOptions: {
      profileDirectory,
      url,
      chromeBinaryPath,
      userDataDir,
      env,
    },
    launchFn,
  };
}

export async function runChromeOpener(
  options: RunChromeOpenerOptions = {},
): Promise<LaunchChromeProfileResult> {
  const { launchOptions, launchFn } = parseOpenerRequest(options);
  return await launchFn(launchOptions);
}

function isDirectExecution(
  metaUrl: string,
  argv1: string | undefined,
): boolean {
  if (typeof argv1 !== "string" || argv1.length === 0) {
    return false;
  }
  return resolve(fileURLToPath(metaUrl)) === resolve(argv1);
}

if (isDirectExecution(import.meta.url, process.argv[1])) {
  void runChromeOpener({
    argv: process.argv.slice(2),
    env: process.env,
  }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`chrome-opener: ${message}\n`);
    process.exitCode = 1;
  });
}
