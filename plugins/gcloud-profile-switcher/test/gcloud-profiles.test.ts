import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as gcloudProfilesModule from "../src/gcloud-profiles.ts";
import {
  GcloudClient,
  buildBrowserEnvValue,
  createDefaultCommandRunner,
  evaluateProfileAuthStatus,
  parseGcloudAuthListJson,
  parseGcloudConfigurationsJson,
  type CommandRunner,
  type GcloudOAuthOptions,
} from "../src/gcloud-profiles.ts";
import {
  DEFAULT_GCLOUD_TIMEOUT_MS,
  DEFAULT_OAUTH_TIMEOUT_MS,
  MAX_PROFILES,
  ValidationError,
} from "../src/types.ts";

interface CapturedCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: {
    readonly timeoutMs: number;
    readonly env?: NodeJS.ProcessEnv;
  };
}

interface StubCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
}

function createStubRunner(
  handler: (call: CapturedCall) => StubCommandResult | Promise<StubCommandResult>,
): { readonly runner: CommandRunner; readonly calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  const runner: CommandRunner = async (command, args, options) => {
    const call: CapturedCall = { command, args, options };
    calls.push(call);
    return handler(call);
  };
  return { runner, calls };
}

function okResult(stdout = ""): StubCommandResult {
  return { stdout, stderr: "", exitCode: 0, timedOut: false };
}

function makeOAuthOptions(
  overrides: Partial<GcloudOAuthOptions> = {},
): GcloudOAuthOptions {
  return {
    account: "alice@example.com",
    updateAdc: true,
    force: false,
    chromeBinaryPath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    chromeProfileDirectory: "Profile 1",
    chromeUserDataDir: "/Users/alice/Library/Application Support/Google/Chrome",
    chromeOpenerPath: "/opt/gcloud-switcher/bin/chrome-opener.mjs",
    nodeBinaryPath: "/usr/local/bin/node",
    ...overrides,
  };
}

describe("parseGcloudConfigurationsJson", () => {
  it("handles 0 profiles", () => {
    assert.deepEqual(parseGcloudConfigurationsJson("[]"), []);
  });

  it("parses a single complete profile", () => {
    const raw = JSON.stringify([
      {
        name: "work-prod",
        is_active: true,
        properties: {
          core: {
            account: "alice@example.com",
            project: "acme-prod-123",
          },
          compute: {
            region: "us-central1",
            zone: "us-central1-a",
          },
        },
      },
    ]);

    assert.deepEqual(parseGcloudConfigurationsJson(raw), [
      {
        name: "work-prod",
        isActive: true,
        account: "alice@example.com",
        project: "acme-prod-123",
        region: "us-central1",
        zone: "us-central1-a",
      },
    ]);
  });

  it("normalizes empty, whitespace, null, and missing property fields to null", () => {
    const raw = JSON.stringify([
      {
        name: "empty-fields",
        is_active: false,
        properties: {
          core: { account: "", project: "   " },
          compute: { region: "\t\n", zone: null },
        },
      },
      {
        name: "missing-props",
        is_active: false,
      },
      {
        name: "partial-props",
        is_active: false,
        properties: { core: {} },
      },
    ]);

    const parsed = parseGcloudConfigurationsJson(raw);
    assert.deepEqual(parsed, [
      {
        name: "empty-fields",
        isActive: false,
        account: null,
        project: null,
        region: null,
        zone: null,
      },
      {
        name: "missing-props",
        isActive: false,
        account: null,
        project: null,
        region: null,
        zone: null,
      },
      {
        name: "partial-props",
        isActive: false,
        account: null,
        project: null,
        region: null,
        zone: null,
      },
    ]);
  });

  it("sorts deterministically with active profile first, then alphabetically by name", () => {
    const raw = JSON.stringify([
      { name: "zeta", is_active: false },
      { name: "alpha", is_active: false },
      { name: "staging", is_active: true },
      { name: "beta", is_active: false },
    ]);

    const names = parseGcloudConfigurationsJson(raw).map((p) => p.name);
    assert.deepEqual(names, ["staging", "alpha", "beta", "zeta"]);
  });

  it("enforces MAX_PROFILES boundary (accepts MAX_PROFILES, rejects MAX_PROFILES + 1)", () => {
    const atLimit = Array.from({ length: MAX_PROFILES }, (_, i) => ({
      name: `p-${i}`,
      is_active: i === 0,
    }));
    const parsed = parseGcloudConfigurationsJson(JSON.stringify(atLimit));
    assert.equal(parsed.length, MAX_PROFILES);

    const overLimit = [
      ...atLimit,
      { name: `p-${MAX_PROFILES}`, is_active: false },
    ];
    assert.throws(
      () => parseGcloudConfigurationsJson(JSON.stringify(overLimit)),
      ValidationError,
    );
  });

  it("rejects invalid JSON, non-array roots, non-object elements, and invalid profile names", () => {
    const invalidInputs = [
      "",
      "{not json",
      "{}",
      "null",
      "42",
      '"default"',
      "true",
      "[null]",
      '["default"]',
      JSON.stringify([{ is_active: true }]),
      JSON.stringify([{ name: "", is_active: false }]),
      JSON.stringify([{ name: "Prod", is_active: false }]),
      JSON.stringify([{ name: "--flag", is_active: false }]),
      JSON.stringify([{ name: "../escape", is_active: false }]),
      JSON.stringify([{ name: "bad;cmd", is_active: false }]),
    ];

    for (const raw of invalidInputs) {
      assert.throws(
        () => parseGcloudConfigurationsJson(raw),
        ValidationError,
        `expected ValidationError for input: ${raw}`,
      );
    }
  });
});

describe("parseGcloudAuthListJson", () => {
  it("handles 0, 1, and N accounts with ACTIVE and non-ACTIVE statuses", () => {
    assert.deepEqual(parseGcloudAuthListJson("[]"), []);

    const one = JSON.stringify([
      { account: "alice@example.com", status: "ACTIVE" },
    ]);
    assert.deepEqual(parseGcloudAuthListJson(one), [
      { account: "alice@example.com", isActive: true },
    ]);

    const many = JSON.stringify([
      { account: "alice@example.com", status: "ACTIVE" },
      { account: "bob@example.com", status: "" },
      { account: "carol@example.com", status: "INACTIVE" },
      { account: "dave@example.com" },
    ]);
    assert.deepEqual(parseGcloudAuthListJson(many), [
      { account: "alice@example.com", isActive: true },
      { account: "bob@example.com", isActive: false },
      { account: "carol@example.com", isActive: false },
      { account: "dave@example.com", isActive: false },
    ]);
  });

  it("rejects invalid JSON, non-array roots, non-object items, and missing/empty accounts", () => {
    const invalidInputs = [
      "",
      "{broken",
      "{}",
      "null",
      "123",
      '"alice@example.com"',
      "[null]",
      '["alice@example.com"]',
      JSON.stringify([{ status: "ACTIVE" }]),
      JSON.stringify([{ account: "", status: "ACTIVE" }]),
      JSON.stringify([{ account: "   ", status: "ACTIVE" }]),
      JSON.stringify([{ account: 123, status: "ACTIVE" }]),
    ];

    for (const raw of invalidInputs) {
      assert.throws(
        () => parseGcloudAuthListJson(raw),
        ValidationError,
        `expected ValidationError for input: ${raw}`,
      );
    }
  });
});

describe("evaluateProfileAuthStatus", () => {
  it("returns needs_login(no_account) when account is null", () => {
    const status = evaluateProfileAuthStatus({
      account: null,
      credentialedAccounts: new Set(["alice@example.com"]),
      accessTokenValid: true,
      adcValid: true,
      requireAdc: true,
      lastAdcAccount: "alice@example.com",
    });

    assert.deepEqual(status, {
      kind: "needs_login",
      reason: "no_account",
      account: null,
    });
  });

  it("returns needs_login(account_not_logged_in) when account is absent from credentialedAccounts", () => {
    const status = evaluateProfileAuthStatus({
      account: "alice@example.com",
      credentialedAccounts: new Set(["bob@example.com"]),
      accessTokenValid: false,
      adcValid: false,
      requireAdc: true,
      lastAdcAccount: null,
    });

    assert.deepEqual(status, {
      kind: "needs_login",
      reason: "account_not_logged_in",
      account: "alice@example.com",
    });
  });

  it("matches credentialedAccounts case-insensitively", () => {
    const status = evaluateProfileAuthStatus({
      account: "Alice@Example.COM",
      credentialedAccounts: new Set(["alice@example.com"]),
      accessTokenValid: true,
      adcValid: true,
      requireAdc: true,
      lastAdcAccount: "ALICE@example.com",
    });

    assert.deepEqual(status, {
      kind: "valid",
      account: "Alice@Example.COM",
      adcValid: true,
    });
  });

  it("returns needs_login(token_expired) when accessTokenValid is false", () => {
    const status = evaluateProfileAuthStatus({
      account: "alice@example.com",
      credentialedAccounts: new Set(["alice@example.com"]),
      accessTokenValid: false,
      adcValid: false,
      requireAdc: true,
      lastAdcAccount: "other@example.com",
    });

    assert.deepEqual(status, {
      kind: "needs_login",
      reason: "token_expired",
      account: "alice@example.com",
    });
  });

  it("returns needs_login(adc_missing_or_expired) when requireAdc is true and adcValid is false", () => {
    const status = evaluateProfileAuthStatus({
      account: "alice@example.com",
      credentialedAccounts: new Set(["alice@example.com"]),
      accessTokenValid: true,
      adcValid: false,
      requireAdc: true,
      lastAdcAccount: "alice@example.com",
    });

    assert.deepEqual(status, {
      kind: "needs_login",
      reason: "adc_missing_or_expired",
      account: "alice@example.com",
    });
  });

  it("returns needs_login(adc_missing_or_expired) when requireAdc is true and lastAdcAccount differs", () => {
    const status = evaluateProfileAuthStatus({
      account: "alice@example.com",
      credentialedAccounts: new Set(["alice@example.com"]),
      accessTokenValid: true,
      adcValid: true,
      requireAdc: true,
      lastAdcAccount: "bob@example.com",
    });

    assert.deepEqual(status, {
      kind: "needs_login",
      reason: "adc_missing_or_expired",
      account: "alice@example.com",
    });
  });

  it("ignores ADC status and lastAdcAccount mismatch when requireAdc is false", () => {
    const status = evaluateProfileAuthStatus({
      account: "alice@example.com",
      credentialedAccounts: new Set(["alice@example.com"]),
      accessTokenValid: true,
      adcValid: false,
      requireAdc: false,
      lastAdcAccount: "bob@example.com",
    });

    assert.deepEqual(status, {
      kind: "valid",
      account: "alice@example.com",
      adcValid: false,
    });
  });

  it("returns unknown when accessTokenValid is null and no login condition triggers", () => {
    const status = evaluateProfileAuthStatus({
      account: "alice@example.com",
      credentialedAccounts: new Set(["alice@example.com"]),
      accessTokenValid: null,
      adcValid: true,
      requireAdc: true,
      lastAdcAccount: null,
    });

    assert.equal(status.kind, "unknown");
    assert.ok(status.detail.length > 0);
  });

  it("checks ADC failure before falling through to unknown when accessTokenValid is null", () => {
    const status = evaluateProfileAuthStatus({
      account: "alice@example.com",
      credentialedAccounts: new Set(["alice@example.com"]),
      accessTokenValid: null,
      adcValid: false,
      requireAdc: true,
      lastAdcAccount: null,
    });

    assert.deepEqual(status, {
      kind: "needs_login",
      reason: "adc_missing_or_expired",
      account: "alice@example.com",
    });
  });
});

function resolveGetDefaultGcloudBinary(): (platform?: NodeJS.Platform) => string {
  const candidate: unknown = Reflect.get(
    gcloudProfilesModule,
    "getDefaultGcloudBinary",
  );
  assert.equal(
    typeof candidate,
    "function",
    "getDefaultGcloudBinary must be exported from ../src/gcloud-profiles.ts",
  );
  return candidate as (platform?: NodeJS.Platform) => string;
}

describe("getDefaultGcloudBinary", () => {
  it('returns "gcloud.cmd" on win32 and "gcloud" on darwin and linux', () => {
    const getDefaultGcloudBinary = resolveGetDefaultGcloudBinary();
    assert.equal(getDefaultGcloudBinary("win32"), "gcloud.cmd");
    assert.equal(getDefaultGcloudBinary("darwin"), "gcloud");
    assert.equal(getDefaultGcloudBinary("linux"), "gcloud");
  });

  it("defaults to process.platform when platform argument is omitted", () => {
    const getDefaultGcloudBinary = resolveGetDefaultGcloudBinary();
    const expected = process.platform === "win32" ? "gcloud.cmd" : "gcloud";
    assert.equal(getDefaultGcloudBinary(), expected);
  });
});

describe("buildBrowserEnvValue", () => {
  it("quotes node and chrome opener paths and appends %s, including paths with spaces", () => {
    assert.equal(
      buildBrowserEnvValue("/usr/local/bin/node", "/opt/plugin/bin/chrome-opener.mjs"),
      '"/usr/local/bin/node" "/opt/plugin/bin/chrome-opener.mjs" %s',
    );
    assert.equal(
      buildBrowserEnvValue(
        "/Users/Jane Doe/bin/node",
        "/Users/Jane Doe/My Plugins/chrome-opener.mjs",
      ),
      '"/Users/Jane Doe/bin/node" "/Users/Jane Doe/My Plugins/chrome-opener.mjs" %s',
    );
  });

  it("normalizes Windows backslashes to forward slashes for Python shlex compatibility", () => {
    assert.equal(
      buildBrowserEnvValue(
        "C:\\Program Files\\nodejs\\node.exe",
        "C:\\Users\\dev\\.gemini\\config\\plugins\\gcloud-profile-switcher\\bin\\chrome-opener.mjs",
      ),
      '"C:/Program Files/nodejs/node.exe" "C:/Users/dev/.gemini/config/plugins/gcloud-profile-switcher/bin/chrome-opener.mjs" %s',
    );
    assert.equal(
      buildBrowserEnvValue(
        "C:\\Program Files/nodejs\\node.exe",
        "D:\\plugins\\gcloud-profile-switcher/bin\\chrome-opener.mjs",
      ),
      '"C:/Program Files/nodejs/node.exe" "D:/plugins/gcloud-profile-switcher/bin/chrome-opener.mjs" %s',
    );
  });

  it("rejects empty, whitespace, NUL, quote, and newline inputs with ValidationError", () => {
    const badValues = [
      "",
      "   ",
      "/bin/node\0evil",
      '/bin/"node"',
      "/bin/node\nid",
      "/bin/node\rid",
    ];

    for (const bad of badValues) {
      assert.throws(
        () => buildBrowserEnvValue(bad, "/opt/chrome-opener.mjs"),
        ValidationError,
      );
      assert.throws(
        () => buildBrowserEnvValue("/usr/bin/node", bad),
        ValidationError,
      );
    }
  });
});

describe("createDefaultCommandRunner", () => {
  it("captures stdout, stderr, and exitCode 0 on success", async () => {
    const runner = createDefaultCommandRunner();
    const res = await runner(
      process.execPath,
      ["-e", "process.stdout.write('ok-out'); process.stderr.write('ok-err');"],
      { timeoutMs: 5_000 },
    );

    assert.equal(res.exitCode, 0);
    assert.equal(res.timedOut, false);
    assert.equal(res.stdout, "ok-out");
    assert.equal(res.stderr, "ok-err");
  });

  it("captures non-zero exit code and stderr without swallowing failure", async () => {
    const runner = createDefaultCommandRunner();
    const res = await runner(
      process.execPath,
      ["-e", "process.stderr.write('boom'); process.exit(3);"],
      { timeoutMs: 5_000 },
    );

    assert.equal(res.exitCode, 3);
    assert.equal(res.timedOut, false);
    assert.equal(res.stderr, "boom");
  });

  it("passes custom env variables to child processes", async () => {
    const runner = createDefaultCommandRunner();
    const res = await runner(
      process.execPath,
      ["-e", "process.stdout.write(process.env.GCLOUD_TEST_MARKER ?? '');"],
      {
        timeoutMs: 5_000,
        env: { ...process.env, GCLOUD_TEST_MARKER: "present-42" },
      },
    );

    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout, "present-42");
  });

  it("enforces timeoutMs and marks timedOut true", async () => {
    const runner = createDefaultCommandRunner();
    const res = await runner(
      process.execPath,
      ["-e", "setTimeout(() => {}, 10_000);"],
      { timeoutMs: 150 },
    );

    assert.equal(res.timedOut, true);
  });

  it("rejects loudly when binary does not exist (ENOENT)", async () => {
    const runner = createDefaultCommandRunner();
    await assert.rejects(
      () =>
        runner("/nonexistent/binary/gcloud-does-not-exist-xyz", [], {
          timeoutMs: 5_000,
        }),
      Error,
    );
  });
});

describe("GcloudClient constructor validation", () => {
  it("rejects invalid gcloudBinary and non-positive/non-finite timeouts", () => {
    assert.throws(() => new GcloudClient({ gcloudBinary: "" }), ValidationError);
    assert.throws(() => new GcloudClient({ gcloudBinary: "   " }), ValidationError);
    assert.throws(
      () => new GcloudClient({ gcloudBinary: "/bin/gcloud\0" }),
      ValidationError,
    );
    assert.throws(() => new GcloudClient({ commandTimeoutMs: 0 }), ValidationError);
    assert.throws(() => new GcloudClient({ commandTimeoutMs: -5 }), ValidationError);
    assert.throws(() => new GcloudClient({ commandTimeoutMs: Number.NaN }), ValidationError);
    assert.throws(
      () => new GcloudClient({ commandTimeoutMs: Number.POSITIVE_INFINITY }),
      ValidationError,
    );
    assert.throws(() => new GcloudClient({ oauthTimeoutMs: 0 }), ValidationError);
    assert.throws(() => new GcloudClient({ oauthTimeoutMs: -1 }), ValidationError);
    assert.throws(() => new GcloudClient({ oauthTimeoutMs: Number.NaN }), ValidationError);
  });
});

describe("GcloudClient.listProfiles", () => {
  it("invokes exact gcloud configurations list args and parses sorted profiles", async () => {
    const stdout = JSON.stringify([
      { name: "work", is_active: false, properties: { core: { account: "w@e.com" } } },
      { name: "default", is_active: true, properties: { core: { account: "d@e.com" } } },
    ]);
    const { runner, calls } = createStubRunner(() => okResult(stdout));
    const client = new GcloudClient({ gcloudBinary: "/opt/gcloud", runner });

    const profiles = await client.listProfiles();
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call);
    assert.equal(call.command, "/opt/gcloud");
    assert.deepEqual(call.args, [
      "config",
      "configurations",
      "list",
      "--format=json(name,is_active,properties.core.account,properties.core.project,properties.compute.region,properties.compute.zone)",
    ]);
    assert.equal(call.options.timeoutMs, DEFAULT_GCLOUD_TIMEOUT_MS);
    assert.deepEqual(
      profiles.map((p) => p.name),
      ["default", "work"],
    );
  });

  it("fails loud on non-zero exit, timeout, or invalid JSON output", async () => {
    const nonZero = new GcloudClient({
      runner: createStubRunner(() => ({
        stdout: "",
        stderr: "gcloud crashed",
        exitCode: 1,
        timedOut: false,
      })).runner,
    });
    await assert.rejects(() => nonZero.listProfiles(), Error);

    const timedOut = new GcloudClient({
      runner: createStubRunner(() => ({
        stdout: "",
        stderr: "",
        exitCode: null,
        timedOut: true,
      })).runner,
    });
    await assert.rejects(() => timedOut.listProfiles(), Error);

    const badJson = new GcloudClient({
      runner: createStubRunner(() => okResult("not-json")).runner,
    });
    await assert.rejects(() => badJson.listProfiles(), ValidationError);
  });
});

describe("GcloudClient.listAuthAccounts", () => {
  it("invokes gcloud auth list --format=json and parses accounts", async () => {
    const stdout = JSON.stringify([
      { account: "alice@example.com", status: "ACTIVE" },
      { account: "bob@example.com", status: "" },
    ]);
    const { runner, calls } = createStubRunner(() => okResult(stdout));
    const client = new GcloudClient({ runner, commandTimeoutMs: 7_500 });

    const accounts = await client.listAuthAccounts();
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call);
    assert.equal(call.command, "gcloud");
    assert.deepEqual(call.args, ["auth", "list", "--format=json"]);
    assert.equal(call.options.timeoutMs, 7_500);
    assert.deepEqual(accounts, [
      { account: "alice@example.com", isActive: true },
      { account: "bob@example.com", isActive: false },
    ]);
  });

  it("fails loud on non-zero exit and timeout", async () => {
    const failed = new GcloudClient({
      runner: createStubRunner(() => ({
        stdout: "",
        stderr: "auth list error",
        exitCode: 2,
        timedOut: false,
      })).runner,
    });
    await assert.rejects(() => failed.listAuthAccounts(), Error);

    const timedOut = new GcloudClient({
      runner: createStubRunner(() => ({
        stdout: "",
        stderr: "",
        exitCode: null,
        timedOut: true,
      })).runner,
    });
    await assert.rejects(() => timedOut.listAuthAccounts(), Error);
  });
});

describe("GcloudClient.activateProfile", () => {
  it("validates profileName before invoking gcloud", async () => {
    const { runner, calls } = createStubRunner(() => okResult());
    const client = new GcloudClient({ runner });

    const invalid = ["", "Prod", "--configuration=x", "../escape", "a;rm"];
    for (const badName of invalid) {
      await assert.rejects(
        () => client.activateProfile(badName),
        ValidationError,
      );
    }
    assert.equal(calls.length, 0);
  });

  it("invokes gcloud config configurations activate <name> and fails loud on error/timeout", async () => {
    const { runner, calls } = createStubRunner(() => okResult());
    const client = new GcloudClient({ runner, commandTimeoutMs: 4_000 });

    await client.activateProfile("work-prod");
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call);
    assert.deepEqual(call.args, ["config", "configurations", "activate", "work-prod"]);
    assert.equal(call.options.timeoutMs, 4_000);

    const failing = new GcloudClient({
      runner: createStubRunner(() => ({
        stdout: "",
        stderr: "configuration does not exist",
        exitCode: 1,
        timedOut: false,
      })).runner,
    });
    await assert.rejects(() => failing.activateProfile("work-prod"), Error);

    const timedOut = new GcloudClient({
      runner: createStubRunner(() => ({
        stdout: "",
        stderr: "",
        exitCode: null,
        timedOut: true,
      })).runner,
    });
    await assert.rejects(() => timedOut.activateProfile("work-prod"), Error);
  });
});

describe("GcloudClient.checkAccessTokenValid", () => {
  it("rejects empty, whitespace, flag-like, NUL, and newline accounts with ValidationError", async () => {
    const { runner, calls } = createStubRunner(() => okResult("ya29.token\n"));
    const client = new GcloudClient({ runner });

    const invalidAccounts = [
      "",
      "   ",
      "-flag",
      "--account=evil@example.com",
      "alice@example.com --extra",
      "alice@example.com\n",
      "alice@example.com\0",
    ];
    for (const bad of invalidAccounts) {
      await assert.rejects(
        () => client.checkAccessTokenValid(bad),
        ValidationError,
      );
    }
    assert.equal(calls.length, 0);
  });

  it("returns true iff exit 0 and non-empty stdout, and false on empty stdout, non-zero exit, or timeout", async () => {
    const { runner, calls } = createStubRunner(() => okResult("ya29.valid-token\n"));
    const client = new GcloudClient({ runner });

    assert.equal(await client.checkAccessTokenValid("alice@example.com"), true);
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call);
    assert.deepEqual(call.args, [
      "auth",
      "print-access-token",
      "--account=alice@example.com",
    ]);

    const emptyClient = new GcloudClient({
      runner: createStubRunner(() => okResult("   \n")).runner,
    });
    assert.equal(await emptyClient.checkAccessTokenValid("alice@example.com"), false);

    const nonZeroClient = new GcloudClient({
      runner: createStubRunner(() => ({
        stdout: "",
        stderr: "Reauthentication failed",
        exitCode: 1,
        timedOut: false,
      })).runner,
    });
    assert.equal(await nonZeroClient.checkAccessTokenValid("alice@example.com"), false);

    const timeoutClient = new GcloudClient({
      runner: createStubRunner(() => ({
        stdout: "ya29.partial",
        stderr: "",
        exitCode: null,
        timedOut: true,
      })).runner,
    });
    assert.equal(await timeoutClient.checkAccessTokenValid("alice@example.com"), false);
  });
});

describe("GcloudClient.checkAdcValid", () => {
  it("invokes application-default print-access-token and returns true iff exit 0 and non-empty stdout", async () => {
    const { runner, calls } = createStubRunner(() => okResult("ya29.adc-token\n"));
    const client = new GcloudClient({ runner });

    assert.equal(await client.checkAdcValid(), true);
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call);
    assert.deepEqual(call.args, [
      "auth",
      "application-default",
      "print-access-token",
    ]);

    const emptyClient = new GcloudClient({
      runner: createStubRunner(() => okResult("")).runner,
    });
    assert.equal(await emptyClient.checkAdcValid(), false);

    const nonZeroClient = new GcloudClient({
      runner: createStubRunner(() => ({
        stdout: "",
        stderr: "ADC not found",
        exitCode: 1,
        timedOut: false,
      })).runner,
    });
    assert.equal(await nonZeroClient.checkAdcValid(), false);

    const timeoutClient = new GcloudClient({
      runner: createStubRunner(() => ({
        stdout: "",
        stderr: "",
        exitCode: null,
        timedOut: true,
      })).runner,
    });
    assert.equal(await timeoutClient.checkAdcValid(), false);
  });
});

describe("GcloudClient.runOAuthLogin", () => {
  it("invokes gcloud auth login with account, flags, Chrome env vars, and oauthTimeoutMs", async () => {
    const { runner, calls } = createStubRunner(() => okResult());
    const client = new GcloudClient({ runner, oauthTimeoutMs: 90_000 });
    const options = makeOAuthOptions({
      account: "alice@example.com",
      updateAdc: true,
      force: true,
    });

    const outcome = await client.runOAuthLogin(options);
    assert.deepEqual(outcome, { adcUpdated: true });

    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call);
    assert.equal(call.command, "gcloud");
    assert.deepEqual(call.args, [
      "auth",
      "login",
      "alice@example.com",
      "--update-adc",
      "--force",
    ]);
    assert.equal(call.options.timeoutMs, 90_000);
    assert.ok(call.options.env);
    assert.equal(
      call.options.env["BROWSER"],
      buildBrowserEnvValue("/usr/local/bin/node", "/opt/gcloud-switcher/bin/chrome-opener.mjs"),
    );
    assert.equal(call.options.env["GCLOUD_CHROME_BINARY"], options.chromeBinaryPath);
    assert.equal(call.options.env["GCLOUD_CHROME_PROFILE_DIR"], "Profile 1");
    assert.equal(
      call.options.env["GCLOUD_CHROME_USER_DATA_DIR"],
      options.chromeUserDataDir,
    );
  });

  it("omits optional account and flags when disabled and defaults oauthTimeoutMs", async () => {
    const { runner, calls } = createStubRunner(() => okResult());
    const client = new GcloudClient({ runner });
    const options = makeOAuthOptions({
      account: null,
      updateAdc: false,
      force: false,
      chromeUserDataDir: null,
    });

    const outcome = await client.runOAuthLogin(options);
    assert.deepEqual(outcome, { adcUpdated: false });

    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call);
    assert.deepEqual(call.args, ["auth", "login"]);
    assert.equal(call.options.timeoutMs, DEFAULT_OAUTH_TIMEOUT_MS);
    assert.ok(call.options.env);
    const userDataEnv = call.options.env["GCLOUD_CHROME_USER_DATA_DIR"];
    assert.ok(userDataEnv === undefined || userDataEnv === "");
  });

  it("validates Chrome binary, profile directory, opener path, and account before invoking runner", async () => {
    const { runner, calls } = createStubRunner(() => okResult());
    const client = new GcloudClient({ runner });

    const invalidCases: GcloudOAuthOptions[] = [
      makeOAuthOptions({ chromeBinaryPath: "" }),
      makeOAuthOptions({ chromeBinaryPath: "   " }),
      makeOAuthOptions({ chromeBinaryPath: "/bin/chrome\0bad" }),
      makeOAuthOptions({ chromeProfileDirectory: "" }),
      makeOAuthOptions({ chromeProfileDirectory: "../escape" }),
      makeOAuthOptions({ chromeProfileDirectory: " Profile 1" }),
      makeOAuthOptions({ chromeOpenerPath: "" }),
      makeOAuthOptions({ chromeOpenerPath: '/opt/"opener".mjs' }),
      makeOAuthOptions({ chromeOpenerPath: "/opt/opener\n.mjs" }),
      makeOAuthOptions({ nodeBinaryPath: "/bin/node\0" }),
      makeOAuthOptions({ chromeUserDataDir: "/tmp/chrome\0dir" }),
      makeOAuthOptions({ account: "--force" }),
      makeOAuthOptions({ account: "alice@example.com --extra" }),
    ];

    for (const badOptions of invalidCases) {
      await assert.rejects(
        () => client.runOAuthLogin(badOptions),
        ValidationError,
      );
    }
    assert.equal(calls.length, 0);
  });

  it("throws explicit error on non-zero exit or OAuth timeout", async () => {
    const failed = new GcloudClient({
      runner: createStubRunner(() => ({
        stdout: "",
        stderr: "OAuth consent cancelled",
        exitCode: 1,
        timedOut: false,
      })).runner,
    });
    await assert.rejects(
      () => failed.runOAuthLogin(makeOAuthOptions()),
      Error,
    );

    const timedOut = new GcloudClient({
      runner: createStubRunner(() => ({
        stdout: "",
        stderr: "",
        exitCode: null,
        timedOut: true,
      })).runner,
    });
    await assert.rejects(
      () => timedOut.runOAuthLogin(makeOAuthOptions()),
      Error,
    );
  });
});

interface GcloudProjectContract {
  readonly projectId: string;
  readonly name: string;
  readonly isSystemProject: boolean;
}

const EXPECTED_MAX_PROJECTS = 512;

function resolveParseGcloudProjectsJson(): (
  rawJson: string,
) => readonly GcloudProjectContract[] {
  const candidate: unknown = Reflect.get(
    gcloudProfilesModule,
    "parseGcloudProjectsJson",
  );
  assert.equal(
    typeof candidate,
    "function",
    "parseGcloudProjectsJson must be exported from ../src/gcloud-profiles.ts",
  );
  return candidate as (rawJson: string) => readonly GcloudProjectContract[];
}

function resolveListProjects(
  client: GcloudClient,
): (account?: string | null) => Promise<readonly GcloudProjectContract[]> {
  const candidate: unknown = Reflect.get(client, "listProjects");
  assert.equal(
    typeof candidate,
    "function",
    "GcloudClient.listProjects must be a method on GcloudClient",
  );
  return (
    candidate as (
      account?: string | null,
    ) => Promise<readonly GcloudProjectContract[]>
  ).bind(client);
}

function resolveSetProject(
  client: GcloudClient,
): (projectId: string) => Promise<void> {
  const candidate: unknown = Reflect.get(client, "setProject");
  assert.equal(
    typeof candidate,
    "function",
    "GcloudClient.setProject must be a method on GcloudClient",
  );
  return (candidate as (projectId: string) => Promise<void>).bind(client);
}

describe("parseGcloudProjectsJson", () => {
  it("handles 0 projects and parses ACTIVE or omitted lifecycleState entries", () => {
    const parseGcloudProjectsJson = resolveParseGcloudProjectsJson();
    assert.deepEqual(parseGcloudProjectsJson("[]"), []);

    const raw = JSON.stringify([
      {
        projectId: "pmgraham-home-apps",
        name: "Home Apps",
        lifecycleState: "ACTIVE",
      },
      {
        projectId: "sys-18464943329703420732839419",
        name: "Apps Script",
        lifecycleState: "ACTIVE",
      },
      {
        projectId: "my-sys-app",
        name: "My Sys App",
      },
    ]);

    assert.deepEqual(parseGcloudProjectsJson(raw), [
      {
        projectId: "my-sys-app",
        name: "My Sys App",
        isSystemProject: false,
      },
      {
        projectId: "pmgraham-home-apps",
        name: "Home Apps",
        isSystemProject: false,
      },
      {
        projectId: "sys-18464943329703420732839419",
        name: "Apps Script",
        isSystemProject: true,
      },
    ]);
  });

  it("filters out non-ACTIVE projects such as DELETE_REQUESTED", () => {
    const parseGcloudProjectsJson = resolveParseGcloudProjectsJson();
    const raw = JSON.stringify([
      {
        projectId: "active-proj",
        name: "Active Project",
        lifecycleState: "ACTIVE",
      },
      {
        projectId: "deleted-proj",
        name: "Deleted Project",
        lifecycleState: "DELETE_REQUESTED",
      },
      {
        projectId: "deleting-proj",
        name: "Deleting Project",
        lifecycleState: "DELETE_IN_PROGRESS",
      },
      {
        projectId: "unspecified-proj",
        name: "Unspecified",
        lifecycleState: "LIFECYCLE_STATE_UNSPECIFIED",
      },
      {
        projectId: "omitted-state-proj",
        name: "Omitted State",
      },
    ]);

    const parsed = parseGcloudProjectsJson(raw);
    assert.deepEqual(
      parsed.map((p) => p.projectId),
      ["active-proj", "omitted-state-proj"],
    );
  });

  it("deduplicates by projectId and sorts alphabetically by projectId", () => {
    const parseGcloudProjectsJson = resolveParseGcloudProjectsJson();
    const raw = JSON.stringify([
      { projectId: "zeta-proj", name: "Zeta", lifecycleState: "ACTIVE" },
      { projectId: "alpha-proj", name: "Alpha", lifecycleState: "ACTIVE" },
      { projectId: "sys-100", name: "System", lifecycleState: "ACTIVE" },
      { projectId: "alpha-proj", name: "Alpha Dup", lifecycleState: "ACTIVE" },
      { projectId: "beta-proj", name: "Beta", lifecycleState: "ACTIVE" },
    ]);

    const parsed = parseGcloudProjectsJson(raw);
    assert.deepEqual(
      parsed.map((p) => p.projectId),
      ["alpha-proj", "beta-proj", "sys-100", "zeta-proj"],
    );
    const sysEntry = parsed.find((p) => p.projectId === "sys-100");
    assert.ok(sysEntry);
    assert.equal(sysEntry.isSystemProject, true);
  });

  it("caps parsed projects at MAX_PROJECTS (512)", () => {
    const parseGcloudProjectsJson = resolveParseGcloudProjectsJson();
    const total = EXPECTED_MAX_PROJECTS + 25;
    const rawEntries = Array.from({ length: total }, (_, idx) => ({
      projectId: `proj-${String(idx).padStart(4, "0")}`,
      name: `Project ${idx}`,
      lifecycleState: "ACTIVE",
    }));

    const parsed = parseGcloudProjectsJson(JSON.stringify(rawEntries));
    assert.equal(parsed.length, EXPECTED_MAX_PROJECTS);
    assert.equal(new Set(parsed.map((p) => p.projectId)).size, EXPECTED_MAX_PROJECTS);
    for (let i = 1; i < parsed.length; i += 1) {
      const prev = parsed[i - 1];
      const curr = parsed[i];
      assert.ok(prev && curr);
      assert.ok(prev.projectId < curr.projectId);
    }
  });

  it("rejects invalid JSON and non-array roots with ValidationError", () => {
    const parseGcloudProjectsJson = resolveParseGcloudProjectsJson();
    const invalidInputs = [
      "",
      "{broken",
      "{}",
      "null",
      "42",
      '"proj"',
      "true",
    ];

    for (const raw of invalidInputs) {
      assert.throws(
        () => parseGcloudProjectsJson(raw),
        ValidationError,
        `expected ValidationError for input: ${raw}`,
      );
    }
  });
});

describe("GcloudClient.listProjects", () => {
  it("invokes gcloud projects list without --account when account is omitted, null, or empty", async () => {
    const stdout = JSON.stringify([
      {
        projectId: "sola-scriptura-dev",
        name: "Sola Scriptura Dev",
        lifecycleState: "ACTIVE",
      },
    ]);
    const { runner, calls } = createStubRunner(() => okResult(stdout));
    const client = new GcloudClient({
      gcloudBinary: "/opt/gcloud",
      runner,
      commandTimeoutMs: 6_000,
    });
    const listProjects = resolveListProjects(client);

    const fromOmitted = await listProjects();
    const fromNull = await listProjects(null);
    const fromEmpty = await listProjects("");

    assert.equal(calls.length, 3);
    for (const call of calls) {
      assert.equal(call.command, "/opt/gcloud");
      assert.deepEqual(call.args, [
        "projects",
        "list",
        "--format=json(projectId,name,lifecycleState)",
      ]);
      assert.equal(call.options.timeoutMs, 6_000);
    }
    const expected = [
      {
        projectId: "sola-scriptura-dev",
        name: "Sola Scriptura Dev",
        isSystemProject: false,
      },
    ];
    assert.deepEqual(fromOmitted, expected);
    assert.deepEqual(fromNull, expected);
    assert.deepEqual(fromEmpty, expected);
  });

  it("passes --account=<account> when account is provided", async () => {
    const stdout = JSON.stringify([
      {
        projectId: "pmgraham-home-apps",
        name: "Home Apps",
        lifecycleState: "ACTIVE",
      },
    ]);
    const { runner, calls } = createStubRunner(() => okResult(stdout));
    const client = new GcloudClient({ runner });
    const listProjects = resolveListProjects(client);

    const projects = await listProjects("alice@example.com");
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call);
    assert.deepEqual(call.args, [
      "projects",
      "list",
      "--format=json(projectId,name,lifecycleState)",
      "--account=alice@example.com",
    ]);
    assert.equal(projects.length, 1);
  });

  it("validates account when provided and rejects flag-like or malformed values", async () => {
    const { runner, calls } = createStubRunner(() => okResult("[]"));
    const client = new GcloudClient({ runner });
    const listProjects = resolveListProjects(client);

    const invalidAccounts = [
      "--evil",
      "-flag",
      "--account=evil@example.com",
      "alice@example.com --extra",
      "alice@example.com\n",
      "alice@example.com\0",
    ];
    for (const bad of invalidAccounts) {
      await assert.rejects(() => listProjects(bad), ValidationError);
    }
    assert.equal(calls.length, 0);
  });

  it("fails loud on non-zero exit, timeout, or invalid JSON output", async () => {
    const failed = new GcloudClient({
      runner: createStubRunner(() => ({
        stdout: "",
        stderr: "permission denied",
        exitCode: 1,
        timedOut: false,
      })).runner,
    });
    await assert.rejects(() => resolveListProjects(failed)(), Error);

    const timedOut = new GcloudClient({
      runner: createStubRunner(() => ({
        stdout: "",
        stderr: "",
        exitCode: null,
        timedOut: true,
      })).runner,
    });
    await assert.rejects(() => resolveListProjects(timedOut)(), Error);

    const badJson = new GcloudClient({
      runner: createStubRunner(() => okResult("not-json")).runner,
    });
    await assert.rejects(() => resolveListProjects(badJson)(), ValidationError);
  });
});

describe("GcloudClient.setProject", () => {
  it("validates projectId before invoking gcloud", async () => {
    const { runner, calls } = createStubRunner(() => okResult());
    const client = new GcloudClient({ runner });
    const setProject = resolveSetProject(client);

    const invalid = [
      "",
      "a",
      "My-Project",
      "--flag",
      "../evil",
      "a/b",
      "proj;rm",
      "proj\0",
      "a".repeat(64),
    ];
    for (const badId of invalid) {
      await assert.rejects(() => setProject(badId), ValidationError);
    }
    assert.equal(calls.length, 0);
  });

  it("invokes gcloud config set project <projectId> for valid IDs", async () => {
    const { runner, calls } = createStubRunner(() => okResult());
    const client = new GcloudClient({
      gcloudBinary: "/opt/gcloud",
      runner,
      commandTimeoutMs: 4_500,
    });
    const setProject = resolveSetProject(client);

    await setProject("pmgraham-home-apps");
    await setProject("example.com:my-proj-1");

    assert.equal(calls.length, 2);
    const first = calls[0];
    const second = calls[1];
    assert.ok(first && second);
    assert.equal(first.command, "/opt/gcloud");
    assert.deepEqual(first.args, ["config", "set", "project", "pmgraham-home-apps"]);
    assert.equal(first.options.timeoutMs, 4_500);
    assert.deepEqual(second.args, ["config", "set", "project", "example.com:my-proj-1"]);
  });

  it("fails loud on non-zero exit or timeout", async () => {
    const failed = new GcloudClient({
      runner: createStubRunner(() => ({
        stdout: "",
        stderr: "failed to update project",
        exitCode: 1,
        timedOut: false,
      })).runner,
    });
    await assert.rejects(
      () => resolveSetProject(failed)("pmgraham-home-apps"),
      Error,
    );

    const timedOut = new GcloudClient({
      runner: createStubRunner(() => ({
        stdout: "",
        stderr: "",
        exitCode: null,
        timedOut: true,
      })).runner,
    });
    await assert.rejects(
      () => resolveSetProject(timedOut)("pmgraham-home-apps"),
      Error,
    );
  });
});
