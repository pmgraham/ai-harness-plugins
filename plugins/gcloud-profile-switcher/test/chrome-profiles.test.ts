import assert from "node:assert/strict";
import type { SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import * as chromeProfilesModule from "../src/chrome-profiles.ts";
import {
  buildChromeLaunchArgs,
  buildChromeProfileIndex,
  discoverChromeProfiles,
  getDefaultChromeBinaryCandidates,
  getDefaultChromeUserDataDir,
  launchChromeProfile,
  parseChromeLocalState,
  resolveChromeBinary,
  resolveChromeProfileForGcloud,
} from "../src/chrome-profiles.ts";
import {
  ValidationError,
  type ChromeProfile,
  type GcloudProfile,
} from "../src/types.ts";

async function makeTempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "chrome-profiles-test-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeChromeProfile(
  overrides: Partial<ChromeProfile> & Pick<ChromeProfile, "directory">,
): ChromeProfile {
  return {
    directory: overrides.directory,
    displayName: overrides.displayName ?? overrides.directory,
    email: overrides.email ?? null,
    gaiaName: overrides.gaiaName ?? null,
    hostedDomain: overrides.hostedDomain ?? null,
    existsOnDisk: overrides.existsOnDisk ?? true,
  };
}

function makeGcloudProfile(
  overrides: Partial<GcloudProfile> & Pick<GcloudProfile, "name">,
): GcloudProfile {
  return {
    name: overrides.name,
    isActive: overrides.isActive ?? false,
    account: overrides.account ?? null,
    project: overrides.project ?? null,
    region: overrides.region ?? null,
    zone: overrides.zone ?? null,
  };
}

function normalizeSlashes(value: string): string {
  return value.replaceAll("\\", "/");
}

interface FakeChildProcess extends EventEmitter {
  pid?: number;
  unrefCalls: number;
  unref(): void;
}

function createFakeChild(options?: {
  pid?: number;
  emitError?: Error;
}): FakeChildProcess {
  const emitter = new EventEmitter() as FakeChildProcess;
  emitter.pid = options?.pid;
  emitter.unrefCalls = 0;
  emitter.unref = () => {
    emitter.unrefCalls += 1;
  };
  queueMicrotask(() => {
    if (options?.emitError) {
      emitter.emit("error", options.emitError);
    } else {
      emitter.emit("spawn");
    }
  });
  return emitter;
}

describe("getDefaultChromeUserDataDir", () => {
  it("returns platform-specific default paths for darwin, linux, and win32", () => {
    assert.equal(
      getDefaultChromeUserDataDir("darwin", "/Users/alice", {}),
      "/Users/alice/Library/Application Support/Google/Chrome",
    );

    assert.equal(
      getDefaultChromeUserDataDir("linux", "/home/alice", {}),
      "/home/alice/.config/google-chrome",
    );

    assert.equal(
      getDefaultChromeUserDataDir("linux", "/home/alice", {
        XDG_CONFIG_HOME: "/custom/config",
      }),
      "/custom/config/google-chrome",
    );

    assert.equal(
      getDefaultChromeUserDataDir("linux", "/home/alice", {
        XDG_CONFIG_HOME: "   ",
      }),
      "/home/alice/.config/google-chrome",
    );

    assert.equal(
      normalizeSlashes(
        getDefaultChromeUserDataDir("win32", "C:\\Users\\alice", {
          LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
        }),
      ),
      "C:/Users/alice/AppData/Local/Google/Chrome/User Data",
    );

    assert.equal(
      normalizeSlashes(
        getDefaultChromeUserDataDir("win32", "C:\\Users\\alice", {}),
      ),
      "C:/Users/alice/AppData/Local/Google/Chrome/User Data",
    );
  });

  it("returns a non-empty string when called with default arguments", () => {
    const defaultDir = getDefaultChromeUserDataDir();
    assert.equal(typeof defaultDir, "string");
    assert.ok(defaultDir.trim().length > 0);
  });
});

type GetDedicatedChromeUserDataDirFn = (
  platform?: NodeJS.Platform,
  homeDir?: string,
  env?: Readonly<Record<string, string | undefined>>,
) => string;

function requireGetDedicatedChromeUserDataDir(): GetDedicatedChromeUserDataDirFn {
  const candidate = (
    chromeProfilesModule as {
      readonly getDedicatedChromeUserDataDir?: GetDedicatedChromeUserDataDirFn;
    }
  ).getDedicatedChromeUserDataDir;
  if (typeof candidate !== "function") {
    assert.fail(
      "getDedicatedChromeUserDataDir must be exported from src/chrome-profiles.ts",
    );
  }
  return candidate;
}

describe("getDedicatedChromeUserDataDir", () => {
  it("returns platform-specific dedicated paths for darwin, linux, and win32", () => {
    const getDedicatedChromeUserDataDir = requireGetDedicatedChromeUserDataDir();

    assert.equal(
      getDedicatedChromeUserDataDir("darwin", "/Users/alice", {}),
      "/Users/alice/.config/gcloud-chrome-profiles",
    );

    assert.equal(
      getDedicatedChromeUserDataDir("linux", "/home/alice", {}),
      "/home/alice/.config/gcloud-chrome-profiles",
    );

    assert.equal(
      getDedicatedChromeUserDataDir("linux", "/home/alice", {
        XDG_CONFIG_HOME: "/custom/config",
      }),
      "/custom/config/gcloud-chrome-profiles",
    );

    assert.equal(
      getDedicatedChromeUserDataDir("linux", "/home/alice", {
        XDG_CONFIG_HOME: "   ",
      }),
      "/home/alice/.config/gcloud-chrome-profiles",
    );

    assert.equal(
      normalizeSlashes(
        getDedicatedChromeUserDataDir("win32", "C:\\Users\\alice", {
          LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
        }),
      ),
      "C:/Users/alice/AppData/Local/gcloud-chrome-profiles",
    );

    assert.equal(
      normalizeSlashes(
        getDedicatedChromeUserDataDir("win32", "C:\\Users\\alice", {}),
      ),
      "C:/Users/alice/AppData/Local/gcloud-chrome-profiles",
    );
  });

  it("returns a non-empty dedicated path with default args and rejects invalid homeDir", () => {
    const getDedicatedChromeUserDataDir = requireGetDedicatedChromeUserDataDir();

    const dedicatedDir = getDedicatedChromeUserDataDir();
    assert.equal(typeof dedicatedDir, "string");
    assert.ok(dedicatedDir.trim().length > 0);
    assert.ok(
      normalizeSlashes(dedicatedDir).endsWith("/gcloud-chrome-profiles"),
    );

    assert.throws(
      () => getDedicatedChromeUserDataDir("darwin", "", {}),
      ValidationError,
    );
    assert.throws(
      () => getDedicatedChromeUserDataDir("linux", "/bad\0home", {}),
      ValidationError,
    );
  });
});

describe("getDefaultChromeBinaryCandidates", () => {
  it("returns expected candidates for darwin, linux, and win32", () => {
    const darwin = getDefaultChromeBinaryCandidates("darwin", {});
    assert.ok(darwin.length > 0);
    assert.ok(
      darwin.includes(
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      ),
    );

    const linux = getDefaultChromeBinaryCandidates("linux", {});
    assert.ok(linux.length > 0);
    assert.ok(linux.includes("/usr/bin/google-chrome"));

    const win32 = getDefaultChromeBinaryCandidates("win32", {
      PROGRAMFILES: "C:\\Program Files",
      "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
      LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
    });
    assert.ok(win32.length > 0);
    assert.ok(
      win32.every((candidate) => candidate.toLowerCase().endsWith("chrome.exe")),
    );
    assert.ok(
      win32.some((candidate) =>
        normalizeSlashes(candidate).includes("Program Files/Google/Chrome"),
      ),
    );
  });

  it("returns non-empty string candidates with default arguments", () => {
    const candidates = getDefaultChromeBinaryCandidates();
    assert.ok(candidates.length > 0);
    assert.ok(candidates.every((c) => typeof c === "string" && c.length > 0));
  });
});

describe("parseChromeLocalState", () => {
  it("parses info_cache metadata, fallback display names, and existsOnDisk", () => {
    const raw = JSON.stringify({
      profile: {
        info_cache: {
          "Profile 1": {
            name: "Work",
            user_name: "alice@corp.com",
            gaia_name: "Alice Corp",
            hosted_domain: "corp.com",
          },
          "Profile 2": {
            name: "",
            shortcut_name: "Shortcut Name",
            gaia_name: "Ignored Gaia",
            user_name: "",
          },
          "Profile 3": {
            gaia_name: "Gaia Fallback",
          },
          "Profile 4": {},
        },
      },
    });

    const onDisk = new Set(["Profile 1", "Profile 3"]);
    const profiles = parseChromeLocalState(raw, onDisk);

    assert.equal(profiles.length, 4);
    const byDir = new Map(profiles.map((p) => [p.directory, p]));

    assert.deepEqual(byDir.get("Profile 1"), {
      directory: "Profile 1",
      displayName: "Work",
      email: "alice@corp.com",
      gaiaName: "Alice Corp",
      hostedDomain: "corp.com",
      existsOnDisk: true,
    });
    assert.deepEqual(byDir.get("Profile 2"), {
      directory: "Profile 2",
      displayName: "Shortcut Name",
      email: null,
      gaiaName: "Ignored Gaia",
      hostedDomain: null,
      existsOnDisk: false,
    });
    assert.deepEqual(byDir.get("Profile 3"), {
      directory: "Profile 3",
      displayName: "Gaia Fallback",
      email: null,
      gaiaName: "Gaia Fallback",
      hostedDomain: null,
      existsOnDisk: true,
    });
    assert.deepEqual(byDir.get("Profile 4"), {
      directory: "Profile 4",
      displayName: "Profile 4",
      email: null,
      gaiaName: null,
      hostedDomain: null,
      existsOnDisk: false,
    });
  });

  it("sorts Default first, then case-insensitively by displayName, then by directory", () => {
    const raw = JSON.stringify({
      profile: {
        info_cache: {
          "Profile 3": { name: "charlie" },
          "Profile 2": { name: "Beta" },
          "Profile 1": { name: "beta" },
          Default: { name: "Zebra" },
          "Profile 4": { name: "alpha" },
        },
      },
    });

    const profiles = parseChromeLocalState(raw);
    assert.deepEqual(
      profiles.map((p) => p.directory),
      ["Default", "Profile 4", "Profile 1", "Profile 2", "Profile 3"],
    );
  });

  it("handles 0 and 1 profiles and missing info_cache gracefully", () => {
    assert.deepEqual(parseChromeLocalState("{}"), []);
    assert.deepEqual(parseChromeLocalState(JSON.stringify({ profile: {} })), []);
    assert.deepEqual(
      parseChromeLocalState(JSON.stringify({ profile: { info_cache: {} } })),
      [],
    );
    assert.deepEqual(
      parseChromeLocalState(JSON.stringify({ profile: { info_cache: null } })),
      [],
    );

    const single = parseChromeLocalState(
      JSON.stringify({ profile: { info_cache: { Default: { name: "Main" } } } }),
      new Set(["Default"]),
    );
    assert.equal(single.length, 1);
    assert.equal(single[0]?.directory, "Default");
    assert.equal(single[0]?.displayName, "Main");
    assert.equal(single[0]?.existsOnDisk, true);
  });

  it("skips invalid, flag-like, and path-traversal directory keys", () => {
    const raw = JSON.stringify({
      profile: {
        info_cache: {
          "../evil": { name: "Traversal" },
          "../../etc/passwd": { name: "Traversal2" },
          "--flag": { name: "Flag" },
          "-short": { name: "ShortFlag" },
          "sub/dir": { name: "Slash" },
          "sub\\dir": { name: "Backslash" },
          " leading": { name: "LeadingSpace" },
          "": { name: "Empty" },
          "bad\0nul": { name: "NulByte" },
          "Profile 1": { name: "Valid Profile", user_name: "ok@example.com" },
        },
      },
    });

    const profiles = parseChromeLocalState(raw, new Set(["Profile 1"]));
    assert.deepEqual(
      profiles.map((p) => p.directory),
      ["Profile 1"],
    );
  });

  it("throws ValidationError on invalid JSON or non-object root", () => {
    const malformed = [
      "",
      "{not-json",
      "null",
      "[]",
      "42",
      "true",
      '"just a string"',
    ];

    for (const input of malformed) {
      assert.throws(() => parseChromeLocalState(input), ValidationError);
    }
  });
});

describe("buildChromeProfileIndex", () => {
  it("returns empty maps for empty input", () => {
    const index = buildChromeProfileIndex([]);
    assert.equal(index.byDirectory.size, 0);
    assert.equal(index.byEmailLower.size, 0);
    assert.equal(index.byNameLower.size, 0);
  });

  it("indexes profiles by directory, lowercased email, and lowercased displayName", () => {
    const p1 = makeChromeProfile({
      directory: "Default",
      displayName: "Personal Account",
      email: "Alice@Example.COM",
    });
    const p2 = makeChromeProfile({
      directory: "Profile 2",
      displayName: "Work Prod",
      email: null,
    });

    const index = buildChromeProfileIndex([p1, p2]);
    assert.equal(index.byDirectory.get("Default"), p1);
    assert.equal(index.byDirectory.get("Profile 2"), p2);
    assert.equal(index.byEmailLower.get("alice@example.com"), p1);
    assert.equal(index.byEmailLower.size, 1);
    assert.equal(index.byNameLower.get("personal account"), p1);
    assert.equal(index.byNameLower.get("work prod"), p2);
  });
});

describe("resolveChromeProfileForGcloud", () => {
  it("prioritizes override over email_match and name_match", () => {
    const emailProfile = makeChromeProfile({
      directory: "Profile 1",
      displayName: "Work",
      email: "dev@corp.com",
    });
    const overrideProfile = makeChromeProfile({
      directory: "Profile 9",
      displayName: "Dedicated Override",
      email: "other@corp.com",
    });
    const index = buildChromeProfileIndex([emailProfile, overrideProfile]);
    const gcloud = makeGcloudProfile({ name: "work", account: "dev@corp.com" });

    const resolution = resolveChromeProfileForGcloud(
      gcloud,
      index,
      "Profile 9",
    );
    assert.deepEqual(resolution, {
      kind: "override",
      profile: overrideProfile,
    });
  });

  it("returns synthetic existsOnDisk:false profile when override does not exist yet", () => {
    const index = buildChromeProfileIndex([]);
    const gcloud = makeGcloudProfile({ name: "staging" });

    const resolution = resolveChromeProfileForGcloud(
      gcloud,
      index,
      "gcloud-custom-staging",
    );
    assert.equal(resolution.kind, "override");
    assert.equal(resolution.profile.directory, "gcloud-custom-staging");
    assert.equal(resolution.profile.existsOnDisk, false);
    assert.equal(resolution.profile.email, null);
    assert.equal(resolution.profile.gaiaName, null);
    assert.equal(resolution.profile.hostedDomain, null);
    assert.ok(resolution.profile.displayName.length > 0);
  });

  it("rejects invalid override directories with ValidationError", () => {
    const index = buildChromeProfileIndex([]);
    const gcloud = makeGcloudProfile({ name: "work" });

    for (const bad of ["../escape", "--flag", "", "a/b", " leading"]) {
      assert.throws(
        () => resolveChromeProfileForGcloud(gcloud, index, bad),
        ValidationError,
      );
    }
  });

  it("matches by case-insensitive email before name_match", () => {
    const nameMatchProfile = makeChromeProfile({
      directory: "gcloud-work",
      displayName: "work",
      email: "wrong@corp.com",
    });
    const emailMatchProfile = makeChromeProfile({
      directory: "Profile 5",
      displayName: "Corp Identity",
      email: "Alice@Corp.COM",
    });
    const index = buildChromeProfileIndex([
      nameMatchProfile,
      emailMatchProfile,
    ]);
    const gcloud = makeGcloudProfile({
      name: "work",
      account: "alice@corp.com",
    });

    const resolution = resolveChromeProfileForGcloud(gcloud, index, null);
    assert.deepEqual(resolution, {
      kind: "email_match",
      profile: emailMatchProfile,
    });
  });

  it("matches by gcloud-<name> directory, <name> directory, or displayName case-insensitively", () => {
    const byPrefixedDir = makeChromeProfile({
      directory: "gcloud-prod",
      displayName: "Production",
    });
    const byDirectName = makeChromeProfile({
      directory: "Profile 2",
      displayName: "Sandbox",
    });
    const defaultProfile = makeChromeProfile({
      directory: "Default",
      displayName: "Person 1",
    });
    const index = buildChromeProfileIndex([
      defaultProfile,
      byPrefixedDir,
      byDirectName,
    ]);

    assert.deepEqual(
      resolveChromeProfileForGcloud(makeGcloudProfile({ name: "prod" }), index),
      { kind: "name_match", profile: byPrefixedDir },
    );

    assert.deepEqual(
      resolveChromeProfileForGcloud(
        makeGcloudProfile({ name: "sandbox" }),
        index,
      ),
      { kind: "name_match", profile: byDirectName },
    );

    assert.deepEqual(
      resolveChromeProfileForGcloud(
        makeGcloudProfile({ name: "default" }),
        index,
      ),
      { kind: "name_match", profile: defaultProfile },
    );
  });

  it("falls back to will_create with gcloud-<name> when no match exists", () => {
    const index = buildChromeProfileIndex([
      makeChromeProfile({
        directory: "Profile 1",
        displayName: "Unrelated",
        email: "someone@example.com",
      }),
    ]);
    const gcloud = makeGcloudProfile({
      name: "client-alpha",
      account: "new@client.com",
    });

    assert.deepEqual(resolveChromeProfileForGcloud(gcloud, index), {
      kind: "will_create",
      directory: "gcloud-client-alpha",
      displayName: "client-alpha",
    });
  });

  it("rejects invalid gcloud profile names on will_create synthesis", () => {
    const index = buildChromeProfileIndex([]);
    assert.throws(
      () =>
        resolveChromeProfileForGcloud(
          makeGcloudProfile({ name: "../escape" }),
          index,
        ),
      ValidationError,
    );
  });
});

describe("buildChromeLaunchArgs", () => {
  it("builds standard launch args with optional userDataDir and http/https url", () => {
    const minimal = buildChromeLaunchArgs("Profile 1");
    assert.ok(minimal.includes("--profile-directory=Profile 1"));
    assert.ok(minimal.includes("--no-first-run"));
    assert.ok(minimal.includes("--no-default-browser-check"));
    assert.ok(!minimal.some((arg) => arg.startsWith("--user-data-dir=")));

    const withAll = buildChromeLaunchArgs(
      "gcloud-work",
      "https://console.cloud.google.com/?project=my-proj",
      "/tmp/chrome-data",
    );
    assert.ok(withAll.includes("--profile-directory=gcloud-work"));
    assert.ok(withAll.includes("--user-data-dir=/tmp/chrome-data"));
    assert.ok(withAll.includes("--no-first-run"));
    assert.ok(withAll.includes("--no-default-browser-check"));
    assert.equal(
      withAll[withAll.length - 1],
      "https://console.cloud.google.com/?project=my-proj",
    );

    const withHttp = buildChromeLaunchArgs("Default", "http://localhost:8085/");
    assert.equal(withHttp[withHttp.length - 1], "http://localhost:8085/");
  });

  it("rejects invalid profileDirectory values with ValidationError", () => {
    for (const dir of ["", "../evil", "--flag", "a/b", "Default\0"]) {
      assert.throws(() => buildChromeLaunchArgs(dir), ValidationError);
    }
  });

  it("rejects disallowed URL schemes, flag-like URLs, and malformed URLs", () => {
    const badUrls = [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,<h1>hi</h1>",
      "ftp://example.com/file",
      "--remote-debugging-port=9222",
      "-flag",
      "not-a-valid-url",
      "https://example.com/\0injected",
    ];

    for (const url of badUrls) {
      assert.throws(() => buildChromeLaunchArgs("Default", url), ValidationError);
    }
  });

  it("rejects invalid userDataDir values containing NUL bytes", () => {
    assert.throws(
      () => buildChromeLaunchArgs("Default", null, "/tmp/chrome\0bad"),
      ValidationError,
    );
  });
});

describe("resolveChromeBinary", () => {
  it("returns configuredPath when it exists and throws explicitly when missing", () => {
    const resolved = resolveChromeBinary(
      "/opt/custom/chrome",
      "linux",
      (p) => p === "/opt/custom/chrome",
    );
    assert.equal(resolved, "/opt/custom/chrome");

    assert.throws(
      () =>
        resolveChromeBinary(
          "/opt/missing/chrome",
          "linux",
          (p) => p === "/usr/bin/google-chrome",
        ),
      Error,
    );
  });

  it("rejects invalid configuredPath values with ValidationError", () => {
    assert.throws(
      () => resolveChromeBinary("   ", "linux", () => true),
      ValidationError,
    );
    assert.throws(
      () => resolveChromeBinary("/usr/bin/chrome\0bad", "linux", () => true),
      ValidationError,
    );
  });

  it("selects the first existing platform candidate and throws when none exist", () => {
    const candidates = getDefaultChromeBinaryCandidates("linux", {});
    const target = candidates[candidates.length - 1];
    assert.ok(target !== undefined);

    const found = resolveChromeBinary(null, "linux", (p) => p === target, {});
    assert.equal(found, target);

    assert.throws(
      () => resolveChromeBinary(undefined, "linux", () => false, {}),
      Error,
    );
  });
});

describe("discoverChromeProfiles", () => {
  it("reads Local State cleanly and detects existsOnDisk for each profile", async (t) => {
    const userDataDir = await makeTempDir(t);
    await mkdir(join(userDataDir, "Default"));
    await mkdir(join(userDataDir, "Profile 1"));

    const localStatePath = join(userDataDir, "Local State");
    await writeFile(
      localStatePath,
      JSON.stringify({
        profile: {
          info_cache: {
            "Profile 2": { name: "Ghost Profile", user_name: "ghost@corp.com" },
            "Profile 1": { name: "Work", user_name: "alice@corp.com" },
            Default: { name: "Personal", user_name: "alice@gmail.com" },
          },
        },
      }),
      "utf8",
    );

    const result = await discoverChromeProfiles({ userDataDir });
    assert.equal(result.status.readable, true);
    assert.equal(result.status.userDataDir, userDataDir);
    assert.equal(result.status.localStatePath, localStatePath);
    assert.equal(result.status.reason, null);

    assert.deepEqual(
      result.profiles.map((p) => ({
        directory: p.directory,
        existsOnDisk: p.existsOnDisk,
      })),
      [
        { directory: "Default", existsOnDisk: true },
        { directory: "Profile 2", existsOnDisk: false },
        { directory: "Profile 1", existsOnDisk: true },
      ],
    );
  });

  it("degrades gracefully on ENOENT for Local State and scans fallback profile dirs", async (t) => {
    const userDataDir = await makeTempDir(t);
    await mkdir(join(userDataDir, "Default"));
    await mkdir(join(userDataDir, "Profile 2"));
    await mkdir(join(userDataDir, "gcloud-work"));
    await mkdir(join(userDataDir, "Crashpad"));
    await mkdir(join(userDataDir, "ShaderCache"));
    await writeFile(join(userDataDir, "Profile 99"), "not a directory", "utf8");

    const result = await discoverChromeProfiles({ userDataDir });
    assert.equal(result.status.readable, false);
    assert.ok(result.status.reason !== null && result.status.reason.length > 0);
    assert.deepEqual(
      result.profiles.map((p) => p.directory),
      ["Default", "gcloud-work", "Profile 2"],
    );
    assert.ok(result.profiles.every((p) => p.existsOnDisk === true));
  });

  it("degrades gracefully when userDataDir does not exist", async (t) => {
    const base = await makeTempDir(t);
    const missingDir = join(base, "no-chrome-here");

    const result = await discoverChromeProfiles({ userDataDir: missingDir });
    assert.equal(result.status.readable, false);
    assert.equal(result.status.userDataDir, missingDir);
    assert.ok(result.status.reason !== null && result.status.reason.length > 0);
    assert.deepEqual(result.profiles, []);
  });

  it("degrades gracefully on EACCES for Local State and malformed Local State JSON", async (t) => {
    const badJsonDir = await makeTempDir(t);
    await mkdir(join(badJsonDir, "gcloud-ops"));
    await writeFile(join(badJsonDir, "Local State"), "{corrupt", "utf8");

    const badJsonResult = await discoverChromeProfiles({
      userDataDir: badJsonDir,
    });
    assert.equal(badJsonResult.status.readable, false);
    assert.ok(
      badJsonResult.status.reason !== null &&
        badJsonResult.status.reason.length > 0,
    );
    assert.deepEqual(
      badJsonResult.profiles.map((p) => p.directory),
      ["gcloud-ops"],
    );

    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const permDir = await makeTempDir(t);
      await mkdir(join(permDir, "Default"));
      const localStatePath = join(permDir, "Local State");
      await writeFile(localStatePath, "{}", "utf8");
      await chmod(localStatePath, 0o000);
      t.after(async () => {
        await chmod(localStatePath, 0o644).catch(() => undefined);
      });

      const permResult = await discoverChromeProfiles({ userDataDir: permDir });
      assert.equal(permResult.status.readable, false);
      assert.ok(
        permResult.status.reason !== null &&
          permResult.status.reason.length > 0,
      );
      assert.deepEqual(
        permResult.profiles.map((p) => p.directory),
        ["Default"],
      );
    }
  });

  it("uses platform, homeDir, and env when userDataDir is omitted", async (t) => {
    const fakeHome = await makeTempDir(t);
    const expectedDir = getDefaultChromeUserDataDir("linux", fakeHome, {});
    await mkdir(join(expectedDir, "Default"), { recursive: true });

    const result = await discoverChromeProfiles({
      platform: "linux",
      homeDir: fakeHome,
      env: {},
    });
    assert.equal(result.status.userDataDir, expectedDir);
    assert.equal(result.status.readable, false);
    assert.deepEqual(
      result.profiles.map((p) => p.directory),
      ["Default"],
    );
  });

  it("does not duplicate EACCES or EPERM error code prefixes in status.reason", async (t) => {
    if (typeof process.getuid !== "function" || process.getuid() === 0) {
      return;
    }

    const localStateDir = await makeTempDir(t);
    const localStatePath = join(localStateDir, "Local State");
    await writeFile(localStatePath, "{}", "utf8");
    await chmod(localStatePath, 0o000);
    try {
      const fileResult = await discoverChromeProfiles({
        userDataDir: localStateDir,
      });
      assert.equal(fileResult.status.readable, false);
      assert.ok(fileResult.status.reason !== null);
      assert.match(fileResult.status.reason, /\b(?:EACCES|EPERM)\b/);
      assert.doesNotMatch(
        fileResult.status.reason,
        /\b(EACCES|EPERM):\s*\1:/i,
      );
    } finally {
      await chmod(localStatePath, 0o644).catch(() => undefined);
    }

    const blockedDir = await makeTempDir(t);
    await chmod(blockedDir, 0o000);
    try {
      const dirResult = await discoverChromeProfiles({
        userDataDir: blockedDir,
      });
      assert.equal(dirResult.status.readable, false);
      assert.ok(dirResult.status.reason !== null);
      assert.match(dirResult.status.reason, /\b(?:EACCES|EPERM)\b/);
      assert.doesNotMatch(dirResult.status.reason, /\b(EACCES|EPERM):\s*\1:/i);
    } finally {
      await chmod(blockedDir, 0o755).catch(() => undefined);
    }
  });
});

describe("launchChromeProfile", () => {
  it("spawns detached Chrome with validated args, stdio ignore, and calls unref", async () => {
    const calls: Array<{
      command: string;
      args: readonly string[];
      options: SpawnOptions;
    }> = [];
    let createdChild: FakeChildProcess | undefined;

    const result = await launchChromeProfile({
      profileDirectory: "gcloud-work",
      url: "https://console.cloud.google.com/?project=demo",
      userDataDir: "/tmp/chrome-user-data",
      chromeBinaryPath: "/opt/chrome/chrome",
      existsSyncFn: (p) => p === "/opt/chrome/chrome",
      spawnFn: (command, args, options) => {
        calls.push({ command, args, options });
        createdChild = createFakeChild({ pid: 4242 });
        return createdChild as never;
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.command, "/opt/chrome/chrome");
    assert.deepEqual(
      calls[0]?.args,
      buildChromeLaunchArgs(
        "gcloud-work",
        "https://console.cloud.google.com/?project=demo",
        "/tmp/chrome-user-data",
      ),
    );
    assert.equal(calls[0]?.options.detached, true);
    assert.equal(calls[0]?.options.stdio, "ignore");
    assert.equal(createdChild?.unrefCalls, 1);
    assert.equal(result.binaryPath, "/opt/chrome/chrome");
    assert.equal(result.profileDirectory, "gcloud-work");
    assert.equal(result.pid, 4242);
    assert.deepEqual(result.args, calls[0]?.args);
  });

  it("rejects loudly when spawnFn emits an error event or throws synchronously", async () => {
    await assert.rejects(
      () =>
        launchChromeProfile({
          profileDirectory: "Default",
          chromeBinaryPath: "/opt/chrome/chrome",
          existsSyncFn: () => true,
          spawnFn: () =>
            createFakeChild({
              emitError: Object.assign(new Error("spawn ENOENT"), {
                code: "ENOENT",
              }),
            }) as never,
        }),
      /spawn ENOENT/,
    );

    await assert.rejects(
      () =>
        launchChromeProfile({
          profileDirectory: "Default",
          chromeBinaryPath: "/opt/chrome/chrome",
          existsSyncFn: () => true,
          spawnFn: () => {
            throw new Error("sync spawn failure");
          },
        }),
      /sync spawn failure/,
    );
  });

  it("validates args and binary before calling spawnFn", async () => {
    let spawnCalled = false;
    const guardSpawn = () => {
      spawnCalled = true;
      return createFakeChild({ pid: 1 }) as never;
    };

    await assert.rejects(
      () =>
        launchChromeProfile({
          profileDirectory: "../escape",
          chromeBinaryPath: "/opt/chrome/chrome",
          existsSyncFn: () => true,
          spawnFn: guardSpawn,
        }),
      ValidationError,
    );

    await assert.rejects(
      () =>
        launchChromeProfile({
          profileDirectory: "Default",
          url: "javascript:alert(1)",
          chromeBinaryPath: "/opt/chrome/chrome",
          existsSyncFn: () => true,
          spawnFn: guardSpawn,
        }),
      ValidationError,
    );

    await assert.rejects(
      () =>
        launchChromeProfile({
          profileDirectory: "Default",
          chromeBinaryPath: "/opt/missing/chrome",
          existsSyncFn: () => false,
          spawnFn: guardSpawn,
        }),
      Error,
    );

    assert.equal(spawnCalled, false);
  });
});
