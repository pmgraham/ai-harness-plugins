import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { ConfigStore } from "../src/config-store.ts";
import {
  MAX_PROFILES,
  ValidationError,
  createDefaultConfig,
} from "../src/types.ts";

async function makeTempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "gcloud-profile-switcher-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

describe("ConfigStore constructor and getConfigPath", () => {
  it("rejects empty, whitespace, NUL-containing, and non-string dataDir", () => {
    const invalid: unknown[] = [
      "",
      "   ",
      "\t\n",
      "/tmp/good\0bad",
      null,
      undefined,
      123,
      {},
    ];

    for (const candidate of invalid) {
      assert.throws(
        () => new ConfigStore(candidate as string),
        ValidationError,
      );
    }
  });

  it("resolves dataDir and appends config.json", () => {
    const store = new ConfigStore("./relative/./data-dir/");
    assert.equal(
      store.getConfigPath(),
      join(resolve("./relative/./data-dir/"), "config.json"),
    );
  });
});

describe("ConfigStore.load", () => {
  it("returns default config when dataDir or config.json does not exist", async (t) => {
    const base = await makeTempDir(t);
    const missingDirStore = new ConfigStore(join(base, "does-not-exist"));
    assert.deepEqual(await missingDirStore.load(), createDefaultConfig());

    const existingDirStore = new ConfigStore(base);
    assert.deepEqual(await existingDirStore.load(), createDefaultConfig());
  });

  it("loads a persisted valid configuration from disk", async (t) => {
    const dir = await makeTempDir(t);
    const store = new ConfigStore(dir);
    const expected = {
      version: 1 as const,
      profileMappings: { default: "Default", work: "Profile 2" },
      openConsoleOnSwitch: false,
      updateAdcOnAuth: false,
      lastAdcAccount: "user@example.com",
      chromeBinaryPath: "/usr/bin/google-chrome",
      chromeUserDataDir: "/tmp/chrome-data",
    };

    await writeFile(store.getConfigPath(), JSON.stringify(expected), "utf8");
    assert.deepEqual(await store.load(), expected);
  });

  it("fails closed on corrupted JSON or empty config file", async (t) => {
    const dir = await makeTempDir(t);
    const store = new ConfigStore(dir);

    await writeFile(store.getConfigPath(), "{corrupt json", "utf8");
    await assert.rejects(() => store.load(), Error);

    await writeFile(store.getConfigPath(), "", "utf8");
    await assert.rejects(() => store.load(), Error);
  });

  it("fails closed with ValidationError on invalid schema", async (t) => {
    const dir = await makeTempDir(t);
    const store = new ConfigStore(dir);

    await writeFile(
      store.getConfigPath(),
      JSON.stringify({ version: 99, profileMappings: {} }),
      "utf8",
    );
    await assert.rejects(() => store.load(), ValidationError);

    await writeFile(
      store.getConfigPath(),
      JSON.stringify({ version: 1, profileMappings: { work: "../escape" } }),
      "utf8",
    );
    await assert.rejects(() => store.load(), ValidationError);
  });

  it("fails closed on unreadable config path (EISDIR and EACCES)", async (t) => {
    const dir = await makeTempDir(t);
    const store = new ConfigStore(dir);

    await mkdir(store.getConfigPath());
    await assert.rejects(() => store.load(), Error);

    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const permDir = await makeTempDir(t);
      const permStore = new ConfigStore(permDir);
      const cfgPath = permStore.getConfigPath();
      await writeFile(cfgPath, JSON.stringify(createDefaultConfig()), "utf8");
      await chmod(cfgPath, 0o000);
      t.after(async () => {
        await chmod(cfgPath, 0o644).catch(() => undefined);
      });
      await assert.rejects(() => permStore.load(), Error);
    }
  });
});

describe("ConfigStore.save", () => {
  it("creates missing nested dataDir, writes atomically, and round-trips", async (t) => {
    const base = await makeTempDir(t);
    const nestedDir = join(base, "nested", "state");
    const store = new ConfigStore(nestedDir);

    const config = {
      ...createDefaultConfig(),
      profileMappings: { "work-prod": "gcloud-work-prod" },
      openConsoleOnSwitch: false,
      lastAdcAccount: "dev@example.com",
    };

    const saved = await store.save(config);
    assert.deepEqual(saved, config);
    assert.deepEqual(await store.load(), config);

    const entries = await readdir(nestedDir);
    assert.deepEqual(entries, ["config.json"]);

    const diskRaw = JSON.parse(await readFile(store.getConfigPath(), "utf8"));
    assert.deepEqual(diskRaw, config);
  });

  it("overwrites existing config cleanly without leaving temp files", async (t) => {
    const dir = await makeTempDir(t);
    const store = new ConfigStore(dir);

    await store.save({
      ...createDefaultConfig(),
      profileMappings: { first: "Profile 1" },
    });
    const updated = {
      ...createDefaultConfig(),
      profileMappings: { second: "Profile 2" },
      updateAdcOnAuth: false,
    };
    await store.save(updated);

    assert.deepEqual(await store.load(), updated);
    assert.deepEqual(await readdir(dir), ["config.json"]);
  });

  it("rejects invalid config and leaves existing file untouched", async (t) => {
    const dir = await makeTempDir(t);
    const store = new ConfigStore(dir);
    const valid = {
      ...createDefaultConfig(),
      profileMappings: { safe: "Default" },
    };
    await store.save(valid);

    const badVersion = { ...valid, version: 2 } as unknown as typeof valid;
    await assert.rejects(() => store.save(badVersion), ValidationError);

    const tooMany: Record<string, string> = {};
    for (let i = 0; i <= MAX_PROFILES; i += 1) {
      tooMany[`p-${i}`] = `Profile ${i}`;
    }
    await assert.rejects(
      () => store.save({ ...valid, profileMappings: tooMany }),
      ValidationError,
    );

    assert.deepEqual(await store.load(), valid);
    assert.deepEqual(await readdir(dir), ["config.json"]);
  });
});

describe("ConfigStore.setProfileMapping", () => {
  it("adds, updates, and removes profile mappings while preserving others", async (t) => {
    const dir = await makeTempDir(t);
    const store = new ConfigStore(dir);

    const added = await store.setProfileMapping("work", "Profile 1");
    assert.deepEqual(added.profileMappings, { work: "Profile 1" });

    await store.setProfileMapping("personal", "Default");
    const updated = await store.setProfileMapping("work", "gcloud-work");
    assert.deepEqual(updated.profileMappings, {
      work: "gcloud-work",
      personal: "Default",
    });

    const removed = await store.setProfileMapping("work", null);
    assert.deepEqual(removed.profileMappings, { personal: "Default" });
    assert.deepEqual((await store.load()).profileMappings, {
      personal: "Default",
    });

    const idempotent = await store.setProfileMapping("nonexistent", null);
    assert.deepEqual(idempotent.profileMappings, { personal: "Default" });
  });

  it("rejects invalid profile names and Chrome dirs without altering disk", async (t) => {
    const dir = await makeTempDir(t);
    const store = new ConfigStore(dir);
    await store.setProfileMapping("work", "Profile 1");

    await assert.rejects(
      () => store.setProfileMapping("INVALID_NAME", "Profile 2"),
      ValidationError,
    );
    await assert.rejects(
      () => store.setProfileMapping("--flag", "Profile 2"),
      ValidationError,
    );
    await assert.rejects(
      () => store.setProfileMapping("work", "../escape"),
      ValidationError,
    );
    await assert.rejects(
      () => store.setProfileMapping("work", "a/b"),
      ValidationError,
    );
    await assert.rejects(
      () => store.setProfileMapping("work", ""),
      ValidationError,
    );

    assert.deepEqual((await store.load()).profileMappings, {
      work: "Profile 1",
    });
  });

  it("fails closed when persisted config.json is corrupted", async (t) => {
    const dir = await makeTempDir(t);
    const store = new ConfigStore(dir);
    await writeFile(store.getConfigPath(), "{bad", "utf8");

    await assert.rejects(
      () => store.setProfileMapping("work", "Default"),
      Error,
    );
    assert.equal(await readFile(store.getConfigPath(), "utf8"), "{bad");
  });
});

describe("ConfigStore.updateSettings", () => {
  it("patches settings, preserves mappings, and allows clearing to null", async (t) => {
    const dir = await makeTempDir(t);
    const store = new ConfigStore(dir);
    await store.setProfileMapping("work", "Profile 1");

    const patched = await store.updateSettings({
      openConsoleOnSwitch: false,
      updateAdcOnAuth: false,
      lastAdcAccount: "dev@example.com",
      chromeBinaryPath: "/Applications/Chrome",
      chromeUserDataDir: "/tmp/chrome-user-data",
    });

    assert.deepEqual(patched, {
      version: 1,
      profileMappings: { work: "Profile 1" },
      openConsoleOnSwitch: false,
      updateAdcOnAuth: false,
      lastAdcAccount: "dev@example.com",
      chromeBinaryPath: "/Applications/Chrome",
      chromeUserDataDir: "/tmp/chrome-user-data",
    });

    const cleared = await store.updateSettings({
      lastAdcAccount: null,
      chromeBinaryPath: null,
      chromeUserDataDir: null,
    });
    assert.equal(cleared.lastAdcAccount, null);
    assert.equal(cleared.chromeBinaryPath, null);
    assert.equal(cleared.chromeUserDataDir, null);
    assert.equal(cleared.openConsoleOnSwitch, false);
    assert.deepEqual(cleared.profileMappings, { work: "Profile 1" });
    assert.deepEqual(await store.load(), cleared);
  });

  it("handles empty patch and rejects invalid patch types", async (t) => {
    const dir = await makeTempDir(t);
    const store = new ConfigStore(dir);
    const initial = await store.updateSettings({ openConsoleOnSwitch: false });

    const unchanged = await store.updateSettings({});
    assert.deepEqual(unchanged, initial);

    const invalidPatches: unknown[] = [
      { openConsoleOnSwitch: "false" },
      { updateAdcOnAuth: 1 },
      { lastAdcAccount: 42 },
      { chromeBinaryPath: {} },
      { chromeUserDataDir: [] },
    ];

    for (const patch of invalidPatches) {
      await assert.rejects(
        () => store.updateSettings(patch as never),
        ValidationError,
      );
    }

    assert.deepEqual(await store.load(), initial);
  });

  it("fails closed when persisted config.json is corrupted", async (t) => {
    const dir = await makeTempDir(t);
    const store = new ConfigStore(dir);
    await writeFile(store.getConfigPath(), "{broken", "utf8");

    await assert.rejects(
      () => store.updateSettings({ openConsoleOnSwitch: false }),
      Error,
    );
    assert.equal(await readFile(store.getConfigPath(), "utf8"), "{broken");
  });
});
