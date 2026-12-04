import {
  MAX_PROFILES,
  ValidationError,
  type ActivationResult,
  type AuthStatus,
  type ChromeProfile,
  type DashboardState,
  type ManagedProfileView,
} from "../types.ts";

export type UiPhase =
  | { readonly kind: "loading" }
  | { readonly kind: "ready" }
  | { readonly kind: "activating"; readonly profileName: string }
  | { readonly kind: "saving_config" }
  | { readonly kind: "error"; readonly message: string };

export type BannerTone = "success" | "error";

export interface BannerMessage {
  readonly tone: BannerTone;
  readonly text: string;
}

export interface UiState {
  readonly phase: UiPhase;
  readonly dashboard: DashboardState | null;
  readonly selectedProfileName: string | null;
  readonly filterQuery: string;
  readonly lastActivation: ActivationResult | null;
  readonly bannerMessage: BannerMessage | null;
}

export type UiAction =
  | { readonly type: "load_started" }
  | { readonly type: "dashboard_loaded"; readonly dashboard: DashboardState }
  | { readonly type: "select_profile"; readonly profileName: string }
  | { readonly type: "set_filter"; readonly query: string }
  | { readonly type: "activation_started"; readonly profileName: string }
  | {
      readonly type: "activation_succeeded";
      readonly result: ActivationResult;
      readonly dashboard: DashboardState;
    }
  | { readonly type: "saving_started" }
  | {
      readonly type: "config_saved";
      readonly dashboard: DashboardState;
      readonly message: string;
    }
  | { readonly type: "operation_failed"; readonly message: string }
  | { readonly type: "dismiss_banner" };

export type AuthBadgeTone = "success" | "warning" | "neutral";

export interface AuthBadge {
  readonly tone: AuthBadgeTone;
  readonly label: string;
}

export interface ChromeBadge {
  readonly label: string;
  readonly directory: string;
  readonly willCreate: boolean;
}

export interface LocalProjectEntry {
  readonly projectId: string;
  readonly configName: string;
}

export interface AccountProfileGroup {
  readonly groupId: string;
  readonly account: string | null;
  readonly displayLabel: string;
  readonly isActive: boolean;
  readonly primaryProfile: ManagedProfileView;
  readonly profiles: readonly ManagedProfileView[];
  readonly localProjects: readonly LocalProjectEntry[];
}

type NeedsLoginReason = Extract<
  AuthStatus,
  { readonly kind: "needs_login" }
>["reason"];

function assertObject(value: unknown, label: string): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError(`${label} must be a plain object`);
  }
}

function assertBoundedProfiles(
  profiles: unknown,
  label: string,
): readonly ManagedProfileView[] {
  if (!Array.isArray(profiles)) {
    throw new ValidationError(`${label} must be an array`);
  }
  if (profiles.length > MAX_PROFILES) {
    throw new ValidationError(
      `${label} exceeds maximum of ${MAX_PROFILES} entries`,
    );
  }
  return profiles as readonly ManagedProfileView[];
}

function assertDashboard(dashboard: unknown): DashboardState {
  assertObject(dashboard, "dashboard");
  const candidate = dashboard as DashboardState;
  assertBoundedProfiles(candidate.profiles, "dashboard.profiles");
  return candidate;
}

function assertString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new ValidationError(`${label} must be a string`);
  }
  return value;
}

function assertNonEmptyString(value: unknown, label: string): string {
  const str = assertString(value, label);
  if (str.trim().length === 0) {
    throw new ValidationError(`${label} must not be empty or whitespace`);
  }
  return str;
}

function buildProfileNameSet(
  profiles: readonly ManagedProfileView[],
): ReadonlySet<string> {
  const names = new Set<string>();
  for (const profile of profiles) {
    names.add(profile.gcloud.name);
  }
  return names;
}

function resolveSelectedProfileName(
  preferredName: string | null,
  dashboard: DashboardState,
): string | null {
  const names = buildProfileNameSet(dashboard.profiles);
  if (preferredName !== null && names.has(preferredName)) {
    return preferredName;
  }
  if (
    dashboard.activeProfileName !== null &&
    names.has(dashboard.activeProfileName)
  ) {
    return dashboard.activeProfileName;
  }
  const firstProfile = dashboard.profiles[0];
  return firstProfile !== undefined ? firstProfile.gcloud.name : null;
}

function formatActivationBanner(result: ActivationResult): BannerMessage {
  const outcome = result.oauthOutcome;
  if (outcome.status === "failed") {
    const detail = outcome.error.trim();
    const text =
      detail.length > 0
        ? `Activated "${result.profileName}", but OAuth failed: ${detail}`
        : `Activated "${result.profileName}", but OAuth failed`;
    return { tone: "error", text };
  }
  if (outcome.status === "skipped_valid") {
    return {
      tone: "success",
      text: `Activated "${result.profileName}" (credentials valid)`,
    };
  }
  if (outcome.status === "authenticated") {
    const adcText = outcome.adcUpdated
      ? "and updated ADC"
      : "and refreshed credentials";
    return {
      tone: "success",
      text: `Activated "${result.profileName}" ${adcText}`,
    };
  }
  const exhaustive: never = outcome;
  throw new ValidationError(
    `Unknown oauthOutcome status: ${JSON.stringify(exhaustive)}`,
  );
}

function handleDashboardLoaded(
  state: UiState,
  dashboard: DashboardState,
): UiState {
  const validDashboard = assertDashboard(dashboard);
  const bannerMessage =
    state.bannerMessage?.tone === "error" ? null : state.bannerMessage;
  return {
    ...state,
    phase: { kind: "ready" },
    dashboard: validDashboard,
    selectedProfileName: resolveSelectedProfileName(
      state.selectedProfileName,
      validDashboard,
    ),
    bannerMessage,
  };
}

function handleActivationSucceeded(
  state: UiState,
  result: ActivationResult,
  dashboard: DashboardState,
): UiState {
  assertObject(result, "result");
  assertObject(result.oauthOutcome, "result.oauthOutcome");
  const validDashboard = assertDashboard(dashboard);
  return {
    ...state,
    phase: { kind: "ready" },
    dashboard: validDashboard,
    selectedProfileName: resolveSelectedProfileName(
      result.profileName,
      validDashboard,
    ),
    lastActivation: result,
    bannerMessage: formatActivationBanner(result),
  };
}

function handleConfigSaved(
  state: UiState,
  dashboard: DashboardState,
  message: string,
): UiState {
  const validDashboard = assertDashboard(dashboard);
  const validMessage = assertString(message, "message");
  return {
    ...state,
    phase: { kind: "ready" },
    dashboard: validDashboard,
    selectedProfileName: resolveSelectedProfileName(
      state.selectedProfileName,
      validDashboard,
    ),
    bannerMessage: { tone: "success", text: validMessage },
  };
}

function handleDismissBanner(state: UiState): UiState {
  const nextPhase: UiPhase =
    state.phase.kind === "error" && state.dashboard !== null
      ? { kind: "ready" }
      : state.phase;
  return {
    ...state,
    phase: nextPhase,
    bannerMessage: null,
  };
}

export function createInitialUiState(): UiState {
  return {
    phase: { kind: "loading" },
    dashboard: null,
    selectedProfileName: null,
    filterQuery: "",
    lastActivation: null,
    bannerMessage: null,
  };
}

export function reduceUiState(state: UiState, action: UiAction): UiState {
  assertObject(state, "state");
  assertObject(action, "action");

  switch (action.type) {
    case "load_started":
      return { ...state, phase: { kind: "loading" } };
    case "dashboard_loaded":
      return handleDashboardLoaded(state, action.dashboard);
    case "select_profile": {
      const name = assertString(action.profileName, "profileName");
      return name.trim().length === 0
        ? state
        : { ...state, selectedProfileName: name };
    }
    case "set_filter":
      return { ...state, filterQuery: assertString(action.query, "query") };
    case "activation_started": {
      const profileName = assertNonEmptyString(
        action.profileName,
        "profileName",
      );
      return {
        ...state,
        phase: { kind: "activating", profileName },
        bannerMessage: null,
      };
    }
    case "activation_succeeded":
      return handleActivationSucceeded(state, action.result, action.dashboard);
    case "saving_started":
      return { ...state, phase: { kind: "saving_config" } };
    case "config_saved":
      return handleConfigSaved(state, action.dashboard, action.message);
    case "operation_failed": {
      const message = assertString(action.message, "message");
      return {
        ...state,
        phase: { kind: "error", message },
        bannerMessage: { tone: "error", text: message },
      };
    }
    case "dismiss_banner":
      return handleDismissBanner(state);
    default: {
      const exhaustive: never = action;
      throw new ValidationError(
        `Unsupported UI action: ${JSON.stringify(exhaustive)}`,
      );
    }
  }
}

function extractSearchableFields(profile: ManagedProfileView): readonly string[] {
  const fields: string[] = [profile.gcloud.name];
  if (profile.gcloud.account !== null) {
    fields.push(profile.gcloud.account);
  }
  if (profile.gcloud.project !== null) {
    fields.push(profile.gcloud.project);
  }
  if (profile.gcloud.region !== null) {
    fields.push(profile.gcloud.region);
  }
  if (profile.gcloud.zone !== null) {
    fields.push(profile.gcloud.zone);
  }

  const chrome = profile.chromeResolution;
  if (chrome.kind === "will_create") {
    fields.push(chrome.directory, chrome.displayName);
  } else {
    fields.push(chrome.profile.directory, chrome.profile.displayName);
  }
  return fields;
}

function matchesFilterQuery(
  profile: ManagedProfileView,
  normalizedQuery: string,
): boolean {
  const fields = extractSearchableFields(profile);
  for (const field of fields) {
    if (field.toLowerCase().includes(normalizedQuery)) {
      return true;
    }
  }
  return false;
}

export function filterProfiles(
  profiles: readonly ManagedProfileView[],
  query: string,
): readonly ManagedProfileView[] {
  const validProfiles = assertBoundedProfiles(profiles, "profiles");
  const normalizedQuery = assertString(query, "query").trim().toLowerCase();
  if (normalizedQuery.length === 0) {
    return [...validProfiles];
  }

  const matched: ManagedProfileView[] = [];
  for (const profile of validProfiles) {
    if (matchesFilterQuery(profile, normalizedQuery)) {
      matched.push(profile);
    }
  }
  return matched;
}

export function getSelectedProfile(state: UiState): ManagedProfileView | null {
  assertObject(state, "state");
  if (state.dashboard === null || state.selectedProfileName === null) {
    return null;
  }
  const selectedName = assertString(
    state.selectedProfileName,
    "selectedProfileName",
  );
  if (selectedName.trim().length === 0) {
    return null;
  }

  const validDashboard = assertDashboard(state.dashboard);
  for (const profile of validDashboard.profiles) {
    if (profile.gcloud.name === selectedName) {
      return profile;
    }
  }
  return null;
}

function formatNeedsLoginLabel(reason: NeedsLoginReason): string {
  switch (reason) {
    case "no_account":
      return "No account configured";
    case "account_not_logged_in":
      return "Sign-in required";
    case "token_expired":
      return "Session expired";
    case "adc_missing_or_expired":
      return "ADC login required";
    default: {
      const exhaustive: never = reason;
      throw new ValidationError(
        `Unsupported needs_login reason: ${String(exhaustive)}`,
      );
    }
  }
}

export function formatAuthBadge(profile: ManagedProfileView): AuthBadge {
  assertObject(profile, "profile");
  assertObject(profile.authStatus, "profile.authStatus");

  const status = profile.authStatus;
  switch (status.kind) {
    case "valid":
      return status.adcValid
        ? { tone: "success", label: "Authenticated (ADC ready)" }
        : { tone: "success", label: "Authenticated (ADC not synced)" };
    case "needs_login":
      return {
        tone: "warning",
        label: formatNeedsLoginLabel(status.reason),
      };
    case "unknown":
      return { tone: "neutral", label: "Auth status unknown" };
    default: {
      const exhaustive: never = status;
      throw new ValidationError(
        `Unsupported authStatus kind: ${JSON.stringify(exhaustive)}`,
      );
    }
  }
}

function resolveDisplayLabel(displayName: string, directory: string): string {
  const trimmed = displayName.trim();
  return trimmed.length > 0 ? trimmed : directory;
}

function buildChromeBadge(
  displayName: string,
  directory: string,
  suffix: string,
  willCreate: boolean,
): ChromeBadge {
  const name = resolveDisplayLabel(displayName, directory);
  return {
    label: `${name} (${suffix})`,
    directory,
    willCreate,
  };
}

function buildMatchedChromeBadge(
  chromeProfile: ChromeProfile,
  suffix: string,
  willCreate: boolean,
): ChromeBadge {
  assertObject(chromeProfile, "chromeResolution.profile");
  return buildChromeBadge(
    chromeProfile.displayName,
    chromeProfile.directory,
    suffix,
    willCreate,
  );
}

export function formatChromeBadge(profile: ManagedProfileView): ChromeBadge {
  assertObject(profile, "profile");
  assertObject(profile.chromeResolution, "profile.chromeResolution");

  const resolution = profile.chromeResolution;
  switch (resolution.kind) {
    case "will_create":
      return buildChromeBadge(
        resolution.displayName,
        resolution.directory,
        "will create",
        true,
      );
    case "override": {
      const willCreate = !resolution.profile.existsOnDisk;
      const suffix = willCreate ? "pinned, will create" : "pinned";
      return buildMatchedChromeBadge(resolution.profile, suffix, willCreate);
    }
    case "email_match":
      return buildMatchedChromeBadge(resolution.profile, "email match", false);
    case "name_match":
      return buildMatchedChromeBadge(resolution.profile, "name match", false);
    default: {
      const exhaustive: never = resolution;
      throw new ValidationError(
        `Unsupported chromeResolution kind: ${JSON.stringify(exhaustive)}`,
      );
    }
  }
}

function assertBoundedAccountGroups(
  groups: unknown,
  label: string,
): readonly AccountProfileGroup[] {
  if (!Array.isArray(groups)) {
    throw new ValidationError(`${label} must be an array`);
  }
  if (groups.length > MAX_PROFILES) {
    throw new ValidationError(
      `${label} exceeds maximum of ${MAX_PROFILES} entries`,
    );
  }
  return groups as readonly AccountProfileGroup[];
}

function collectLocalProjects(
  profiles: readonly ManagedProfileView[],
): readonly LocalProjectEntry[] {
  const seenProjectIds = new Set<string>();
  const entries: LocalProjectEntry[] = [];
  for (const profile of profiles) {
    const rawProject = profile.gcloud.project;
    if (rawProject === null) {
      continue;
    }
    const projectId = rawProject.trim();
    if (projectId.length === 0 || seenProjectIds.has(projectId)) {
      continue;
    }
    seenProjectIds.add(projectId);
    entries.push({ projectId, configName: profile.gcloud.name });
  }
  return entries;
}

function buildAccountProfileGroup(
  groupId: string,
  account: string | null,
  displayLabel: string,
  profiles: readonly ManagedProfileView[],
): AccountProfileGroup {
  const activeProfile = profiles.find((profile) => profile.gcloud.isActive);
  const firstProfile = profiles[0];
  if (firstProfile === undefined) {
    throw new ValidationError("Account group must contain at least one profile");
  }
  return {
    groupId,
    account,
    displayLabel,
    isActive: activeProfile !== undefined,
    primaryProfile: activeProfile ?? firstProfile,
    profiles,
    localProjects: collectLocalProjects(profiles),
  };
}

function compareAccountGroups(
  a: AccountProfileGroup,
  b: AccountProfileGroup,
): number {
  if (a.isActive !== b.isActive) {
    return a.isActive ? -1 : 1;
  }
  const labelA = a.displayLabel.toLowerCase();
  const labelB = b.displayLabel.toLowerCase();
  if (labelA < labelB) {
    return -1;
  }
  if (labelA > labelB) {
    return 1;
  }
  if (a.groupId < b.groupId) {
    return -1;
  }
  if (a.groupId > b.groupId) {
    return 1;
  }
  return 0;
}

export function groupProfilesByAccount(
  profiles: readonly ManagedProfileView[],
): readonly AccountProfileGroup[] {
  const validProfiles = assertBoundedProfiles(profiles, "profiles");
  if (validProfiles.length === 0) {
    return [];
  }

  const buckets = new Map<
    string,
    {
      readonly account: string | null;
      readonly displayLabel: string;
      readonly members: ManagedProfileView[];
    }
  >();

  for (const profile of validProfiles) {
    assertObject(profile, "profile");
    assertObject(profile.gcloud, "profile.gcloud");
    const trimmedAccount =
      profile.gcloud.account === null ? "" : profile.gcloud.account.trim();
    const hasAccount = trimmedAccount.length > 0;
    const groupId = hasAccount
      ? `account:${trimmedAccount.toLowerCase()}`
      : `config:${profile.gcloud.name}`;
    const existing = buckets.get(groupId);
    if (existing !== undefined) {
      existing.members.push(profile);
    } else {
      buckets.set(groupId, {
        account: hasAccount ? trimmedAccount : null,
        displayLabel: hasAccount ? trimmedAccount : profile.gcloud.name,
        members: [profile],
      });
    }
  }

  const groups: AccountProfileGroup[] = [];
  for (const [groupId, bucket] of buckets) {
    groups.push(
      buildAccountProfileGroup(
        groupId,
        bucket.account,
        bucket.displayLabel,
        bucket.members,
      ),
    );
  }
  return groups.sort(compareAccountGroups);
}

function matchesAccountGroupQuery(
  group: AccountProfileGroup,
  normalizedQuery: string,
): boolean {
  assertObject(group, "group");
  if (group.displayLabel.toLowerCase().includes(normalizedQuery)) {
    return true;
  }
  if (
    group.account !== null &&
    group.account.toLowerCase().includes(normalizedQuery)
  ) {
    return true;
  }
  for (const entry of group.localProjects) {
    if (
      entry.projectId.toLowerCase().includes(normalizedQuery) ||
      entry.configName.toLowerCase().includes(normalizedQuery)
    ) {
      return true;
    }
  }
  for (const profile of group.profiles) {
    if (matchesFilterQuery(profile, normalizedQuery)) {
      return true;
    }
  }
  return matchesFilterQuery(group.primaryProfile, normalizedQuery);
}

export function filterAccountGroups(
  groups: readonly AccountProfileGroup[],
  query: string,
): readonly AccountProfileGroup[] {
  const validGroups = assertBoundedAccountGroups(groups, "groups");
  const normalizedQuery = assertString(query, "query").trim().toLowerCase();
  if (normalizedQuery.length === 0) {
    return [...validGroups];
  }

  const matched: AccountProfileGroup[] = [];
  for (const group of validGroups) {
    if (matchesAccountGroupQuery(group, normalizedQuery)) {
      matched.push(group);
    }
  }
  return matched;
}
