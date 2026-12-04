import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as uiStateModule from "../src/ui/state.ts";
import type {
  ActivationResult,
  AuthStatus,
  ChromeProfile,
  ChromeResolution,
  DashboardState,
  GcloudProfile,
  ManagedProfileView,
} from "../src/types.ts";
import { createDefaultConfig } from "../src/types.ts";
import {
  createInitialUiState,
  filterProfiles,
  formatAuthBadge,
  formatChromeBadge,
  getSelectedProfile,
  reduceUiState,
  type UiAction,
  type UiState,
} from "../src/ui/state.ts";

function makeChromeProfile(
  overrides: Partial<ChromeProfile> = {},
): ChromeProfile {
  return {
    directory: "Profile 1",
    displayName: "Work Chrome",
    email: "alice@example.com",
    gaiaName: "Alice Example",
    hostedDomain: "example.com",
    existsOnDisk: true,
    ...overrides,
  };
}

function makeGcloudProfile(
  overrides: Partial<GcloudProfile> = {},
): GcloudProfile {
  return {
    name: "default",
    isActive: false,
    account: "alice@example.com",
    project: "acme-prod",
    region: "us-central1",
    zone: "us-central1-a",
    ...overrides,
  };
}

function makeManagedProfile(overrides: {
  gcloud?: Partial<GcloudProfile>;
  chromeResolution?: ChromeResolution;
  authStatus?: AuthStatus;
  mappedChromeDirectory?: string | null;
} = {}): ManagedProfileView {
  const gcloud = makeGcloudProfile(overrides.gcloud);
  return {
    gcloud,
    chromeResolution: overrides.chromeResolution ?? {
      kind: "email_match",
      profile: makeChromeProfile({ email: gcloud.account }),
    },
    authStatus: overrides.authStatus ?? {
      kind: "valid",
      account: gcloud.account ?? "alice@example.com",
      adcValid: true,
    },
    mappedChromeDirectory: overrides.mappedChromeDirectory ?? null,
  };
}

function makeDashboard(
  profiles: readonly ManagedProfileView[],
  activeProfileName: string | null = profiles[0]?.gcloud.name ?? null,
): DashboardState {
  return {
    profiles,
    chromeProfiles: [makeChromeProfile()],
    chromeDiscovery: {
      readable: true,
      userDataDir: "/tmp/chrome",
      localStatePath: "/tmp/chrome/Local State",
      reason: null,
    },
    config: createDefaultConfig(),
    activeProfileName,
    warnings: [],
  };
}

function makeActivationResult(
  overrides: Partial<ActivationResult> = {},
): ActivationResult {
  return {
    profileName: "work-prod",
    activated: true,
    chromeProfileDirectory: "Profile 1",
    chromeCreated: false,
    chromeLaunched: true,
    oauthOutcome: { status: "skipped_valid" },
    openedUrl: "https://console.cloud.google.com/?project=acme-prod",
    ...overrides,
  };
}

function freezeShallowState(state: UiState): UiState {
  Object.freeze(state.phase);
  if (state.bannerMessage !== null) {
    Object.freeze(state.bannerMessage);
  }
  return Object.freeze(state);
}

describe("createInitialUiState", () => {
  it("returns the canonical initial loading state", () => {
    assert.deepEqual(createInitialUiState(), {
      phase: { kind: "loading" },
      dashboard: null,
      selectedProfileName: null,
      filterQuery: "",
      lastActivation: null,
      bannerMessage: null,
    });
  });

  it("returns distinct objects on repeated calls", () => {
    const first = createInitialUiState();
    const second = createInitialUiState();
    assert.notEqual(first, second);
    assert.notEqual(first.phase, second.phase);
  });
});

describe("reduceUiState — loading and dashboard_loaded", () => {
  it("transitions to loading on load_started without mutating input state", () => {
    const dashboard = makeDashboard([makeManagedProfile({ gcloud: { name: "work" } })]);
    const readyState = freezeShallowState(
      reduceUiState(createInitialUiState(), {
        type: "dashboard_loaded",
        dashboard,
      }),
    );

    const next = reduceUiState(readyState, { type: "load_started" });
    assert.deepEqual(next.phase, { kind: "loading" });
    assert.equal(next.dashboard, dashboard);
    assert.equal(next.selectedProfileName, "work");
    assert.deepEqual(readyState.phase, { kind: "ready" });
  });

  it("selects activeProfileName on initial dashboard_loaded", () => {
    const profiles = [
      makeManagedProfile({ gcloud: { name: "dev" } }),
      makeManagedProfile({ gcloud: { name: "prod", isActive: true } }),
    ];
    const dashboard = makeDashboard(profiles, "prod");
    const initial = freezeShallowState(createInitialUiState());

    const next = reduceUiState(initial, { type: "dashboard_loaded", dashboard });
    assert.deepEqual(next.phase, { kind: "ready" });
    assert.equal(next.dashboard, dashboard);
    assert.equal(next.selectedProfileName, "prod");
  });

  it("preserves existing selectedProfileName if still present in loaded profiles", () => {
    const profiles = [
      makeManagedProfile({ gcloud: { name: "dev" } }),
      makeManagedProfile({ gcloud: { name: "prod", isActive: true } }),
    ];
    const loaded = reduceUiState(createInitialUiState(), {
      type: "dashboard_loaded",
      dashboard: makeDashboard(profiles, "prod"),
    });
    const selected = freezeShallowState(
      reduceUiState(loaded, { type: "select_profile", profileName: "dev" }),
    );

    const refreshed = reduceUiState(selected, {
      type: "dashboard_loaded",
      dashboard: makeDashboard(profiles, "prod"),
    });
    assert.equal(refreshed.selectedProfileName, "dev");
  });

  it("falls back to activeProfileName, then first profile, then null when selection disappears", () => {
    const initial = reduceUiState(createInitialUiState(), {
      type: "select_profile",
      profileName: "removed-profile",
    });

    const withActive = reduceUiState(initial, {
      type: "dashboard_loaded",
      dashboard: makeDashboard(
        [
          makeManagedProfile({ gcloud: { name: "alpha" } }),
          makeManagedProfile({ gcloud: { name: "beta", isActive: true } }),
        ],
        "beta",
      ),
    });
    assert.equal(withActive.selectedProfileName, "beta");

    const withoutActive = reduceUiState(initial, {
      type: "dashboard_loaded",
      dashboard: makeDashboard(
        [
          makeManagedProfile({ gcloud: { name: "first" } }),
          makeManagedProfile({ gcloud: { name: "second" } }),
        ],
        null,
      ),
    });
    assert.equal(withoutActive.selectedProfileName, "first");

    const empty = reduceUiState(withActive, {
      type: "dashboard_loaded",
      dashboard: makeDashboard([], null),
    });
    assert.equal(empty.selectedProfileName, null);
  });
});

describe("reduceUiState — selection and filtering", () => {
  it("updates selectedProfileName only for non-empty strings", () => {
    const base = freezeShallowState(
      reduceUiState(createInitialUiState(), {
        type: "select_profile",
        profileName: "staging",
      }),
    );
    assert.equal(base.selectedProfileName, "staging");

    const afterEmpty = reduceUiState(base, {
      type: "select_profile",
      profileName: "",
    });
    assert.equal(afterEmpty.selectedProfileName, "staging");

    const afterWhitespace = reduceUiState(base, {
      type: "select_profile",
      profileName: "   ",
    });
    assert.equal(afterWhitespace.selectedProfileName, "staging");

    const afterValid = reduceUiState(base, {
      type: "select_profile",
      profileName: "prod",
    });
    assert.equal(afterValid.selectedProfileName, "prod");
  });

  it("updates and clears filterQuery via set_filter", () => {
    const initial = freezeShallowState(createInitialUiState());
    const filtered = freezeShallowState(
      reduceUiState(initial, { type: "set_filter", query: "us-west1" }),
    );
    assert.equal(filtered.filterQuery, "us-west1");
    assert.equal(initial.filterQuery, "");

    const cleared = reduceUiState(filtered, { type: "set_filter", query: "" });
    assert.equal(cleared.filterQuery, "");
  });
});

describe("reduceUiState — activation flow", () => {
  it("enters activating phase and clears stale error banner on activation_started", () => {
    const dashboard = makeDashboard([makeManagedProfile({ gcloud: { name: "work" } })]);
    const ready = reduceUiState(createInitialUiState(), {
      type: "dashboard_loaded",
      dashboard,
    });
    const failed = freezeShallowState(
      reduceUiState(ready, {
        type: "operation_failed",
        message: "previous timeout",
      }),
    );

    const activating = reduceUiState(failed, {
      type: "activation_started",
      profileName: "work",
    });
    assert.deepEqual(activating.phase, {
      kind: "activating",
      profileName: "work",
    });
    assert.equal(activating.bannerMessage, null);
  });

  it("handles activation_succeeded with success banner when oauth did not fail", () => {
    const profiles = [
      makeManagedProfile({ gcloud: { name: "dev" } }),
      makeManagedProfile({ gcloud: { name: "work-prod", isActive: true } }),
    ];
    const dashboard = makeDashboard(profiles, "work-prod");
    const starting = freezeShallowState(
      reduceUiState(createInitialUiState(), {
        type: "activation_started",
        profileName: "work-prod",
      }),
    );

    const outcomes: ActivationResult["oauthOutcome"][] = [
      { status: "skipped_valid" },
      { status: "authenticated", adcUpdated: true },
      { status: "authenticated", adcUpdated: false },
    ];

    for (const oauthOutcome of outcomes) {
      const result = makeActivationResult({ profileName: "work-prod", oauthOutcome });
      const next = reduceUiState(starting, {
        type: "activation_succeeded",
        result,
        dashboard,
      });
      assert.deepEqual(next.phase, { kind: "ready" });
      assert.equal(next.dashboard, dashboard);
      assert.equal(next.selectedProfileName, "work-prod");
      assert.equal(next.lastActivation, result);
      assert.ok(next.bannerMessage !== null);
      assert.equal(next.bannerMessage.tone, "success");
      assert.ok(next.bannerMessage.text.trim().length > 0);
    }
  });

  it("handles activation_succeeded with error banner when oauthOutcome failed", () => {
    const dashboard = makeDashboard([
      makeManagedProfile({ gcloud: { name: "work-prod", isActive: true } }),
    ]);
    const result = makeActivationResult({
      profileName: "work-prod",
      oauthOutcome: { status: "failed", error: "OAuth consent timed out" },
    });

    const next = reduceUiState(createInitialUiState(), {
      type: "activation_succeeded",
      result,
      dashboard,
    });
    assert.deepEqual(next.phase, { kind: "ready" });
    assert.equal(next.selectedProfileName, "work-prod");
    assert.equal(next.lastActivation, result);
    assert.ok(next.bannerMessage !== null);
    assert.equal(next.bannerMessage.tone, "error");
    assert.ok(next.bannerMessage.text.trim().length > 0);
  });
});

describe("reduceUiState — config saving, errors, and banner dismissal", () => {
  it("handles saving_started and config_saved transitions", () => {
    const initialDashboard = makeDashboard([
      makeManagedProfile({ gcloud: { name: "default" } }),
    ]);
    const updatedDashboard = makeDashboard([
      makeManagedProfile({
        gcloud: { name: "default" },
        mappedChromeDirectory: "Profile 2",
      }),
    ]);

    const ready = reduceUiState(createInitialUiState(), {
      type: "dashboard_loaded",
      dashboard: initialDashboard,
    });
    const saving = freezeShallowState(
      reduceUiState(ready, { type: "saving_started" }),
    );
    assert.deepEqual(saving.phase, { kind: "saving_config" });

    const saved = reduceUiState(saving, {
      type: "config_saved",
      dashboard: updatedDashboard,
      message: "Mapping saved",
    });
    assert.deepEqual(saved.phase, { kind: "ready" });
    assert.equal(saved.dashboard, updatedDashboard);
    assert.deepEqual(saved.bannerMessage, {
      tone: "success",
      text: "Mapping saved",
    });
  });

  it("sets error phase and error banner on operation_failed", () => {
    const dashboard = makeDashboard([makeManagedProfile({ gcloud: { name: "dev" } })]);
    const ready = freezeShallowState(
      reduceUiState(createInitialUiState(), {
        type: "dashboard_loaded",
        dashboard,
      }),
    );

    const failed = reduceUiState(ready, {
      type: "operation_failed",
      message: "gcloud CLI not found",
    });
    assert.deepEqual(failed.phase, {
      kind: "error",
      message: "gcloud CLI not found",
    });
    assert.deepEqual(failed.bannerMessage, {
      tone: "error",
      text: "gcloud CLI not found",
    });
    assert.equal(failed.dashboard, dashboard);
  });

  it("dismiss_banner clears banner and recovers error phase only when dashboard exists", () => {
    const errorWithoutDashboard = freezeShallowState(
      reduceUiState(createInitialUiState(), {
        type: "operation_failed",
        message: "Bootstrap failed",
      }),
    );
    const dismissedNoDash = reduceUiState(errorWithoutDashboard, {
      type: "dismiss_banner",
    });
    assert.equal(dismissedNoDash.bannerMessage, null);
    assert.deepEqual(dismissedNoDash.phase, {
      kind: "error",
      message: "Bootstrap failed",
    });

    const dashboard = makeDashboard([makeManagedProfile({ gcloud: { name: "dev" } })]);
    const ready = reduceUiState(createInitialUiState(), {
      type: "dashboard_loaded",
      dashboard,
    });
    const errorWithDashboard = freezeShallowState(
      reduceUiState(ready, {
        type: "operation_failed",
        message: "Transient error",
      }),
    );
    const dismissedWithDash = reduceUiState(errorWithDashboard, {
      type: "dismiss_banner",
    });
    assert.equal(dismissedWithDash.bannerMessage, null);
    assert.deepEqual(dismissedWithDash.phase, { kind: "ready" });
  });

  it("dismiss_banner preserves non-error phases when clearing banners", () => {
    const dashboard = makeDashboard([makeManagedProfile({ gcloud: { name: "dev" } })]);
    const saved = freezeShallowState(
      reduceUiState(createInitialUiState(), {
        type: "config_saved",
        dashboard,
        message: "Saved",
      }),
    );
    const cleared = reduceUiState(saved, { type: "dismiss_banner" });
    assert.equal(cleared.bannerMessage, null);
    assert.deepEqual(cleared.phase, { kind: "ready" });

    const actions: UiAction[] = [
      { type: "load_started" },
      { type: "dismiss_banner" },
    ];
    const finalState = actions.reduce(reduceUiState, saved);
    assert.deepEqual(finalState.phase, { kind: "loading" });
    assert.equal(finalState.bannerMessage, null);
  });
});

describe("filterProfiles", () => {
  const workProfile = makeManagedProfile({
    gcloud: {
      name: "acme-prod",
      account: "alice@acme.io",
      project: "billing-core-42",
      region: "europe-west1",
    },
    chromeResolution: {
      kind: "override",
      profile: makeChromeProfile({
        directory: "Profile 7",
        displayName: "Acme Corporate",
      }),
    },
  });

  const sandboxProfile = makeManagedProfile({
    gcloud: {
      name: "sandbox",
      account: null,
      project: null,
      region: null,
      zone: null,
    },
    chromeResolution: {
      kind: "will_create",
      directory: "gcloud-sandbox",
      displayName: "Sandbox Browser",
    },
  });

  const allProfiles: readonly ManagedProfileView[] = [
    workProfile,
    sandboxProfile,
  ];

  it("returns all profiles for empty or whitespace-only queries and handles empty list", () => {
    assert.deepEqual(filterProfiles([], ""), []);
    assert.deepEqual(filterProfiles([], "prod"), []);
    assert.deepEqual(filterProfiles(allProfiles, ""), allProfiles);
    assert.deepEqual(filterProfiles(allProfiles, "   \t\n "), allProfiles);
  });

  it("matches trimmed case-insensitively on gcloud name, account, project, and region", () => {
    assert.deepEqual(filterProfiles(allProfiles, "  ACME-PROD  "), [workProfile]);
    assert.deepEqual(filterProfiles(allProfiles, "ALICE@ACME"), [workProfile]);
    assert.deepEqual(filterProfiles(allProfiles, "billing-CORE"), [workProfile]);
    assert.deepEqual(filterProfiles(allProfiles, "EUROPE-WEST1"), [workProfile]);
  });

  it("matches Chrome directory and displayName for both existing and will_create resolutions", () => {
    assert.deepEqual(filterProfiles(allProfiles, "profile 7"), [workProfile]);
    assert.deepEqual(filterProfiles(allProfiles, "corporate"), [workProfile]);
    assert.deepEqual(filterProfiles(allProfiles, "gcloud-SANDBOX"), [sandboxProfile]);
    assert.deepEqual(filterProfiles(allProfiles, "sandbox browser"), [sandboxProfile]);
  });

  it("does not throw or falsely match null fields and returns empty on non-matching queries", () => {
    assert.deepEqual(filterProfiles(allProfiles, "null"), []);
    assert.deepEqual(filterProfiles(allProfiles, "nonexistent-xyz"), []);
  });
});

describe("getSelectedProfile", () => {
  it("returns null when dashboard or selection is missing or unmatched", () => {
    const initial = createInitialUiState();
    assert.equal(getSelectedProfile(initial), null);

    const selectedWithoutDash = reduceUiState(initial, {
      type: "select_profile",
      profileName: "work",
    });
    assert.equal(getSelectedProfile(selectedWithoutDash), null);

    const emptyDashState = reduceUiState(initial, {
      type: "dashboard_loaded",
      dashboard: makeDashboard([], null),
    });
    assert.equal(getSelectedProfile(emptyDashState), null);

    const prod = makeManagedProfile({ gcloud: { name: "prod" } });
    const unmatched = reduceUiState(
      reduceUiState(initial, {
        type: "dashboard_loaded",
        dashboard: makeDashboard([prod], "prod"),
      }),
      { type: "select_profile", profileName: "missing" },
    );
    assert.equal(getSelectedProfile(unmatched), null);
  });

  it("returns the matching ManagedProfileView when selected", () => {
    const dev = makeManagedProfile({ gcloud: { name: "dev" } });
    const prod = makeManagedProfile({ gcloud: { name: "prod" } });
    const loaded = reduceUiState(createInitialUiState(), {
      type: "dashboard_loaded",
      dashboard: makeDashboard([dev, prod], "prod"),
    });

    assert.equal(getSelectedProfile(loaded), prod);

    const switched = reduceUiState(loaded, {
      type: "select_profile",
      profileName: "dev",
    });
    assert.equal(getSelectedProfile(switched), dev);
  });
});

describe("formatAuthBadge", () => {
  it("formats valid auth with ADC ready as success and distinguishes adcValid=false", () => {
    const withAdc = formatAuthBadge(
      makeManagedProfile({
        authStatus: { kind: "valid", account: "a@b.com", adcValid: true },
      }),
    );
    assert.equal(withAdc.tone, "success");
    assert.ok(withAdc.label.trim().length > 0);
    assert.match(withAdc.label, /adc/i);

    const withoutAdc = formatAuthBadge(
      makeManagedProfile({
        authStatus: { kind: "valid", account: "a@b.com", adcValid: false },
      }),
    );
    assert.ok(withoutAdc.tone === "success" || withoutAdc.tone === "neutral");
    assert.ok(withoutAdc.label.trim().length > 0);
    assert.notEqual(withoutAdc.label, withAdc.label);
  });

  it("formats all needs_login reasons as warning with distinct human-readable labels", () => {
    const reasons = [
      "no_account",
      "account_not_logged_in",
      "token_expired",
      "adc_missing_or_expired",
    ] as const;

    const labels = reasons.map((reason) => {
      const badge = formatAuthBadge(
        makeManagedProfile({
          authStatus: {
            kind: "needs_login",
            reason,
            account: reason === "no_account" ? null : "a@b.com",
          },
        }),
      );
      assert.equal(badge.tone, "warning");
      assert.ok(badge.label.trim().length > 0);
      assert.notEqual(badge.label, reason);
      return badge.label;
    });

    assert.equal(new Set(labels).size, reasons.length);
  });

  it("formats unknown auth status as neutral", () => {
    const badge = formatAuthBadge(
      makeManagedProfile({
        authStatus: { kind: "unknown", detail: "gcloud timed out" },
      }),
    );
    assert.equal(badge.tone, "neutral");
    assert.ok(badge.label.trim().length > 0);
  });
});

describe("formatChromeBadge", () => {
  it("sets willCreate=true for will_create and non-existent override resolutions", () => {
    const willCreate = formatChromeBadge(
      makeManagedProfile({
        chromeResolution: {
          kind: "will_create",
          directory: "gcloud-staging",
          displayName: "gcloud-staging",
        },
      }),
    );
    assert.equal(willCreate.directory, "gcloud-staging");
    assert.equal(willCreate.willCreate, true);
    assert.ok(willCreate.label.trim().length > 0);

    const overrideMissing = formatChromeBadge(
      makeManagedProfile({
        chromeResolution: {
          kind: "override",
          profile: makeChromeProfile({
            directory: "CustomProfile",
            displayName: "Custom",
            existsOnDisk: false,
          }),
        },
      }),
    );
    assert.equal(overrideMissing.directory, "CustomProfile");
    assert.equal(overrideMissing.willCreate, true);
    assert.ok(overrideMissing.label.trim().length > 0);
  });

  it("sets willCreate=false for existing override, email_match, and name_match", () => {
    const cases: Extract<
      ChromeResolution,
      { readonly profile: ChromeProfile }
    >[] = [
      {
        kind: "override",
        profile: makeChromeProfile({
          directory: "Profile 2",
          displayName: "Pinned Work",
          existsOnDisk: true,
        }),
      },
      {
        kind: "email_match",
        profile: makeChromeProfile({
          directory: "Profile 3",
          displayName: "Email Match",
          existsOnDisk: true,
        }),
      },
      {
        kind: "name_match",
        profile: makeChromeProfile({
          directory: "Profile 4",
          displayName: "Name Match",
          existsOnDisk: false,
        }),
      },
    ];

    for (const chromeResolution of cases) {
      const badge = formatChromeBadge(makeManagedProfile({ chromeResolution }));
      assert.equal(badge.directory, chromeResolution.profile.directory);
      assert.equal(badge.willCreate, false);
      assert.ok(badge.label.trim().length > 0);
    }
  });
});

interface LocalProjectEntryContract {
  readonly projectId: string;
  readonly configName: string;
}

interface AccountProfileGroupContract {
  readonly groupId: string;
  readonly account: string | null;
  readonly displayLabel: string;
  readonly isActive: boolean;
  readonly primaryProfile: ManagedProfileView;
  readonly profiles: readonly ManagedProfileView[];
  readonly localProjects: readonly LocalProjectEntryContract[];
}

function resolveGroupProfilesByAccount(): (
  profiles: readonly ManagedProfileView[],
) => readonly AccountProfileGroupContract[] {
  const candidate: unknown = Reflect.get(
    uiStateModule,
    "groupProfilesByAccount",
  );
  assert.equal(
    typeof candidate,
    "function",
    "groupProfilesByAccount must be exported from ../src/ui/state.ts",
  );
  return candidate as (
    profiles: readonly ManagedProfileView[],
  ) => readonly AccountProfileGroupContract[];
}

function resolveFilterAccountGroups(): (
  groups: readonly AccountProfileGroupContract[],
  query: string,
) => readonly AccountProfileGroupContract[] {
  const candidate: unknown = Reflect.get(uiStateModule, "filterAccountGroups");
  assert.equal(
    typeof candidate,
    "function",
    "filterAccountGroups must be exported from ../src/ui/state.ts",
  );
  return candidate as (
    groups: readonly AccountProfileGroupContract[],
    query: string,
  ) => readonly AccountProfileGroupContract[];
}

describe("groupProfilesByAccount", () => {
  it("returns an empty array for 0 profiles", () => {
    const groupProfilesByAccount = resolveGroupProfilesByAccount();
    assert.deepEqual(groupProfilesByAccount([]), []);
  });

  it("groups configs sharing an account case-insensitively and populates localProjects", () => {
    const groupProfilesByAccount = resolveGroupProfilesByAccount();
    const defaultProfile = makeManagedProfile({
      gcloud: {
        name: "default",
        isActive: false,
        account: "Pmgraham@Gmail.com",
        project: "pmgraham-home-apps",
      },
    });
    const homeAppsProfile = makeManagedProfile({
      gcloud: {
        name: "home-apps",
        isActive: false,
        account: "pmgraham@gmail.com",
        project: "sola-scriptura-dev",
      },
    });

    const groups = groupProfilesByAccount([defaultProfile, homeAppsProfile]);
    assert.equal(groups.length, 1);
    const group = groups[0];
    assert.ok(group);
    assert.equal(group.isActive, false);
    assert.equal(group.primaryProfile, defaultProfile);
    assert.equal(group.account?.toLowerCase(), "pmgraham@gmail.com");
    assert.deepEqual(
      group.profiles.map((p) => p.gcloud.name),
      ["default", "home-apps"],
    );
    assert.deepEqual(group.localProjects, [
      { projectId: "pmgraham-home-apps", configName: "default" },
      { projectId: "sola-scriptura-dev", configName: "home-apps" },
    ]);
  });

  it("marks group active and sets primaryProfile to the active member when any member is active", () => {
    const groupProfilesByAccount = resolveGroupProfilesByAccount();
    const inactiveDefault = makeManagedProfile({
      gcloud: {
        name: "default",
        isActive: false,
        account: "pmgraham@gmail.com",
        project: "proj-a",
      },
    });
    const activeHomeApps = makeManagedProfile({
      gcloud: {
        name: "home-apps",
        isActive: true,
        account: "pmgraham@gmail.com",
        project: "proj-b",
      },
    });

    const groups = groupProfilesByAccount([inactiveDefault, activeHomeApps]);
    assert.equal(groups.length, 1);
    const group = groups[0];
    assert.ok(group);
    assert.equal(group.isActive, true);
    assert.equal(group.primaryProfile, activeHomeApps);
  });

  it("keeps account-less configs as separate groups with config:<name> groupId and <name> displayLabel", () => {
    const groupProfilesByAccount = resolveGroupProfilesByAccount();
    const sandboxB = makeManagedProfile({
      gcloud: {
        name: "sandbox-b",
        isActive: false,
        account: null,
        project: null,
      },
    });
    const sandboxA = makeManagedProfile({
      gcloud: {
        name: "sandbox-a",
        isActive: false,
        account: null,
        project: "local-proj",
      },
    });

    const groups = groupProfilesByAccount([sandboxB, sandboxA]);
    assert.equal(groups.length, 2);
    const first = groups[0];
    const second = groups[1];
    assert.ok(first && second);

    assert.equal(first.groupId, "config:sandbox-a");
    assert.equal(first.displayLabel, "sandbox-a");
    assert.equal(first.account, null);
    assert.equal(first.isActive, false);
    assert.equal(first.primaryProfile, sandboxA);
    assert.deepEqual(first.localProjects, [
      { projectId: "local-proj", configName: "sandbox-a" },
    ]);

    assert.equal(second.groupId, "config:sandbox-b");
    assert.equal(second.displayLabel, "sandbox-b");
    assert.equal(second.account, null);
    assert.equal(second.primaryProfile, sandboxB);
    assert.deepEqual(second.localProjects, []);
  });

  it("deduplicates localProjects by projectId and excludes null projects", () => {
    const groupProfilesByAccount = resolveGroupProfilesByAccount();
    const cfgA = makeManagedProfile({
      gcloud: {
        name: "cfg-a",
        account: "dev@example.com",
        project: "shared-proj",
      },
    });
    const cfgB = makeManagedProfile({
      gcloud: {
        name: "cfg-b",
        account: "dev@example.com",
        project: "shared-proj",
      },
    });
    const cfgC = makeManagedProfile({
      gcloud: {
        name: "cfg-c",
        account: "dev@example.com",
        project: null,
      },
    });
    const cfgD = makeManagedProfile({
      gcloud: {
        name: "cfg-d",
        account: "dev@example.com",
        project: "extra-proj",
      },
    });

    const groups = groupProfilesByAccount([cfgA, cfgB, cfgC, cfgD]);
    assert.equal(groups.length, 1);
    const group = groups[0];
    assert.ok(group);
    assert.equal(group.localProjects.length, 2);
    assert.deepEqual(
      group.localProjects.map((entry) => entry.projectId).sort(),
      ["extra-proj", "shared-proj"],
    );
    const extra = group.localProjects.find(
      (entry) => entry.projectId === "extra-proj",
    );
    assert.deepEqual(extra, { projectId: "extra-proj", configName: "cfg-d" });
  });

  it("sorts active group first, then alphabetically by displayLabel", () => {
    const groupProfilesByAccount = resolveGroupProfilesByAccount();
    const zeta = makeManagedProfile({
      gcloud: { name: "zeta-cfg", account: "zeta@example.com", isActive: false },
    });
    const alpha = makeManagedProfile({
      gcloud: { name: "alpha-cfg", account: "alpha@example.com", isActive: false },
    });
    const midOne = makeManagedProfile({
      gcloud: { name: "mid-one", account: "mid@example.com", isActive: false },
    });
    const midTwo = makeManagedProfile({
      gcloud: { name: "mid-two", account: "mid@example.com", isActive: true },
    });
    const betaLocal = makeManagedProfile({
      gcloud: { name: "beta-local", account: null, isActive: false },
    });

    const groups = groupProfilesByAccount([
      zeta,
      alpha,
      midOne,
      midTwo,
      betaLocal,
    ]);
    assert.deepEqual(
      groups.map((g) => g.displayLabel),
      ["mid@example.com", "alpha@example.com", "beta-local", "zeta@example.com"],
    );
    assert.equal(groups[0]?.isActive, true);
    assert.equal(groups[0]?.primaryProfile, midTwo);
  });
});

describe("filterAccountGroups", () => {
  function buildSampleGroups(): {
    readonly personalGroup: AccountProfileGroupContract;
    readonly sandboxGroup: AccountProfileGroupContract;
    readonly allGroups: readonly AccountProfileGroupContract[];
  } {
    const groupProfilesByAccount = resolveGroupProfilesByAccount();
    const defaultPersonal = makeManagedProfile({
      gcloud: {
        name: "default",
        isActive: true,
        account: "pmgraham@gmail.com",
        project: "home-core",
        region: "us-east1",
      },
      chromeResolution: {
        kind: "override",
        profile: makeChromeProfile({
          directory: "Profile 2",
          displayName: "Personal Browser",
          email: "pmgraham@gmail.com",
        }),
      },
    });
    const solaDev = makeManagedProfile({
      gcloud: {
        name: "sola-dev",
        isActive: false,
        account: "pmgraham@gmail.com",
        project: "sola-scriptura-dev",
        region: "europe-west4",
      },
      chromeResolution: {
        kind: "override",
        profile: makeChromeProfile({
          directory: "Profile 2",
          displayName: "Personal Browser",
          email: "pmgraham@gmail.com",
        }),
      },
    });
    const sandboxLocal = makeManagedProfile({
      gcloud: {
        name: "sandbox-local",
        isActive: false,
        account: null,
        project: null,
        region: null,
        zone: null,
      },
      chromeResolution: {
        kind: "will_create",
        directory: "gcloud-sandbox-local",
        displayName: "Sandbox Chrome",
      },
    });

    const allGroups = groupProfilesByAccount([
      defaultPersonal,
      solaDev,
      sandboxLocal,
    ]);
    const personalGroup = allGroups[0];
    const sandboxGroup = allGroups[1];
    assert.ok(personalGroup && sandboxGroup);
    return { personalGroup, sandboxGroup, allGroups };
  }

  it("returns all groups on empty or whitespace-only queries and handles empty lists", () => {
    const filterAccountGroups = resolveFilterAccountGroups();
    assert.deepEqual(filterAccountGroups([], ""), []);
    assert.deepEqual(filterAccountGroups([], "work"), []);

    const { allGroups } = buildSampleGroups();
    assert.deepEqual(filterAccountGroups(allGroups, ""), allGroups);
    assert.deepEqual(filterAccountGroups(allGroups, "   \t\n "), allGroups);
  });

  it("matches case-insensitively on account, displayLabel, and any member name, project, or region", () => {
    const filterAccountGroups = resolveFilterAccountGroups();
    const { personalGroup, sandboxGroup, allGroups } = buildSampleGroups();

    assert.deepEqual(filterAccountGroups(allGroups, "PMGRAHAM@GMAIL"), [
      personalGroup,
    ]);
    assert.deepEqual(filterAccountGroups(allGroups, "SANDBOX-LOCAL"), [
      sandboxGroup,
    ]);
    assert.deepEqual(filterAccountGroups(allGroups, "  SOLA-DEV  "), [
      personalGroup,
    ]);
    assert.deepEqual(filterAccountGroups(allGroups, "SCRIPTURA"), [
      personalGroup,
    ]);
    assert.deepEqual(filterAccountGroups(allGroups, "EUROPE-WEST4"), [
      personalGroup,
    ]);
  });

  it("matches case-insensitively on resolved Chrome directory and displayName and skips null fields", () => {
    const filterAccountGroups = resolveFilterAccountGroups();
    const { personalGroup, sandboxGroup, allGroups } = buildSampleGroups();

    assert.deepEqual(filterAccountGroups(allGroups, "profile 2"), [
      personalGroup,
    ]);
    assert.deepEqual(filterAccountGroups(allGroups, "personal browser"), [
      personalGroup,
    ]);
    assert.deepEqual(filterAccountGroups(allGroups, "GCLOUD-SANDBOX-LOCAL"), [
      sandboxGroup,
    ]);
    assert.deepEqual(filterAccountGroups(allGroups, "sandbox chrome"), [
      sandboxGroup,
    ]);
    assert.deepEqual(filterAccountGroups(allGroups, "null"), []);
    assert.deepEqual(filterAccountGroups(allGroups, "nonexistent-xyz"), []);
  });
});
