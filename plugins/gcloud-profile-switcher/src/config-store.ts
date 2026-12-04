import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  ValidationError,
  assertValidChromeProfileDirectory,
  assertValidGcloudProfileName,
  createDefaultConfig,
  parsePluginConfig,
  type PluginConfig,
  type PluginSettingsPatch,
} from "./types.ts";

const CONFIG_FILENAME = "config.json";
const MAX_CONFIG_CHARS = 1_048_576;

function assertValidDataDir(dataDir: unknown): string {
  if (typeof dataDir !== "string") {
    throw new ValidationError("dataDir must be a string");
  }
  if (dataDir.trim().length === 0) {
    throw new ValidationError("dataDir must not be empty or whitespace");
  }
  if (dataDir.includes("\0")) {
    throw new ValidationError("dataDir must not contain NUL bytes");
  }
  return resolve(dataDir);
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateBooleanField(
  record: Record<string, unknown>,
  fieldName: string,
): boolean | undefined {
  const value = record[fieldName];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new ValidationError(`${fieldName} must be a boolean`);
  }
  return value;
}

function validateNullableStringField(
  record: Record<string, unknown>,
  fieldName: string,
): string | null | undefined {
  const value = record[fieldName];
  if (value === undefined || value === null) {
    return value;
  }
  if (typeof value !== "string") {
    throw new ValidationError(`${fieldName} must be a string or null`);
  }
  if (value.includes("\0")) {
    throw new ValidationError(`${fieldName} must not contain NUL bytes`);
  }
  return value;
}

function validateSettingsPatch(patch: unknown): PluginSettingsPatch {
  if (!isPlainRecord(patch)) {
    throw new ValidationError("settings patch must be a plain object");
  }
  return {
    openConsoleOnSwitch: validateBooleanField(patch, "openConsoleOnSwitch"),
    updateAdcOnAuth: validateBooleanField(patch, "updateAdcOnAuth"),
    lastAdcAccount: validateNullableStringField(patch, "lastAdcAccount"),
    chromeBinaryPath: validateNullableStringField(patch, "chromeBinaryPath"),
    chromeUserDataDir: validateNullableStringField(patch, "chromeUserDataDir"),
  };
}

export class ConfigStore {
  private readonly dataDir: string;
  private readonly configPath: string;

  constructor(dataDir: string) {
    this.dataDir = assertValidDataDir(dataDir);
    this.configPath = join(this.dataDir, CONFIG_FILENAME);
  }

  getConfigPath(): string {
    return this.configPath;
  }

  async load(): Promise<PluginConfig> {
    let rawText: string;
    try {
      rawText = await readFile(this.configPath, "utf8");
    } catch (error: unknown) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        return createDefaultConfig();
      }
      throw error;
    }

    if (rawText.length > MAX_CONFIG_CHARS) {
      throw new ValidationError(
        `Config file exceeds maximum size of ${MAX_CONFIG_CHARS} characters`,
      );
    }

    const parsed: unknown = JSON.parse(rawText);
    return parsePluginConfig(parsed);
  }

  async save(config: PluginConfig): Promise<PluginConfig> {
    const validated = parsePluginConfig(config);
    await mkdir(this.dataDir, { recursive: true });

    const tempFilename = `.${CONFIG_FILENAME}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    const tempPath = join(this.dataDir, tempFilename);
    const payload = `${JSON.stringify(validated, null, 2)}\n`;

    try {
      await writeFile(tempPath, payload, { encoding: "utf8", mode: 0o600 });
      await rename(tempPath, this.configPath);
    } catch (error: unknown) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }

    return validated;
  }

  async setProfileMapping(
    gcloudProfileName: string,
    chromeProfileDirectory: string | null,
  ): Promise<PluginConfig> {
    const validProfile = assertValidGcloudProfileName(gcloudProfileName);
    const validDir =
      chromeProfileDirectory === null
        ? null
        : assertValidChromeProfileDirectory(chromeProfileDirectory);

    const current = await this.load();
    const nextMappings: Record<string, string> = { ...current.profileMappings };
    if (validDir === null) {
      delete nextMappings[validProfile];
    } else {
      nextMappings[validProfile] = validDir;
    }

    return this.save({
      ...current,
      profileMappings: nextMappings,
    });
  }

  async updateSettings(patch: PluginSettingsPatch): Promise<PluginConfig> {
    const validated = validateSettingsPatch(patch);
    const current = await this.load();

    const nextConfig: PluginConfig = {
      ...current,
      openConsoleOnSwitch:
        validated.openConsoleOnSwitch ?? current.openConsoleOnSwitch,
      updateAdcOnAuth: validated.updateAdcOnAuth ?? current.updateAdcOnAuth,
      lastAdcAccount:
        validated.lastAdcAccount !== undefined
          ? validated.lastAdcAccount
          : current.lastAdcAccount,
      chromeBinaryPath:
        validated.chromeBinaryPath !== undefined
          ? validated.chromeBinaryPath
          : current.chromeBinaryPath,
      chromeUserDataDir:
        validated.chromeUserDataDir !== undefined
          ? validated.chromeUserDataDir
          : current.chromeUserDataDir,
    };

    return this.save(nextConfig);
  }
}
