import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as typesModule from "../src/types.ts";
import {
  DEFAULT_GCLOUD_TIMEOUT_MS,
  DEFAULT_OAUTH_TIMEOUT_MS,
  MAX_PROFILES,
  PLUGIN_CONFIG_VERSION,
  ValidationError,
  assertValidChromeProfileDirectory,
  assertValidGcloudProfileName,
  buildCloudConsoleUrl,
  createDefaultConfig,
  parsePluginConfig,
  synthesizeChromeDirectoryName,
} from "../src/types.ts";

describe("constants and ValidationError", () => {
  it("exports expected constant values", () => {
    assert.equal(PLUGIN_CONFIG_VERSION, 1);
    assert.equal(DEFAULT_GCLOUD_TIMEOUT_MS, 15_000);
    assert.equal(DEFAULT_OAUTH_TIMEOUT_MS, 180_000);
    assert.equal(MAX_PROFILES, 256);
  });

  it("constructs ValidationError as an Error subclass", () => {
    const err = new ValidationError("bad input");
    assert.ok(err instanceof Error);
    assert.ok(err instanceof ValidationError);
    assert.equal(err.message, "bad input");
    assert.equal(err.name, "ValidationError");
  });
});

describe("createDefaultConfig", () => {
  it("returns the canonical default configuration", () => {
    assert.deepEqual(createDefaultConfig(), {
      version: 1,
      profileMappings: {},
      openConsoleOnSwitch: true,
      updateAdcOnAuth: true,
      lastAdcAccount: null,
      chromeBinaryPath: null,
      chromeUserDataDir: null,
    });
  });

  it("returns isolated instances on each call", () => {
    const first = createDefaultConfig();
    first.profileMappings["work"] = "Profile 1";
    first.openConsoleOnSwitch = false;

    const second = createDefaultConfig();
    assert.deepEqual(second.profileMappings, {});
    assert.equal(second.openConsoleOnSwitch, true);
  });
});

describe("assertValidGcloudProfileName", () => {
  it("accepts valid lowercase alphanumeric and hyphen names within 1..63 chars", () => {
    const valid = [
      "a",
      "0",
      "default",
      "work-prod",
      "setapart-123",
      `a${"b".repeat(61)}c`,
    ];

    for (const name of valid) {
      assert.equal(assertValidGcloudProfileName(name), name);
    }
  });

  it("rejects non-string, empty, and whitespace-padded values", () => {
    const invalid: unknown[] = [
      "",
      " ",
      "\t",
      " default",
      "default ",
      "my profile",
      "default\n",
      null,
      undefined,
      123,
      {},
      [],
      true,
    ];

    for (const value of invalid) {
      assert.throws(() => assertValidGcloudProfileName(value), ValidationError);
    }
  });

  it("rejects uppercase, flags, shell metacharacters, traversal, and >63 chars", () => {
    const invalid = [
      "Default",
      "PROD",
      "myProfile",
      "-",
      "-default",
      "--foo",
      "--configuration=prod",
      "prod;rm",
      "$(whoami)",
      "`id`",
      "a|b",
      "a&b",
      "a$b",
      "../prod",
      "a/b",
      "a\\b",
      "a.b",
      "a_b",
      "prod\0",
      "a".repeat(64),
    ];

    for (const value of invalid) {
      assert.throws(() => assertValidGcloudProfileName(value), ValidationError);
    }
  });
});

describe("assertValidChromeProfileDirectory", () => {
  it("accepts valid directory names up to 128 characters", () => {
    const valid = [
      "Default",
      "Profile 1",
      "gcloud-setapart",
      "user@example.com",
      "A",
      "0",
      "Profile_2.beta-1",
      `P${"a".repeat(127)}`,
    ];

    for (const dir of valid) {
      assert.equal(assertValidChromeProfileDirectory(dir), dir);
    }
  });

  it("rejects empty, non-string, whitespace-padded, and >128 char values", () => {
    const invalid: unknown[] = [
      "",
      "   ",
      " Default",
      "Default ",
      "Profile\t1",
      "Profile\n1",
      null,
      undefined,
      42,
      {},
      [],
      false,
      `P${"a".repeat(128)}`,
    ];

    for (const value of invalid) {
      assert.throws(
        () => assertValidChromeProfileDirectory(value),
        ValidationError,
      );
    }
  });

  it("rejects path traversal, separators, flags, NUL bytes, and shell chars", () => {
    const invalid = [
      ".",
      "..",
      "a/../b",
      "a..b",
      "foo/bar",
      "foo\\bar",
      "/Default",
      "--flag",
      "-Profile",
      ".hidden",
      "_Profile",
      "@user",
      "Default\0",
      "Profile;1",
      "$(id)",
      "`ls`",
    ];

    for (const value of invalid) {
      assert.throws(
        () => assertValidChromeProfileDirectory(value),
        ValidationError,
      );
    }
  });
});

describe("synthesizeChromeDirectoryName", () => {
  it("prefixes valid gcloud profile names with gcloud-", () => {
    assert.equal(synthesizeChromeDirectoryName("setapart"), "gcloud-setapart");
    assert.equal(synthesizeChromeDirectoryName("default"), "gcloud-default");
    assert.equal(synthesizeChromeDirectoryName("a"), "gcloud-a");

    const maxName = `a${"b".repeat(62)}`;
    const synthesized = synthesizeChromeDirectoryName(maxName);
    assert.equal(synthesized, `gcloud-${maxName}`);
    assert.equal(assertValidChromeProfileDirectory(synthesized), synthesized);
  });

  it("rejects invalid gcloud profile names with ValidationError", () => {
    const invalid: unknown[] = [
      "",
      "UPPER",
      "--flag",
      "../evil",
      "a;b",
      "a".repeat(64),
      null,
    ];

    for (const value of invalid) {
      assert.throws(
        () => synthesizeChromeDirectoryName(value as string),
        ValidationError,
      );
    }
  });
});

describe("parsePluginConfig", () => {
  it("parses a complete valid config and preserves explicit false and strings", () => {
    const raw = {
      version: 1,
      profileMappings: {
        default: "Default",
        "work-prod": "Profile 2",
      },
      openConsoleOnSwitch: false,
      updateAdcOnAuth: false,
      lastAdcAccount: "dev@example.com",
      chromeBinaryPath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      chromeUserDataDir: "/Users/dev/Library/Application Support/Google/Chrome",
    };

    const parsed = parsePluginConfig(raw);
    assert.deepEqual(parsed, raw);

    raw.profileMappings["work-prod"] = "Mutated";
    assert.equal(parsed.profileMappings["work-prod"], "Profile 2");
  });

  it("applies defaults for omitted optional settings", () => {
    const parsed = parsePluginConfig({
      version: 1,
      profileMappings: {},
    });

    assert.deepEqual(parsed, createDefaultConfig());
  });

  it("enforces MAX_PROFILES boundary (256 passes, 257 fails)", () => {
    const atLimit: Record<string, string> = {};
    for (let i = 0; i < MAX_PROFILES; i += 1) {
      atLimit[`profile-${i}`] = `Profile ${i}`;
    }

    const parsed = parsePluginConfig({ version: 1, profileMappings: atLimit });
    assert.equal(Object.keys(parsed.profileMappings).length, MAX_PROFILES);

    const overLimit = { ...atLimit, [`profile-${MAX_PROFILES}`]: "Profile X" };
    assert.throws(
      () => parsePluginConfig({ version: 1, profileMappings: overLimit }),
      ValidationError,
    );
  });

  it("rejects non-objects, wrong version, and invalid profileMappings", () => {
    const invalid: unknown[] = [
      null,
      undefined,
      "string",
      123,
      true,
      [],
      {},
      { version: 0, profileMappings: {} },
      { version: 2, profileMappings: {} },
      { version: "1", profileMappings: {} },
      { version: 1, profileMappings: null },
      { version: 1, profileMappings: [] },
      { version: 1, profileMappings: "bad" },
      { version: 1, profileMappings: { BAD_KEY: "Default" } },
      { version: 1, profileMappings: { "--flag": "Default" } },
      { version: 1, profileMappings: { work: "../escape" } },
      { version: 1, profileMappings: { work: "a/b" } },
      { version: 1, profileMappings: { work: "" } },
      { version: 1, profileMappings: { work: 123 } },
      { version: 1, profileMappings: { work: null } },
    ];

    for (const candidate of invalid) {
      assert.throws(() => parsePluginConfig(candidate), ValidationError);
    }
  });

  it("rejects invalid setting field types", () => {
    const base = { version: 1, profileMappings: {} };
    const invalid: unknown[] = [
      { ...base, openConsoleOnSwitch: "true" },
      { ...base, openConsoleOnSwitch: 1 },
      { ...base, updateAdcOnAuth: "false" },
      { ...base, updateAdcOnAuth: 0 },
      { ...base, lastAdcAccount: 123 },
      { ...base, lastAdcAccount: {} },
      { ...base, chromeBinaryPath: true },
      { ...base, chromeUserDataDir: [] },
    ];

    for (const candidate of invalid) {
      assert.throws(() => parsePluginConfig(candidate), ValidationError);
    }
  });
});

describe("buildCloudConsoleUrl", () => {
  it("returns base console URL when project and account are null or empty", () => {
    assert.equal(
      buildCloudConsoleUrl(null, null),
      "https://console.cloud.google.com/",
    );
    assert.equal(
      buildCloudConsoleUrl("", ""),
      "https://console.cloud.google.com/",
    );
  });

  it("adds project only when account is null or empty", () => {
    const url = buildCloudConsoleUrl("my-gcp-project", null);
    const parsed = new URL(url);
    assert.equal(parsed.origin, "https://console.cloud.google.com");
    assert.equal(parsed.pathname, "/");
    assert.equal(parsed.searchParams.get("project"), "my-gcp-project");
    assert.equal(parsed.searchParams.has("authuser"), false);
  });

  it("adds authuser only when project is null or empty", () => {
    const url = buildCloudConsoleUrl(null, "user@example.com");
    const parsed = new URL(url);
    assert.equal(parsed.origin, "https://console.cloud.google.com");
    assert.equal(parsed.pathname, "/");
    assert.equal(parsed.searchParams.has("project"), false);
    assert.equal(parsed.searchParams.get("authuser"), "user@example.com");
    assert.ok(url.includes("user%40example.com"));
  });

  it("encodes both project and authuser safely against parameter injection", () => {
    const url = buildCloudConsoleUrl(
      "proj&authuser=evil@bad.com",
      "dev+ops@example.com",
    );
    const parsed = new URL(url);
    assert.equal(
      parsed.searchParams.get("project"),
      "proj&authuser=evil@bad.com",
    );
    assert.equal(parsed.searchParams.get("authuser"), "dev+ops@example.com");
    assert.deepEqual([...parsed.searchParams.keys()], ["project", "authuser"]);
  });
});

function resolveMaxProjects(): number {
  const candidate: unknown = Reflect.get(typesModule, "MAX_PROJECTS");
  assert.equal(
    typeof candidate,
    "number",
    "MAX_PROJECTS must be exported from ../src/types.ts",
  );
  return candidate as number;
}

function resolveAssertValidGcpProjectId(): (value: unknown) => string {
  const candidate: unknown = Reflect.get(
    typesModule,
    "assertValidGcpProjectId",
  );
  assert.equal(
    typeof candidate,
    "function",
    "assertValidGcpProjectId must be exported from ../src/types.ts",
  );
  return candidate as (value: unknown) => string;
}

describe("MAX_PROJECTS", () => {
  it("exports MAX_PROJECTS as 512", () => {
    assert.equal(resolveMaxProjects(), 512);
  });
});

describe("assertValidGcpProjectId", () => {
  it("accepts valid standard, system, domain-scoped, and boundary-length project IDs", () => {
    const assertValidGcpProjectId = resolveAssertValidGcpProjectId();
    const valid = [
      "pmgraham-home-apps",
      "sola-scriptura-dev",
      "sys-18464943329703420732839419",
      "example.com:my-proj-1",
      "ab",
      `a${"b".repeat(61)}c`,
    ];

    for (const projectId of valid) {
      assert.equal(assertValidGcpProjectId(projectId), projectId);
    }
  });

  it("rejects non-strings, empty, whitespace-padded, and out-of-range lengths with ValidationError", () => {
    const assertValidGcpProjectId = resolveAssertValidGcpProjectId();
    const invalid: unknown[] = [
      null,
      undefined,
      123,
      {},
      [],
      true,
      "",
      " ",
      "\t",
      " my-proj",
      "my-proj ",
      "my proj",
      "my-proj\n",
      "a",
      "1",
      "a".repeat(64),
    ];

    for (const value of invalid) {
      assert.throws(() => assertValidGcpProjectId(value), ValidationError);
    }
  });

  it("rejects uppercase, leading hyphen, path traversal, shell metacharacters, and NUL bytes", () => {
    const assertValidGcpProjectId = resolveAssertValidGcpProjectId();
    const invalid = [
      "My-Project",
      "MY-PROJ",
      "Example.com:proj",
      "-proj",
      "--flag",
      "--project=foo",
      "a..b",
      "../proj",
      "a/b",
      "a\\b",
      ";rm",
      "proj;rm",
      "$(whoami)",
      "`id`",
      "a|b",
      "a&b",
      "a$b",
      "my-proj\0",
      "a\0b",
    ];

    for (const value of invalid) {
      assert.throws(() => assertValidGcpProjectId(value), ValidationError);
    }
  });
});
