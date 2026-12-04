import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { runChromeOpener } from "../src/chrome-opener.ts";
import type {
  LaunchChromeProfileOptions,
  LaunchChromeProfileResult,
} from "../src/chrome-profiles.ts";
import { ValidationError } from "../src/types.ts";

const execFileAsync = promisify(execFile);
const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const CHROME_OPENER_PATH = resolve(TEST_DIR, "../src/chrome-opener.ts");
const IMPORT_SUBPROCESS_TIMEOUT_MS = 10_000;

interface RecordedLaunch {
  readonly calls: LaunchChromeProfileOptions[];
  readonly launchFn: (
    options: LaunchChromeProfileOptions,
  ) => Promise<LaunchChromeProfileResult>;
}

function createRecordingLaunchFn(
  resultOverrides?: Partial<LaunchChromeProfileResult>,
): RecordedLaunch {
  const calls: LaunchChromeProfileOptions[] = [];
  const launchFn = async (
    options: LaunchChromeProfileOptions,
  ): Promise<LaunchChromeProfileResult> => {
    calls.push(options);
    return {
      binaryPath:
        resultOverrides?.binaryPath ??
        options.chromeBinaryPath ??
        "/usr/bin/google-chrome",
      profileDirectory:
        resultOverrides?.profileDirectory ?? options.profileDirectory,
      args: resultOverrides?.args ?? [
        `--profile-directory=${options.profileDirectory}`,
        ...(options.url ? [options.url] : []),
      ],
      pid: resultOverrides?.pid ?? 4242,
    };
  };
  return { calls, launchFn };
}

describe("runChromeOpener happy paths", () => {
  it("delegates an https URL and profile dir to launchFn and returns its result", async () => {
    const url =
      "https://accounts.google.com/o/oauth2/auth?client_id=123&redirect_uri=http%3A%2F%2Flocalhost%3A8085%2F";
    const expectedResult: LaunchChromeProfileResult = {
      binaryPath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      profileDirectory: "Profile 2",
      args: ["--profile-directory=Profile 2", url],
      pid: 9001,
    };
    const { calls, launchFn } = createRecordingLaunchFn(expectedResult);

    const result = await runChromeOpener({
      argv: [url],
      env: { GCLOUD_CHROME_PROFILE_DIR: "Profile 2" },
      launchFn,
    });

    assert.deepEqual(result, expectedResult);
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call !== undefined);
    assert.equal(call.profileDirectory, "Profile 2");
    assert.equal(call.url, url);
    assert.equal(call.chromeBinaryPath, null);
    assert.equal(call.userDataDir, null);
  });

  it("accepts http localhost URLs and synthesized gcloud profile directories", async () => {
    const url = "http://localhost:8085/?code=oauth-token&state=xyz";
    const { calls, launchFn } = createRecordingLaunchFn();

    const result = await runChromeOpener({
      argv: [url],
      env: { GCLOUD_CHROME_PROFILE_DIR: "gcloud-work-prod" },
      launchFn,
    });

    assert.equal(result.profileDirectory, "gcloud-work-prod");
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call !== undefined);
    assert.equal(call.profileDirectory, "gcloud-work-prod");
    assert.equal(call.url, url);
  });

  it("forwards non-empty GCLOUD_CHROME_BINARY and GCLOUD_CHROME_USER_DATA_DIR", async () => {
    const url = "https://console.cloud.google.com/?project=demo-proj";
    const chromeBinary =
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const userDataDir = "/Users/alice/Library/Application Support/Google/Chrome";
    const { calls, launchFn } = createRecordingLaunchFn();

    await runChromeOpener({
      argv: [url],
      env: {
        GCLOUD_CHROME_PROFILE_DIR: "Default",
        GCLOUD_CHROME_BINARY: chromeBinary,
        GCLOUD_CHROME_USER_DATA_DIR: userDataDir,
      },
      launchFn,
    });

    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call !== undefined);
    assert.equal(call.profileDirectory, "Default");
    assert.equal(call.url, url);
    assert.equal(call.chromeBinaryPath, chromeBinary);
    assert.equal(call.userDataDir, userDataDir);
  });

  it("extracts URL from argv[0] even when trailing arguments are present", async () => {
    const url = "https://accounts.google.com/o/oauth2/v2/auth";
    const { calls, launchFn } = createRecordingLaunchFn();

    await runChromeOpener({
      argv: [url, "extra-arg-1", "--ignored"],
      env: { GCLOUD_CHROME_PROFILE_DIR: "Profile 1" },
      launchFn,
    });

    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call !== undefined);
    assert.equal(call.url, url);
  });

  it("accepts a 128-character valid Chrome profile dir and does not mutate frozen inputs", async () => {
    const maxLenDir = "P".repeat(128);
    const argv = Object.freeze(["https://console.cloud.google.com/"]);
    const env = Object.freeze({ GCLOUD_CHROME_PROFILE_DIR: maxLenDir });
    const { calls, launchFn } = createRecordingLaunchFn();

    await runChromeOpener({ argv, env, launchFn });

    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call !== undefined);
    assert.equal(call.profileDirectory, maxLenDir);
  });
});

describe("runChromeOpener optional env normalization", () => {
  it("normalizes undefined, empty, and whitespace-only optional env vars to null", async () => {
    const envVariants: ReadonlyArray<Readonly<Record<string, string | undefined>>> = [
      { GCLOUD_CHROME_PROFILE_DIR: "Default" },
      {
        GCLOUD_CHROME_PROFILE_DIR: "Default",
        GCLOUD_CHROME_BINARY: undefined,
        GCLOUD_CHROME_USER_DATA_DIR: undefined,
      },
      {
        GCLOUD_CHROME_PROFILE_DIR: "Default",
        GCLOUD_CHROME_BINARY: "",
        GCLOUD_CHROME_USER_DATA_DIR: "",
      },
      {
        GCLOUD_CHROME_PROFILE_DIR: "Default",
        GCLOUD_CHROME_BINARY: "   ",
        GCLOUD_CHROME_USER_DATA_DIR: "\t\n ",
      },
    ];

    for (const env of envVariants) {
      const { calls, launchFn } = createRecordingLaunchFn();
      await runChromeOpener({
        argv: ["https://accounts.google.com/"],
        env,
        launchFn,
      });

      assert.equal(calls.length, 1);
      const call = calls[0];
      assert.ok(call !== undefined);
      assert.strictEqual(call.chromeBinaryPath, null);
      assert.strictEqual(call.userDataDir, null);
    }
  });

  it("normalizes GCLOUD_CHROME_BINARY and GCLOUD_CHROME_USER_DATA_DIR independently", async () => {
    const binaryOnly = createRecordingLaunchFn();
    await runChromeOpener({
      argv: ["https://accounts.google.com/"],
      env: {
        GCLOUD_CHROME_PROFILE_DIR: "Default",
        GCLOUD_CHROME_BINARY: "/usr/bin/chromium",
        GCLOUD_CHROME_USER_DATA_DIR: "  ",
      },
      launchFn: binaryOnly.launchFn,
    });
    assert.strictEqual(binaryOnly.calls[0]?.chromeBinaryPath, "/usr/bin/chromium");
    assert.strictEqual(binaryOnly.calls[0]?.userDataDir, null);

    const dataDirOnly = createRecordingLaunchFn();
    await runChromeOpener({
      argv: ["https://accounts.google.com/"],
      env: {
        GCLOUD_CHROME_PROFILE_DIR: "Default",
        GCLOUD_CHROME_BINARY: "",
        GCLOUD_CHROME_USER_DATA_DIR: "/tmp/chrome-data",
      },
      launchFn: dataDirOnly.launchFn,
    });
    assert.strictEqual(dataDirOnly.calls[0]?.chromeBinaryPath, null);
    assert.strictEqual(dataDirOnly.calls[0]?.userDataDir, "/tmp/chrome-data");
  });
});

describe("runChromeOpener URL validation", () => {
  it("rejects missing, empty, and whitespace-only URLs with ValidationError", async () => {
    const invalidArgvs: ReadonlyArray<readonly string[]> = [
      [],
      [""],
      ["   "],
      ["\t\n"],
    ];

    for (const argv of invalidArgvs) {
      const { calls, launchFn } = createRecordingLaunchFn();
      await assert.rejects(
        () =>
          runChromeOpener({
            argv,
            env: { GCLOUD_CHROME_PROFILE_DIR: "Default" },
            launchFn,
          }),
        ValidationError,
      );
      assert.equal(calls.length, 0);
    }
  });

  it("rejects non-http/https URL schemes with ValidationError", async () => {
    const forbiddenSchemes = [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,<h1>nope</h1>",
      "chrome://settings",
      "ftp://example.com/resource",
    ];

    for (const url of forbiddenSchemes) {
      const { calls, launchFn } = createRecordingLaunchFn();
      await assert.rejects(
        () =>
          runChromeOpener({
            argv: [url],
            env: { GCLOUD_CHROME_PROFILE_DIR: "Default" },
            launchFn,
          }),
        ValidationError,
      );
      assert.equal(calls.length, 0);
    }
  });

  it("rejects flag injections and malformed URLs with ValidationError", async () => {
    const malformedUrls = [
      "--flag",
      "--user-data-dir=/tmp/evil",
      "-v",
      "not-a-url",
      "http://",
      "https://",
    ];

    for (const url of malformedUrls) {
      const { calls, launchFn } = createRecordingLaunchFn();
      await assert.rejects(
        () =>
          runChromeOpener({
            argv: [url],
            env: { GCLOUD_CHROME_PROFILE_DIR: "Default" },
            launchFn,
          }),
        ValidationError,
      );
      assert.equal(calls.length, 0);
    }
  });
});

describe("runChromeOpener GCLOUD_CHROME_PROFILE_DIR validation", () => {
  it("rejects missing, undefined, empty, and whitespace-only GCLOUD_CHROME_PROFILE_DIR", async () => {
    const invalidEnvs: ReadonlyArray<Readonly<Record<string, string | undefined>>> = [
      {},
      { GCLOUD_CHROME_PROFILE_DIR: undefined },
      { GCLOUD_CHROME_PROFILE_DIR: "" },
      { GCLOUD_CHROME_PROFILE_DIR: "   " },
      { GCLOUD_CHROME_PROFILE_DIR: "\t\n" },
    ];

    for (const env of invalidEnvs) {
      const { calls, launchFn } = createRecordingLaunchFn();
      await assert.rejects(
        () =>
          runChromeOpener({
            argv: ["https://accounts.google.com/"],
            env,
            launchFn,
          }),
        ValidationError,
      );
      assert.equal(calls.length, 0);
    }
  });

  it("rejects traversal, flags, whitespace padding, metacharacters, and over-length profile dirs", async () => {
    const invalidProfileDirs = [
      "../evil",
      "Profile 1/../evil",
      "nested/profile",
      "nested\\profile",
      "--flag",
      "--user-data-dir=/tmp/evil",
      "-f",
      " Profile 1",
      "Profile 1 ",
      "Profile 1; rm -rf /",
      "Profile$(whoami)",
      "P".repeat(129),
    ];

    for (const profileDir of invalidProfileDirs) {
      const { calls, launchFn } = createRecordingLaunchFn();
      await assert.rejects(
        () =>
          runChromeOpener({
            argv: ["https://accounts.google.com/"],
            env: { GCLOUD_CHROME_PROFILE_DIR: profileDir },
            launchFn,
          }),
        ValidationError,
      );
      assert.equal(calls.length, 0);
    }
  });
});

describe("runChromeOpener error propagation", () => {
  it("propagates rejected errors from launchFn without swallowing", async () => {
    const enoentError = Object.assign(new Error("spawn ENOENT"), {
      code: "ENOENT",
    });
    const epermError = Object.assign(new Error("spawn EPERM"), {
      code: "EPERM",
    });
    const timeoutError = new Error(
      "Timed out waiting for Chrome process to spawn after 10000ms",
    );
    const validationError = new ValidationError("invalid binary path");

    for (const failure of [
      enoentError,
      epermError,
      timeoutError,
      validationError,
    ]) {
      await assert.rejects(
        () =>
          runChromeOpener({
            argv: ["https://accounts.google.com/"],
            env: { GCLOUD_CHROME_PROFILE_DIR: "Default" },
            launchFn: async () => {
              throw failure;
            },
          }),
        (err: unknown) => err === failure,
      );
    }
  });

  it("propagates synchronous throws from launchFn as rejections", async () => {
    const syncError = new Error("synchronous spawn failure");
    const syncThrowLaunchFn = ((): Promise<LaunchChromeProfileResult> => {
      throw syncError;
    }) as unknown as (
      options: LaunchChromeProfileOptions,
    ) => Promise<LaunchChromeProfileResult>;

    await assert.rejects(
      () =>
        runChromeOpener({
          argv: ["https://accounts.google.com/"],
          env: { GCLOUD_CHROME_PROFILE_DIR: "Default" },
          launchFn: syncThrowLaunchFn,
        }),
      (err: unknown) => err === syncError,
    );
  });
});

describe("chrome-opener module import isolation", () => {
  it("does not execute CLI entrypoint as a side effect when imported", async () => {
    const moduleUrl = pathToFileURL(CHROME_OPENER_PATH).href;
    const script = [
      `const mod = await import(${JSON.stringify(moduleUrl)});`,
      `console.log(typeof mod.runChromeOpener);`,
    ].join(" ");

    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--no-warnings", "--experimental-strip-types", "--input-type=module", "-e", script],
      {
        env: { PATH: process.env["PATH"] ?? "" },
        timeout: IMPORT_SUBPROCESS_TIMEOUT_MS,
      },
    );

    assert.equal(stdout.trim(), "function");
    assert.equal(stderr, "");
  });
});
