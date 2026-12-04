import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { ChromeDiscoveryResult } from "../src/chrome-profiles.ts";
import { ConfigStore } from "../src/config-store.ts";
import type {
  GcloudAuthAccount,
  GcloudOAuthLoginResult,
  GcloudOAuthOptions,
  GcloudProject,
} from "../src/gcloud-profiles.ts";
import {
  ProfileSwitcherOrchestrator,
  type ActivateProfileRequest,
  type OrchestratorDependencies,
} from "../src/orchestrator.ts";
import {
  ValidationError,
  buildCloudConsoleUrl,
  type ChromeProfile,
  type GcloudProfile,
  type GcpProject,
  type PluginSettingsPatch,
} from "../src/types.ts";

interface CapturedLaunchCall {
  readonly profileDirectory: string;
  readonly url: string | null | undefined;
  readonly userDataDir: string | null | undefined;
  readonly chromeBinaryPath: string | null | undefined;
}

interface HarnessOptions {
  readonly profiles?: readonly GcloudProfile[];
  readonly authAccounts?: readonly GcloudAuthAccount[];
  readonly tokenValidByAccount?: Readonly<Record<string, boolean>>;
  readonly adcValid?: boolean;
  readonly projectsByAccount?: Readonly<Record<string, readonly GcloudProject[]>>;
  readonly projectsError?: Error;
  readonly onListProjects?: (
    account?: string | null,
  ) => Promise<GcloudProject[]>;
  readonly chromeDiscovery?: ChromeDiscoveryResult;
  readonly resolvedChromeBinary?: string;
  readonly chromeOpenerPath?: string;
  readonly nodeBinaryPath?: string;
  readonly oauthError?: Error;
  readonly onOAuthLogin?: (
    options: GcloudOAuthOptions,
  ) => Promise<GcloudOAuthLoginResult>;
}

interface TestHarness {
  readonly orchestrator: ProfileSwitcherOrchestrator;
  readonly configStore: ConfigStore;
  readonly calls: {
    readonly activateProfile: string[];
    readonly listProjects: Array<string | null | undefined>;
    readonly setProject: string[];
    readonly checkAccessTokenValid: string[];
    readonly checkAdcValid: number[];
    readonly runOAuthLogin: GcloudOAuthOptions[];
    readonly discoverChrome: Array<{ readonly userDataDir?: string | null } | undefined>;
    readonly resolveChromeBinary: Array<string | null | undefined>;
    readonly launchChrome: CapturedLaunchCall[];
  };
}

const DEFAULT_OPENER_PATH = "/opt/gcloud-switcher/chrome-opener.mjs";
const DEFAULT_CHROME_BINARY =
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

async function makeTempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "gcloud-orchestrator-test-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeGcloudProfile(
  overrides: Partial<GcloudProfile> = {},
): GcloudProfile {
  return {
    name: "default",
    isActive: false,
    account: "alice@example.com",
    project: "acme-dev-1",
    region: "us-central1",
    zone: "us-central1-a",
    ...overrides,
  };
}

function makeChromeProfile(
  overrides: Partial<ChromeProfile> = {},
): ChromeProfile {
  return {
    directory: "Default",
    displayName: "Personal",
    email: "alice@example.com",
    gaiaName: "Alice Example",
    hostedDomain: "example.com",
    existsOnDisk: true,
    ...overrides,
  };
}

function makeReadableDiscovery(
  profiles: readonly ChromeProfile[] = [],
): ChromeDiscoveryResult {
  return {
    profiles,
    status: {
      readable: true,
      userDataDir: "/Users/test/Chrome",
      localStatePath: "/Users/test/Chrome/Local State",
      reason: null,
    },
  };
}

function makeUnreadableDiscovery(
  reason: string,
  profiles: readonly ChromeProfile[] = [],
): ChromeDiscoveryResult {
  return {
    profiles,
    status: {
      readable: false,
      userDataDir: "/Users/test/Chrome",
      localStatePath: "/Users/test/Chrome/Local State",
      reason,
    },
  };
}

function createFakeGcloudClient(
  options: HarnessOptions,
  calls: TestHarness["calls"],
): OrchestratorDependencies["gcloudClient"] {
  let profiles: GcloudProfile[] = [...(options.profiles ?? [])];
  const authAccounts: GcloudAuthAccount[] = [...(options.authAccounts ?? [])];
  const tokenValidity = new Map<string, boolean>(
    Object.entries(options.tokenValidByAccount ?? {}).map(([k, v]) => [
      k.toLowerCase(),
      v,
    ]),
  );
  const projectsByAccount = new Map<string, readonly GcloudProject[]>(
    Object.entries(options.projectsByAccount ?? {}).map(([k, v]) => [
      k.toLowerCase(),
      v,
    ]),
  );
  let adcValid = options.adcValid ?? true;

  return {
    listProfiles: async () => profiles.map((p) => ({ ...p })),
    listAuthAccounts: async () => authAccounts.map((a) => ({ ...a })),
    activateProfile: async (profileName: string) => {
      calls.activateProfile.push(profileName);
      profiles = profiles.map((p) => ({ ...p, isActive: p.name === profileName }));
    },
    listProjects: async (account?: string | null) => {
      calls.listProjects.push(account);
      if (options.projectsError !== undefined) {
        throw options.projectsError;
      }
      if (options.onListProjects !== undefined) {
        return options.onListProjects(account);
      }
      const key = (account ?? "").toLowerCase();
      return (projectsByAccount.get(key) ?? []).map((p) => ({ ...p }));
    },
    setProject: async (projectId: string) => {
      calls.setProject.push(projectId);
      profiles = profiles.map((p) =>
        p.isActive ? { ...p, project: projectId } : p,
      );
    },
    checkAccessTokenValid: async (account: string) => {
      calls.checkAccessTokenValid.push(account);
      return tokenValidity.get(account.toLowerCase()) ?? false;
    },
    checkAdcValid: async () => {
      calls.checkAdcValid.push(Date.now());
      return adcValid;
    },
    runOAuthLogin: async (oauthOptions: GcloudOAuthOptions) => {
      calls.runOAuthLogin.push(oauthOptions);
      if (options.oauthError !== undefined) {
        throw options.oauthError;
      }
      if (options.onOAuthLogin !== undefined) {
        return options.onOAuthLogin(oauthOptions);
      }
      if (oauthOptions.account !== null) {
        const lower = oauthOptions.account.toLowerCase();
        tokenValidity.set(lower, true);
        if (!authAccounts.some((a) => a.account.toLowerCase() === lower)) {
          authAccounts.push({ account: oauthOptions.account, isActive: true });
        }
      }
      if (oauthOptions.updateAdc) {
        adcValid = true;
      }
      return { adcUpdated: oauthOptions.updateAdc };
    },
  };
}

async function createHarness(
  t: TestContext,
  options: HarnessOptions = {},
): Promise<TestHarness> {
  const dataDir = await makeTempDir(t);
  const configStore = new ConfigStore(dataDir);
  const discovery = options.chromeDiscovery ?? makeReadableDiscovery();
  const resolvedBinary = options.resolvedChromeBinary ?? DEFAULT_CHROME_BINARY;

  const calls: TestHarness["calls"] = {
    activateProfile: [],
    listProjects: [],
    setProject: [],
    checkAccessTokenValid: [],
    checkAdcValid: [],
    runOAuthLogin: [],
    discoverChrome: [],
    resolveChromeBinary: [],
    launchChrome: [],
  };

  const deps: OrchestratorDependencies = {
    configStore,
    gcloudClient: createFakeGcloudClient(options, calls),
    discoverChrome: async (discoverOpts) => {
      calls.discoverChrome.push(discoverOpts);
      return discovery;
    },
    resolveChromeBinaryFn: (configuredPath) => {
      calls.resolveChromeBinary.push(configuredPath);
      return configuredPath ?? resolvedBinary;
    },
    launchChrome: async (launchOpts) => {
      calls.launchChrome.push({
        profileDirectory: launchOpts.profileDirectory,
        url: launchOpts.url,
        userDataDir: launchOpts.userDataDir,
        chromeBinaryPath: launchOpts.chromeBinaryPath,
      });
      return {
        binaryPath: launchOpts.chromeBinaryPath ?? resolvedBinary,
        profileDirectory: launchOpts.profileDirectory,
        args: [`--profile-directory=${launchOpts.profileDirectory}`],
        pid: 12345,
      };
    },
    chromeOpenerPath: options.chromeOpenerPath ?? DEFAULT_OPENER_PATH,
    ...(options.nodeBinaryPath !== undefined
      ? { nodeBinaryPath: options.nodeBinaryPath }
      : {}),
  };

  return {
    orchestrator: new ProfileSwitcherOrchestrator(deps),
    configStore,
    calls,
  };
}

describe("ProfileSwitcherOrchestrator constructor", () => {
  it("rejects empty, whitespace, NUL, and non-string chromeOpenerPath with ValidationError", async (t) => {
    const dataDir = await makeTempDir(t);
    const configStore = new ConfigStore(dataDir);
    const baseDeps: Omit<OrchestratorDependencies, "chromeOpenerPath"> = {
      configStore,
      gcloudClient: {
        listProfiles: async () => [],
        listAuthAccounts: async () => [],
        activateProfile: async () => undefined,
        listProjects: async () => [],
        setProject: async () => undefined,
        checkAccessTokenValid: async () => false,
        checkAdcValid: async () => false,
        runOAuthLogin: async () => ({ adcUpdated: false }),
      },
      discoverChrome: async () => makeReadableDiscovery(),
      resolveChromeBinaryFn: () => DEFAULT_CHROME_BINARY,
      launchChrome: async (opts) => ({
        binaryPath: DEFAULT_CHROME_BINARY,
        profileDirectory: opts.profileDirectory,
        args: [],
        pid: 1,
      }),
    };

    const invalidPaths: unknown[] = [
      "",
      "   ",
      "\t\n",
      "/tmp/opener\0bad.mjs",
      null,
      undefined,
      42,
      {},
    ];

    for (const candidate of invalidPaths) {
      assert.throws(
        () =>
          new ProfileSwitcherOrchestrator({
            ...baseDeps,
            chromeOpenerPath: candidate as string,
          }),
        ValidationError,
      );
    }
  });

  it("rejects null or non-object deps with ValidationError", () => {
    for (const candidate of [null, undefined, "bad", 123, []]) {
      assert.throws(
        () =>
          new ProfileSwitcherOrchestrator(
            candidate as unknown as OrchestratorDependencies,
          ),
        ValidationError,
      );
    }
  });
});

describe("ProfileSwitcherOrchestrator.getDashboardState", () => {
  it("handles 0 gcloud profiles and 0 Chrome profiles cleanly", async (t) => {
    const { orchestrator, calls } = await createHarness(t, {
      profiles: [],
      authAccounts: [],
      chromeDiscovery: makeReadableDiscovery([]),
    });

    const state = await orchestrator.getDashboardState();

    assert.deepEqual(state.profiles, []);
    assert.deepEqual(state.chromeProfiles, []);
    assert.equal(state.activeProfileName, null);
    assert.deepEqual(state.warnings, []);
    assert.equal(calls.checkAccessTokenValid.length, 0);
  });

  it("resolves Chrome profiles in precedence order: override > email_match > name_match > will_create", async (t) => {
    const chromeProfiles: ChromeProfile[] = [
      makeChromeProfile({
        directory: "Profile 1",
        displayName: "Work Mail",
        email: "alice@acme.com",
      }),
      makeChromeProfile({
        directory: "Profile 2",
        displayName: "staging",
        email: "other@acme.com",
      }),
      makeChromeProfile({
        directory: "Profile 9",
        displayName: "Pinned Override",
        email: "pinned@acme.com",
      }),
    ];

    const gcloudProfiles: GcloudProfile[] = [
      makeGcloudProfile({
        name: "override-prof",
        isActive: true,
        account: "alice@acme.com",
      }),
      makeGcloudProfile({
        name: "email-prof",
        isActive: false,
        account: "ALICE@ACME.COM",
      }),
      makeGcloudProfile({
        name: "staging",
        isActive: false,
        account: "nobody@acme.com",
      }),
      makeGcloudProfile({
        name: "brand-new",
        isActive: false,
        account: "new@acme.com",
      }),
    ];

    const harness = await createHarness(t, {
      profiles: gcloudProfiles,
      authAccounts: [{ account: "alice@acme.com", isActive: true }],
      tokenValidByAccount: { "alice@acme.com": true },
      adcValid: true,
      chromeDiscovery: makeReadableDiscovery(chromeProfiles),
    });
    await harness.configStore.setProfileMapping("override-prof", "Profile 9");

    const state = await harness.orchestrator.getDashboardState();
    const byName = new Map(state.profiles.map((p) => [p.gcloud.name, p]));

    assert.equal(state.activeProfileName, "override-prof");

    const overrideView = byName.get("override-prof");
    assert.ok(overrideView);
    assert.equal(overrideView.chromeResolution.kind, "override");
    assert.equal(overrideView.chromeResolution.profile.directory, "Profile 9");
    assert.equal(overrideView.mappedChromeDirectory, "Profile 9");

    const emailView = byName.get("email-prof");
    assert.ok(emailView);
    assert.equal(emailView.chromeResolution.kind, "email_match");
    assert.equal(emailView.chromeResolution.profile.directory, "Profile 1");
    assert.equal(emailView.mappedChromeDirectory, null);

    const nameView = byName.get("staging");
    assert.ok(nameView);
    assert.equal(nameView.chromeResolution.kind, "name_match");
    assert.equal(nameView.chromeResolution.profile.directory, "Profile 2");
    assert.equal(nameView.mappedChromeDirectory, null);

    const createView = byName.get("brand-new");
    assert.ok(createView);
    assert.equal(createView.chromeResolution.kind, "will_create");
    assert.equal(createView.chromeResolution.directory, "gcloud-brand-new");
    assert.equal(createView.chromeResolution.displayName, "brand-new");
    assert.equal(createView.mappedChromeDirectory, null);
  });

  it("verifies only active profile token by default and all credentialed profiles when verifyTokens is true", async (t) => {
    const gcloudProfiles: GcloudProfile[] = [
      makeGcloudProfile({
        name: "active-prof",
        isActive: true,
        account: "active@acme.com",
      }),
      makeGcloudProfile({
        name: "inactive-cred",
        isActive: false,
        account: "inactive@acme.com",
      }),
      makeGcloudProfile({
        name: "logged-out",
        isActive: false,
        account: "missing@acme.com",
      }),
      makeGcloudProfile({
        name: "no-acct",
        isActive: false,
        account: null,
      }),
    ];

    const harness = await createHarness(t, {
      profiles: gcloudProfiles,
      authAccounts: [
        { account: "active@acme.com", isActive: true },
        { account: "inactive@acme.com", isActive: false },
      ],
      tokenValidByAccount: {
        "active@acme.com": true,
        "inactive@acme.com": false,
      },
      adcValid: true,
    });

    const defaultState = await harness.orchestrator.getDashboardState();
    assert.deepEqual(harness.calls.checkAccessTokenValid, ["active@acme.com"]);
    assert.ok(harness.calls.checkAdcValid.length >= 1);

    const defaultByName = new Map(
      defaultState.profiles.map((p) => [p.gcloud.name, p]),
    );
    assert.deepEqual(defaultByName.get("active-prof")?.authStatus, {
      kind: "valid",
      account: "active@acme.com",
      adcValid: true,
    });
    assert.equal(defaultByName.get("inactive-cred")?.authStatus.kind, "unknown");
    assert.deepEqual(defaultByName.get("logged-out")?.authStatus, {
      kind: "needs_login",
      reason: "account_not_logged_in",
      account: "missing@acme.com",
    });
    assert.deepEqual(defaultByName.get("no-acct")?.authStatus, {
      kind: "needs_login",
      reason: "no_account",
      account: null,
    });

    harness.calls.checkAccessTokenValid.length = 0;
    const verifiedState = await harness.orchestrator.getDashboardState({
      verifyTokens: true,
    });

    assert.ok(harness.calls.checkAccessTokenValid.includes("active@acme.com"));
    assert.ok(harness.calls.checkAccessTokenValid.includes("inactive@acme.com"));
    assert.equal(
      harness.calls.checkAccessTokenValid.includes("missing@acme.com"),
      false,
    );

    const verifiedByName = new Map(
      verifiedState.profiles.map((p) => [p.gcloud.name, p]),
    );
    assert.deepEqual(verifiedByName.get("inactive-cred")?.authStatus, {
      kind: "needs_login",
      reason: "token_expired",
      account: "inactive@acme.com",
    });
  });

  it("sets activeProfileName to null when no gcloud profile is active", async (t) => {
    const { orchestrator } = await createHarness(t, {
      profiles: [
        makeGcloudProfile({ name: "dev", isActive: false }),
        makeGcloudProfile({ name: "prod", isActive: false }),
      ],
    });

    const state = await orchestrator.getDashboardState();
    assert.equal(state.activeProfileName, null);
  });

  it("adds a non-empty warning when chromeDiscovery.status.readable is false", async (t) => {
    const { orchestrator } = await createHarness(t, {
      profiles: [makeGcloudProfile({ name: "dev", isActive: true })],
      chromeDiscovery: makeUnreadableDiscovery(
        "Unable to read Chrome Local State: ENOENT",
      ),
    });

    const state = await orchestrator.getDashboardState();
    assert.equal(state.chromeDiscovery.readable, false);
    assert.ok(state.warnings.length >= 1);
    assert.ok(state.warnings.every((warning) => warning.trim().length > 0));
  });

  it("produces an actionable permission warning instead of raw EPERM/EACCES text", async (t) => {
    const reasons = [
      "Unable to read Chrome user data directory: EPERM: EPERM: operation not permitted, scandir '/Users/test/Library/Application Support/Google/Chrome'",
      "Unable to read Chrome Local State: EACCES: permission denied, open '/Users/test/Chrome/Local State'",
    ];

    for (const reason of reasons) {
      const { orchestrator } = await createHarness(t, {
        profiles: [makeGcloudProfile({ name: "dev", isActive: true })],
        chromeDiscovery: makeUnreadableDiscovery(reason),
      });

      const state = await orchestrator.getDashboardState();
      assert.equal(state.chromeDiscovery.readable, false);
      assert.equal(state.warnings.length, 1);

      const warning = state.warnings[0] ?? "";
      assert.match(warning, /permission/i);
      assert.match(warning, /dedicated/i);
      assert.match(warning, /manual|mapping/i);
      assert.doesNotMatch(
        warning,
        /EPERM:\s*EPERM:|EACCES:\s*EACCES:|scandir/i,
      );
    }
  });

  it("omits warnings on ENOENT when a custom chromeUserDataDir is configured", async (t) => {
    const dedicatedDir = "/Users/test/.config/gcloud-chrome-profiles";
    const harness = await createHarness(t, {
      profiles: [makeGcloudProfile({ name: "dev", isActive: true })],
      chromeDiscovery: makeUnreadableDiscovery(
        `Unable to read Chrome user data directory: ENOENT: no such file or directory, scandir '${dedicatedDir}'`,
      ),
    });
    await harness.configStore.updateSettings({
      chromeUserDataDir: dedicatedDir,
    });

    const state = await harness.orchestrator.getDashboardState();
    assert.equal(state.chromeDiscovery.readable, false);
    assert.equal(state.config.chromeUserDataDir, dedicatedDir);
    assert.deepEqual(state.warnings, []);
  });

  it("still warns on EACCES/EPERM even when a custom chromeUserDataDir is configured", async (t) => {
    const dedicatedDir = "/Users/test/.config/gcloud-chrome-profiles";
    const harness = await createHarness(t, {
      profiles: [makeGcloudProfile({ name: "dev", isActive: true })],
      chromeDiscovery: makeUnreadableDiscovery(
        `Unable to read Chrome user data directory: EACCES: permission denied, scandir '${dedicatedDir}'`,
      ),
    });
    await harness.configStore.updateSettings({
      chromeUserDataDir: dedicatedDir,
    });

    const state = await harness.orchestrator.getDashboardState();
    assert.equal(state.warnings.length, 1);
    const warning = state.warnings[0] ?? "";
    assert.match(warning, /permission/i);
    assert.match(warning, /dedicated/i);
    assert.doesNotMatch(warning, /scandir/i);
  });

  it("passes configured chromeUserDataDir to discoverChrome", async (t) => {
    const harness = await createHarness(t, { profiles: [] });
    await harness.configStore.updateSettings({
      chromeUserDataDir: "/custom/chrome/data",
    });

    await harness.orchestrator.getDashboardState();
    assert.deepEqual(harness.calls.discoverChrome.at(-1), {
      userDataDir: "/custom/chrome/data",
    });
  });
});

describe("ProfileSwitcherOrchestrator.setProfileMapping", () => {
  it("persists an override mapping, clears on null, and returns updated DashboardState", async (t) => {
    const harness = await createHarness(t, {
      profiles: [
        makeGcloudProfile({
          name: "work",
          isActive: true,
          account: "alice@acme.com",
        }),
      ],
      chromeDiscovery: makeReadableDiscovery([
        makeChromeProfile({
          directory: "Profile 1",
          displayName: "Auto Match",
          email: "alice@acme.com",
        }),
        makeChromeProfile({
          directory: "Profile 4",
          displayName: "Manual Pick",
          email: "other@acme.com",
        }),
      ]),
    });

    const pinned = await harness.orchestrator.setProfileMapping(
      "work",
      "Profile 4",
    );
    assert.equal(pinned.config.profileMappings["work"], "Profile 4");
    assert.equal(pinned.profiles[0]?.chromeResolution.kind, "override");
    assert.equal(pinned.profiles[0]?.mappedChromeDirectory, "Profile 4");
    assert.equal(
      (await harness.configStore.load()).profileMappings["work"],
      "Profile 4",
    );

    const cleared = await harness.orchestrator.setProfileMapping("work", null);
    assert.equal(cleared.config.profileMappings["work"], undefined);
    assert.equal(cleared.profiles[0]?.chromeResolution.kind, "email_match");
    assert.equal(cleared.profiles[0]?.mappedChromeDirectory, null);
    assert.equal(
      (await harness.configStore.load()).profileMappings["work"],
      undefined,
    );
  });

  it("rejects invalid gcloud profile names and Chrome directories with ValidationError", async (t) => {
    const { orchestrator, configStore } = await createHarness(t);

    await assert.rejects(
      () => orchestrator.setProfileMapping("INVALID_NAME", "Profile 1"),
      ValidationError,
    );
    await assert.rejects(
      () => orchestrator.setProfileMapping("", "Profile 1"),
      ValidationError,
    );
    await assert.rejects(
      () => orchestrator.setProfileMapping("work", "../escape"),
      ValidationError,
    );
    await assert.rejects(
      () => orchestrator.setProfileMapping("work", "Profile/2"),
      ValidationError,
    );
    await assert.rejects(
      () => orchestrator.setProfileMapping("work", "  Profile 2  "),
      ValidationError,
    );

    assert.deepEqual((await configStore.load()).profileMappings, {});
  });
});

describe("ProfileSwitcherOrchestrator.updateSettings", () => {
  it("persists settings patch, preserves profileMappings, and returns updated DashboardState", async (t) => {
    const harness = await createHarness(t, {
      profiles: [makeGcloudProfile({ name: "dev", isActive: true })],
    });
    await harness.configStore.setProfileMapping("dev", "Profile 2");

    const patch: PluginSettingsPatch = {
      openConsoleOnSwitch: false,
      updateAdcOnAuth: false,
      chromeBinaryPath: "/opt/chrome/chrome-bin",
      chromeUserDataDir: "/tmp/chrome-custom",
    };
    const state = await harness.orchestrator.updateSettings(patch);

    assert.equal(state.config.openConsoleOnSwitch, false);
    assert.equal(state.config.updateAdcOnAuth, false);
    assert.equal(state.config.chromeBinaryPath, "/opt/chrome/chrome-bin");
    assert.equal(state.config.chromeUserDataDir, "/tmp/chrome-custom");
    assert.equal(state.config.profileMappings["dev"], "Profile 2");
    assert.deepEqual(harness.calls.discoverChrome.at(-1), {
      userDataDir: "/tmp/chrome-custom",
    });

    const persisted = await harness.configStore.load();
    assert.equal(persisted.openConsoleOnSwitch, false);
    assert.equal(persisted.chromeBinaryPath, "/opt/chrome/chrome-bin");
  });

  it("rejects invalid settings patches with ValidationError", async (t) => {
    const { orchestrator } = await createHarness(t);

    await assert.rejects(
      () =>
        orchestrator.updateSettings({
          openConsoleOnSwitch: "yes" as unknown as boolean,
        }),
      ValidationError,
    );
    await assert.rejects(
      () =>
        orchestrator.updateSettings({
          chromeBinaryPath: "/bad\0path",
        }),
      ValidationError,
    );
  });
});

describe("ProfileSwitcherOrchestrator.activateProfile validation", () => {
  it("rejects malformed profileName and unknown profile before calling gcloud activateProfile", async (t) => {
    const harness = await createHarness(t, {
      profiles: [makeGcloudProfile({ name: "known-profile", isActive: true })],
    });

    await assert.rejects(
      () => harness.orchestrator.activateProfile({ profileName: "" }),
      ValidationError,
    );
    await assert.rejects(
      () => harness.orchestrator.activateProfile({ profileName: "BAD_NAME" }),
      ValidationError,
    );
    await assert.rejects(
      () =>
        harness.orchestrator.activateProfile({ profileName: "unknown-profile" }),
      ValidationError,
    );
    await assert.rejects(
      () =>
        harness.orchestrator.activateProfile({
          profileName: "known-profile",
          chromeProfileDirectory: "../traversal",
        }),
      ValidationError,
    );

    assert.deepEqual(harness.calls.activateProfile, []);
    assert.deepEqual(harness.calls.runOAuthLogin, []);
    assert.deepEqual(harness.calls.launchChrome, []);
  });
});

describe("ProfileSwitcherOrchestrator.activateProfile Case A (valid credentials)", () => {
  it("skips OAuth, activates profile, and launches Cloud Console in matched existing Chrome profile", async (t) => {
    const profile = makeGcloudProfile({
      name: "prod",
      isActive: false,
      account: "alice@acme.com",
      project: "acme-prod",
    });
    const harness = await createHarness(t, {
      profiles: [
        makeGcloudProfile({ name: "dev", isActive: true }),
        profile,
      ],
      authAccounts: [{ account: "alice@acme.com", isActive: true }],
      tokenValidByAccount: { "alice@acme.com": true },
      adcValid: true,
      chromeDiscovery: makeReadableDiscovery([
        makeChromeProfile({
          directory: "Profile 2",
          displayName: "Acme Prod",
          email: "alice@acme.com",
          existsOnDisk: true,
        }),
      ]),
    });

    const { result, dashboard } = await harness.orchestrator.activateProfile({
      profileName: "prod",
    });

    const expectedUrl = buildCloudConsoleUrl("acme-prod", "alice@acme.com");
    assert.deepEqual(harness.calls.activateProfile, ["prod"]);
    assert.equal(harness.calls.runOAuthLogin.length, 0);
    assert.equal(harness.calls.launchChrome.length, 1);
    assert.deepEqual(harness.calls.launchChrome[0], {
      profileDirectory: "Profile 2",
      url: expectedUrl,
      userDataDir: null,
      chromeBinaryPath: DEFAULT_CHROME_BINARY,
    });

    assert.deepEqual(result, {
      profileName: "prod",
      activated: true,
      chromeProfileDirectory: "Profile 2",
      chromeCreated: false,
      chromeLaunched: true,
      oauthOutcome: { status: "skipped_valid" },
      openedUrl: expectedUrl,
    });
    assert.equal(dashboard.activeProfileName, "prod");
  });

  it("launches Chrome with url: null when openConsole is disabled and skips launchChrome when launchChrome: false", async (t) => {
    const profile = makeGcloudProfile({
      name: "dev",
      isActive: true,
      account: "alice@acme.com",
      project: "acme-dev",
    });
    const harness = await createHarness(t, {
      profiles: [profile],
      authAccounts: [{ account: "alice@acme.com", isActive: true }],
      tokenValidByAccount: { "alice@acme.com": true },
      adcValid: true,
      chromeDiscovery: makeReadableDiscovery([
        makeChromeProfile({
          directory: "Default",
          email: "alice@acme.com",
          existsOnDisk: true,
        }),
      ]),
    });

    const noConsole = await harness.orchestrator.activateProfile({
      profileName: "dev",
      openConsole: false,
    });
    assert.equal(harness.calls.launchChrome.length, 1);
    assert.equal(harness.calls.launchChrome[0]?.url, null);
    assert.equal(noConsole.result.chromeLaunched, true);
    assert.equal(noConsole.result.openedUrl, null);
    assert.deepEqual(noConsole.result.oauthOutcome, { status: "skipped_valid" });

    harness.calls.launchChrome.length = 0;
    const noLaunch = await harness.orchestrator.activateProfile({
      profileName: "dev",
      launchChrome: false,
    });
    assert.equal(harness.calls.launchChrome.length, 0);
    assert.equal(noLaunch.result.chromeLaunched, false);
    assert.equal(noLaunch.result.openedUrl, null);
    assert.deepEqual(noLaunch.result.oauthOutcome, { status: "skipped_valid" });
  });

  it("sets chromeCreated: true for will_create and non-existent override directories, and persists request override", async (t) => {
    const profile = makeGcloudProfile({
      name: "sandbox",
      isActive: false,
      account: "alice@acme.com",
      project: "acme-sandbox",
    });
    const harness = await createHarness(t, {
      profiles: [profile],
      authAccounts: [{ account: "alice@acme.com", isActive: true }],
      tokenValidByAccount: { "alice@acme.com": true },
      adcValid: true,
      chromeDiscovery: makeReadableDiscovery([]),
    });

    const willCreateRes = await harness.orchestrator.activateProfile({
      profileName: "sandbox",
    });
    assert.equal(willCreateRes.result.chromeProfileDirectory, "gcloud-sandbox");
    assert.equal(willCreateRes.result.chromeCreated, true);
    assert.deepEqual(willCreateRes.result.oauthOutcome, {
      status: "skipped_valid",
    });

    const overrideRes = await harness.orchestrator.activateProfile({
      profileName: "sandbox",
      chromeProfileDirectory: "Custom New Profile",
    });
    assert.equal(
      overrideRes.result.chromeProfileDirectory,
      "Custom New Profile",
    );
    assert.equal(overrideRes.result.chromeCreated, true);
    assert.equal(
      overrideRes.dashboard.config.profileMappings["sandbox"],
      "Custom New Profile",
    );
    assert.equal(
      (await harness.configStore.load()).profileMappings["sandbox"],
      "Custom New Profile",
    );
  });

  it("skips OAuth when ADC is invalid but updateAdcOnAuth is disabled in config", async (t) => {
    const harness = await createHarness(t, {
      profiles: [
        makeGcloudProfile({
          name: "no-adc",
          isActive: false,
          account: "alice@acme.com",
        }),
      ],
      authAccounts: [{ account: "alice@acme.com", isActive: true }],
      tokenValidByAccount: { "alice@acme.com": true },
      adcValid: false,
      chromeDiscovery: makeReadableDiscovery([]),
    });
    await harness.configStore.updateSettings({ updateAdcOnAuth: false });

    const { result } = await harness.orchestrator.activateProfile({
      profileName: "no-adc",
    });

    assert.equal(harness.calls.runOAuthLogin.length, 0);
    assert.deepEqual(result.oauthOutcome, { status: "skipped_valid" });
  });
});

describe("ProfileSwitcherOrchestrator.activateProfile Case B (OAuth required or forced)", () => {
  it("runs OAuth when credentials are missing, updates lastAdcAccount, and launches Cloud Console", async (t) => {
    const profile = makeGcloudProfile({
      name: "client-a",
      isActive: false,
      account: "bob@client-a.com",
      project: "client-a-prod",
    });
    const harness = await createHarness(t, {
      profiles: [profile],
      authAccounts: [],
      adcValid: false,
      chromeDiscovery: makeReadableDiscovery([
        makeChromeProfile({
          directory: "Profile 3",
          displayName: "Client A",
          email: "bob@client-a.com",
          existsOnDisk: true,
        }),
      ]),
      nodeBinaryPath: "/usr/local/bin/node",
    });

    const { result, dashboard } = await harness.orchestrator.activateProfile({
      profileName: "client-a",
    });

    assert.deepEqual(harness.calls.activateProfile, ["client-a"]);
    assert.equal(harness.calls.runOAuthLogin.length, 1);
    assert.deepEqual(harness.calls.runOAuthLogin[0], {
      account: "bob@client-a.com",
      updateAdc: true,
      force: false,
      chromeBinaryPath: DEFAULT_CHROME_BINARY,
      chromeProfileDirectory: "Profile 3",
      chromeUserDataDir: null,
      chromeOpenerPath: DEFAULT_OPENER_PATH,
      nodeBinaryPath: "/usr/local/bin/node",
    });

    const expectedUrl = buildCloudConsoleUrl("client-a-prod", "bob@client-a.com");
    assert.equal(harness.calls.launchChrome.length, 1);
    assert.deepEqual(harness.calls.launchChrome[0], {
      profileDirectory: "Profile 3",
      url: expectedUrl,
      userDataDir: null,
      chromeBinaryPath: DEFAULT_CHROME_BINARY,
    });

    assert.deepEqual(result, {
      profileName: "client-a",
      activated: true,
      chromeProfileDirectory: "Profile 3",
      chromeCreated: false,
      chromeLaunched: true,
      oauthOutcome: { status: "authenticated", adcUpdated: true },
      openedUrl: expectedUrl,
    });
    assert.equal(dashboard.config.lastAdcAccount, "bob@client-a.com");
    assert.equal(
      (await harness.configStore.load()).lastAdcAccount,
      "bob@client-a.com",
    );
  });

  it("runs OAuth when token is expired or ADC is missing/expired", async (t) => {
    const harness = await createHarness(t, {
      profiles: [
        makeGcloudProfile({
          name: "expired-tok",
          isActive: false,
          account: "expired@acme.com",
        }),
        makeGcloudProfile({
          name: "expired-adc",
          isActive: false,
          account: "validtok@acme.com",
        }),
      ],
      authAccounts: [
        { account: "expired@acme.com", isActive: false },
        { account: "validtok@acme.com", isActive: false },
      ],
      tokenValidByAccount: {
        "expired@acme.com": false,
        "validtok@acme.com": true,
      },
      adcValid: false,
    });

    const tokResult = await harness.orchestrator.activateProfile({
      profileName: "expired-tok",
    });
    assert.deepEqual(tokResult.result.oauthOutcome, {
      status: "authenticated",
      adcUpdated: true,
    });

    // Reset lastAdcAccount to a different user so ADC account mismatch triggers OAuth.
    await harness.configStore.updateSettings({
      lastAdcAccount: "someone-else@acme.com",
    });
    const adcResult = await harness.orchestrator.activateProfile({
      profileName: "expired-adc",
    });
    assert.deepEqual(adcResult.result.oauthOutcome, {
      status: "authenticated",
      adcUpdated: true,
    });
    assert.equal(harness.calls.runOAuthLogin.length, 2);
  });

  it("runs OAuth with force: true when forceOAuth is requested even if credentials and ADC are valid", async (t) => {
    const harness = await createHarness(t, {
      profiles: [
        makeGcloudProfile({
          name: "valid-prof",
          isActive: true,
          account: "alice@acme.com",
          project: "acme-1",
        }),
      ],
      authAccounts: [{ account: "alice@acme.com", isActive: true }],
      tokenValidByAccount: { "alice@acme.com": true },
      adcValid: true,
      chromeDiscovery: makeReadableDiscovery([
        makeChromeProfile({
          directory: "Default",
          email: "alice@acme.com",
          existsOnDisk: true,
        }),
      ]),
    });

    const request: ActivateProfileRequest = {
      profileName: "valid-prof",
      forceOAuth: true,
    };
    const { result } = await harness.orchestrator.activateProfile(request);

    assert.equal(harness.calls.runOAuthLogin.length, 1);
    assert.equal(harness.calls.runOAuthLogin[0]?.force, true);
    assert.deepEqual(result.oauthOutcome, {
      status: "authenticated",
      adcUpdated: true,
    });
    assert.equal(result.chromeLaunched, true);
  });

  it("respects updateAdcOnAuth: false and openConsole: false during OAuth flow", async (t) => {
    const harness = await createHarness(t, {
      profiles: [
        makeGcloudProfile({
          name: "no-console",
          isActive: false,
          account: "carol@acme.com",
          project: "acme-carol",
        }),
      ],
      authAccounts: [],
    });
    await harness.configStore.updateSettings({
      updateAdcOnAuth: false,
      lastAdcAccount: "previous@acme.com",
      openConsoleOnSwitch: false,
    });

    const { result, dashboard } = await harness.orchestrator.activateProfile({
      profileName: "no-console",
    });

    assert.equal(harness.calls.runOAuthLogin.length, 1);
    assert.equal(harness.calls.runOAuthLogin[0]?.updateAdc, false);
    assert.equal(harness.calls.launchChrome.length, 0);
    assert.deepEqual(result.oauthOutcome, {
      status: "authenticated",
      adcUpdated: false,
    });
    assert.equal(result.chromeLaunched, true);
    assert.equal(result.openedUrl, null);
    assert.equal(dashboard.config.lastAdcAccount, "previous@acme.com");
  });
});

describe("ProfileSwitcherOrchestrator.activateProfile Case C (OAuth failure)", () => {
  it("returns activated: true and oauthOutcome failed with error message without crashing", async (t) => {
    const harness = await createHarness(t, {
      profiles: [
        makeGcloudProfile({
          name: "failing-oauth",
          isActive: false,
          account: "dave@acme.com",
          project: "acme-dave",
        }),
      ],
      authAccounts: [],
      adcValid: false,
      oauthError: new Error("gcloud auth login timed out after 180s"),
    });
    await harness.configStore.updateSettings({
      lastAdcAccount: "existing-adc@acme.com",
    });

    const { result, dashboard } = await harness.orchestrator.activateProfile({
      profileName: "failing-oauth",
    });

    assert.deepEqual(harness.calls.activateProfile, ["failing-oauth"]);
    assert.equal(harness.calls.runOAuthLogin.length, 1);
    assert.equal(harness.calls.launchChrome.length, 0);

    assert.equal(result.profileName, "failing-oauth");
    assert.equal(result.activated, true);
    assert.equal(result.oauthOutcome.status, "failed");
    if (result.oauthOutcome.status === "failed") {
      assert.match(result.oauthOutcome.error, /gcloud auth login timed out/);
    }
    assert.equal(result.openedUrl, null);

    assert.equal(dashboard.activeProfileName, "failing-oauth");
    assert.equal(dashboard.config.lastAdcAccount, "existing-adc@acme.com");
  });
});

describe("ProfileSwitcherOrchestrator.listProjectsForAccount", () => {
  it("merges live gcloudClient.listProjects with locally configured projects for that account and sets configName", async (t) => {
    const harness = await createHarness(t, {
      profiles: [
        makeGcloudProfile({
          name: "default",
          isActive: true,
          account: "pmgraham@gmail.com",
          project: "pmgraham-core",
        }),
        makeGcloudProfile({
          name: "home-apps",
          isActive: false,
          account: "PMGRAHAM@gmail.com",
          project: "pmgraham-home-apps",
        }),
        makeGcloudProfile({
          name: "work",
          isActive: false,
          account: "alice@acme.com",
          project: "acme-prod",
        }),
      ],
      projectsByAccount: {
        "pmgraham@gmail.com": [
          {
            projectId: "pmgraham-home-apps",
            name: "Home Apps",
            isSystemProject: false,
          },
          {
            projectId: "mistymountain-assets",
            name: "Misty Mountain Assets",
            isSystemProject: false,
          },
        ],
      },
    });

    const response = await harness.orchestrator.listProjectsForAccount({
      account: "pmgraham@gmail.com",
      profileName: "default",
    });

    assert.deepEqual(harness.calls.listProjects, ["pmgraham@gmail.com"]);
    assert.equal(response.warning, null);

    const byId = new Map<string, GcpProject>(
      response.projects.map((p) => [p.projectId, p]),
    );
    assert.equal(byId.size, 3);
    assert.deepEqual(byId.get("pmgraham-home-apps"), {
      projectId: "pmgraham-home-apps",
      name: "Home Apps",
      isSystemProject: false,
      configName: "home-apps",
    });
    assert.deepEqual(byId.get("mistymountain-assets"), {
      projectId: "mistymountain-assets",
      name: "Misty Mountain Assets",
      isSystemProject: false,
      configName: null,
    });
    assert.deepEqual(byId.get("pmgraham-core"), {
      projectId: "pmgraham-core",
      name: "pmgraham-core",
      isSystemProject: false,
      configName: "default",
    });
    assert.equal(byId.has("acme-prod"), false);
  });

  it("excludes sys-* system projects by default and includes them when includeSystemProjects is true", async (t) => {
    const harness = await createHarness(t, {
      profiles: [
        makeGcloudProfile({
          name: "default",
          isActive: true,
          account: "pmgraham@gmail.com",
          project: "pmgraham-home-apps",
        }),
      ],
      projectsByAccount: {
        "pmgraham@gmail.com": [
          {
            projectId: "pmgraham-home-apps",
            name: "Home Apps",
            isSystemProject: false,
          },
          {
            projectId: "sys-1234567890",
            name: "Apps Script",
            isSystemProject: true,
          },
        ],
      },
    });

    const defaultResult = await harness.orchestrator.listProjectsForAccount({
      account: "pmgraham@gmail.com",
    });
    assert.equal(defaultResult.warning, null);
    assert.deepEqual(
      defaultResult.projects.map((p) => p.projectId),
      ["pmgraham-home-apps"],
    );

    const explicitFalse = await harness.orchestrator.listProjectsForAccount({
      account: "pmgraham@gmail.com",
      includeSystemProjects: false,
    });
    assert.equal(explicitFalse.warning, null);
    assert.deepEqual(
      explicitFalse.projects.map((p) => p.projectId),
      ["pmgraham-home-apps"],
    );

    const withSystem = await harness.orchestrator.listProjectsForAccount({
      account: "pmgraham@gmail.com",
      includeSystemProjects: true,
    });
    assert.equal(withSystem.warning, null);
    assert.deepEqual(
      withSystem.projects.map((p) => p.projectId).sort(),
      ["pmgraham-home-apps", "sys-1234567890"],
    );
    const sysEntry = withSystem.projects.find(
      (p) => p.projectId === "sys-1234567890",
    );
    assert.equal(sysEntry?.isSystemProject, true);
    assert.equal(sysEntry?.configName, null);
  });

  it("keeps locally configured projects and returns a non-empty warning when gcloudClient.listProjects fails", async (t) => {
    const harness = await createHarness(t, {
      profiles: [
        makeGcloudProfile({
          name: "default",
          isActive: true,
          account: "pmgraham@gmail.com",
          project: "pmgraham-core",
        }),
        makeGcloudProfile({
          name: "home-apps",
          isActive: false,
          account: "pmgraham@gmail.com",
          project: "pmgraham-home-apps",
        }),
        makeGcloudProfile({
          name: "other",
          isActive: false,
          account: "bob@other.com",
          project: "other-project",
        }),
      ],
      projectsError: new Error(
        "gcloud projects list failed with exit code 1: PERMISSION_DENIED",
      ),
    });

    const response = await harness.orchestrator.listProjectsForAccount({
      account: "pmgraham@gmail.com",
    });

    assert.equal(typeof response.warning, "string");
    assert.ok((response.warning ?? "").trim().length > 0);
    assert.deepEqual(
      response.projects.map((p) => ({
        projectId: p.projectId,
        configName: p.configName,
      })),
      [
        { projectId: "pmgraham-core", configName: "default" },
        { projectId: "pmgraham-home-apps", configName: "home-apps" },
      ],
    );
  });

  it("returns empty projects with warning: null when account has no live or local projects", async (t) => {
    const harness = await createHarness(t, {
      profiles: [],
      projectsByAccount: {},
    });

    const response = await harness.orchestrator.listProjectsForAccount({
      account: "nobody@example.com",
    });

    assert.deepEqual(response.projects, []);
    assert.equal(response.warning, null);
  });
});

describe("ProfileSwitcherOrchestrator.activateProfile with projectId", () => {
  it("rejects invalid projectId with ValidationError before activating or calling setProject", async (t) => {
    const harness = await createHarness(t, {
      profiles: [
        makeGcloudProfile({
          name: "default",
          isActive: true,
          account: "pmgraham@gmail.com",
          project: "pmgraham-core",
        }),
      ],
    });

    const invalidProjectIds = [
      "--evil",
      "UPPERCASE",
      "",
      "a",
      "../traversal",
      "bad project",
    ];

    for (const badProjectId of invalidProjectIds) {
      await assert.rejects(
        () =>
          harness.orchestrator.activateProfile({
            profileName: "default",
            projectId: badProjectId,
          }),
        ValidationError,
        `Expected ValidationError for projectId=${JSON.stringify(badProjectId)}`,
      );
    }

    assert.deepEqual(harness.calls.activateProfile, []);
    assert.deepEqual(harness.calls.setProject, []);
    assert.deepEqual(harness.calls.runOAuthLogin, []);
    assert.deepEqual(harness.calls.launchChrome, []);
  });

  it("activates an existing local gcloud config under the same account without calling setProject", async (t) => {
    const harness = await createHarness(t, {
      profiles: [
        makeGcloudProfile({
          name: "default",
          isActive: true,
          account: "pmgraham@gmail.com",
          project: "pmgraham-core",
        }),
        makeGcloudProfile({
          name: "home-apps",
          isActive: false,
          account: "pmgraham@gmail.com",
          project: "pmgraham-home-apps",
        }),
      ],
      authAccounts: [{ account: "pmgraham@gmail.com", isActive: true }],
      tokenValidByAccount: { "pmgraham@gmail.com": true },
      adcValid: true,
      chromeDiscovery: makeReadableDiscovery([
        makeChromeProfile({
          directory: "Profile 1",
          email: "pmgraham@gmail.com",
          existsOnDisk: true,
        }),
      ]),
    });

    const { result, dashboard } = await harness.orchestrator.activateProfile({
      profileName: "default",
      projectId: "pmgraham-home-apps",
    });

    const expectedUrl = buildCloudConsoleUrl(
      "pmgraham-home-apps",
      "pmgraham@gmail.com",
    );
    assert.deepEqual(harness.calls.activateProfile, ["home-apps"]);
    assert.deepEqual(harness.calls.setProject, []);
    assert.equal(harness.calls.launchChrome.length, 1);
    assert.equal(harness.calls.launchChrome[0]?.url, expectedUrl);
    assert.equal(result.profileName, "home-apps");
    assert.equal(result.activated, true);
    assert.equal(result.openedUrl, expectedUrl);
    assert.equal(dashboard.activeProfileName, "home-apps");
  });

  it("activates profileName and calls setProject when projectId has no matching local config under that account", async (t) => {
    const harness = await createHarness(t, {
      profiles: [
        makeGcloudProfile({
          name: "default",
          isActive: false,
          account: "pmgraham@gmail.com",
          project: "pmgraham-core",
        }),
        makeGcloudProfile({
          name: "home-apps",
          isActive: true,
          account: "pmgraham@gmail.com",
          project: "pmgraham-home-apps",
        }),
        makeGcloudProfile({
          name: "other-account-config",
          isActive: false,
          account: "other@example.com",
          project: "mistymountain-assets",
        }),
      ],
      authAccounts: [{ account: "pmgraham@gmail.com", isActive: true }],
      tokenValidByAccount: { "pmgraham@gmail.com": true },
      adcValid: true,
      chromeDiscovery: makeReadableDiscovery([
        makeChromeProfile({
          directory: "Profile 1",
          email: "pmgraham@gmail.com",
          existsOnDisk: true,
        }),
      ]),
    });

    const { result, dashboard } = await harness.orchestrator.activateProfile({
      profileName: "default",
      projectId: "mistymountain-assets",
    });

    const expectedUrl = buildCloudConsoleUrl(
      "mistymountain-assets",
      "pmgraham@gmail.com",
    );
    assert.deepEqual(harness.calls.activateProfile, ["default"]);
    assert.deepEqual(harness.calls.setProject, ["mistymountain-assets"]);
    assert.equal(harness.calls.launchChrome.length, 1);
    assert.equal(harness.calls.launchChrome[0]?.url, expectedUrl);
    assert.equal(result.profileName, "default");
    assert.equal(result.activated, true);
    assert.equal(result.openedUrl, expectedUrl);
    assert.equal(dashboard.activeProfileName, "default");
  });
});
