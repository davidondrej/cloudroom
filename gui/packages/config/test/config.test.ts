import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadCliConfig } from "../src/cli.js";
import { loadCommonConfig } from "../src/common.js";
import { loadDatabaseConfig } from "../src/database.js";
import { loadDevAppConfig } from "../src/dev-app.js";
import { loadHostDaemonEntrypointConfig } from "../src/host-daemon-entrypoint.js";
import {
  loadHostDaemonConfig,
  loadHostDaemonConnectionConfig,
  loadHostDaemonStartConfig,
} from "../src/host-daemon.js";
import { parseProviderModelConfig } from "../src/inference-model.js";
import { loadLoggerConfig } from "../src/logger.js";
import {
  applyPackagedDesktopRuntimeEnv,
  resolveConfiguredDataDir,
  parsePortValue,
  resolvePortFromEnv,
  resolveRuntimeDataDir,
} from "../src/runtime.js";
import { loadServerPortConfig } from "../src/server-port.js";
import { loadServerConfig } from "../src/server.js";
import { loadViteDevConfig } from "../src/vite-dev.js";

async function importConfigModules(): Promise<void> {
  vi.resetModules();
  await Promise.all([
    import("../src/cli.js"),
    import("../src/common.js"),
    import("../src/database.js"),
    import("../src/dev-app.js"),
    import("../src/host-daemon-entrypoint.js"),
    import("../src/host-daemon.js"),
    import("../src/logger.js"),
    import("../src/objects.js"),
    import("../src/server-port.js"),
    import("../src/server-url.js"),
    import("../src/server.js"),
    import("../src/vite-dev.js"),
  ]);
}

function createServerRuntimeEnv(
  overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  return {
    ROOM_DATA_DIR: "/tmp/bb-data",
    ROOM_HOST_DAEMON_PORT: "5555",
    ROOM_SERVER_PORT: "4444",
    NODE_ENV: "development",
    OPENAI_API_KEY: "test-openai-key",
    ...overrides,
  };
}

function createHostDaemonRuntimeEnv(
  overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  return {
    ROOM_HOST_DAEMON_PORT: "5555",
    ROOM_SERVER_URL: "http://localhost:4444",
    NODE_ENV: "development",
    ...overrides,
  };
}

describe("config module boundaries", () => {
  it("does not validate environment at import time", async () => {
    await expect(importConfigModules()).resolves.toBeUndefined();
  });
});

describe("packaged Cloudroom runtime", () => {
  it("ignores BB connection settings without changing provider settings", () => {
    const env: NodeJS.ProcessEnv = {
      BB_DATA_DIR: "/Users/tester/.bb",
      BB_SERVER_PORT: "38886",
      BB_HOST_DAEMON_PORT: "38887",
      BB_SERVER_URL: "http://127.0.0.1:38886",
      BB_SERVER_BIND_HOST: "0.0.0.0",
      BB_HOST_ID: "host_bb",
      BB_HOST_ENROLL_KEY: "bb-key",
      BB_SERVER_HEADERS: '{"authorization":"bb-key"}',
      BB_THREAD_ID: "thr_bb",
      OPENAI_API_KEY: "provider-key",
      ROOM_LOG_LEVEL: "debug",
    };
    applyPackagedDesktopRuntimeEnv({ env, homeDir: "/Users/tester" });
    expect(env).toMatchObject({
      ROOM_DATA_DIR: path.normalize("/Users/tester/.gui-cloudroom"),
      ROOM_SERVER_PORT: "39886",
      ROOM_HOST_DAEMON_PORT: "39887",
      ROOM_SERVER_URL: "http://127.0.0.1:39886",
      ROOM_SERVER_BIND_HOST: "127.0.0.1",
      OPENAI_API_KEY: "provider-key",
      ROOM_LOG_LEVEL: "debug",
    });
    for (const key of [
      "ROOM_HOST_ID",
      "ROOM_HOST_ENROLL_KEY",
      "ROOM_SERVER_HEADERS",
      "ROOM_THREAD_ID",
    ]) {
      expect(env[key]).toBeUndefined();
    }
  });

  it("uses explicit Cloudroom settings consistently across desktop and child services", () => {
    const env: NodeJS.ProcessEnv = {
      ROOM_DATA_DIR: "~/cloudroom-test",
      ROOM_SERVER_URL: "http://localhost:49886",
      ROOM_HOST_DAEMON_PORT: "49887",
      BB_HOST_DAEMON_PORT: "38887",
    };
    applyPackagedDesktopRuntimeEnv({ env, homeDir: "/Users/tester" });
    const first = { ...env };
    applyPackagedDesktopRuntimeEnv({ env, homeDir: "/Users/tester" });
    expect(env).toEqual(first);
    expect(env).toMatchObject({
      ROOM_DATA_DIR: path.resolve("/Users/tester/cloudroom-test"),
      ROOM_SERVER_PORT: "49886",
      ROOM_HOST_DAEMON_PORT: "49887",
      ROOM_SERVER_URL: "http://127.0.0.1:49886",
    });
  });

  it.each([
    "https://remote.example",
    "http://localhost:1234/path",
    "http://user:password@localhost:1234",
  ])("rejects a non-local runtime URL: %s", (url) => {
    expect(() =>
      applyPackagedDesktopRuntimeEnv({
        env: { ROOM_SERVER_URL: url },
        homeDir: "/Users/tester",
      }),
    ).toThrow("ROOM_SERVER_URL must be a local");
  });
});

describe("common config", () => {
  it("uses the production data dir default in production", () => {
    expect(
      loadCommonConfig({
        env: {
          NODE_ENV: "production",
        },
        homeDir: "/Users/tester",
      }).ROOM_DATA_DIR,
    ).toBe(path.normalize("/Users/tester/.gui-cloudroom"));
  });

  it("requires repoRoot or ROOM_DATA_DIR for development data dir resolution", () => {
    expect(() =>
      loadCommonConfig({
        env: {
          NODE_ENV: "development",
        },
        homeDir: "/Users/tester",
      }),
    ).toThrow("repoRoot is required to resolve development ROOM_DATA_DIR");
  });

  it("resolves development defaults from the checkout instance", () => {
    const homeDir = "/Users/tester";
    const repoRoot = "/Users/tester/src/bb";

    expect(
      loadCommonConfig({
        env: {
          NODE_ENV: "development",
        },
        homeDir,
        repoRoot,
      }).ROOM_DATA_DIR,
    ).toBe(path.normalize("/Users/tester/.gui-cloudroom-dev/src-bb-9039de53a76a"));
  });

  it("expands home-directory overrides for ROOM_DATA_DIR", () => {
    expect(
      loadCommonConfig({
        env: {
          ROOM_DATA_DIR: "~/custom-bb",
          NODE_ENV: "production",
        },
      }).ROOM_DATA_DIR,
    ).toBe(path.join(os.homedir(), "custom-bb"));
  });

  it.runIf(process.platform === "win32")(
    "expands a home-directory override written with a backslash on Windows",
    () => {
      expect(
        loadCommonConfig({
          env: {
            ROOM_DATA_DIR: "~\\custom-bb",
            NODE_ENV: "production",
          },
        }).ROOM_DATA_DIR,
      ).toBe(path.join(os.homedir(), "custom-bb"));
    },
  );

  it("rejects whitespace-only ROOM_DATA_DIR overrides", () => {
    expect(() =>
      loadCommonConfig({
        env: {
          ROOM_DATA_DIR: "   ",
          NODE_ENV: "production",
        },
      }),
    ).toThrow("ROOM_DATA_DIR must not be empty");
  });

  it("rejects unsupported ROOM_LOG_LEVEL overrides", () => {
    expect(() =>
      loadCommonConfig({
        env: {
          ROOM_LOG_LEVEL: "bogus",
          NODE_ENV: "production",
        },
      }),
    ).toThrow(/ROOM_LOG_LEVEL/u);
  });
});

describe("data-dir helpers", () => {
  it("expands a bare home-directory override", () => {
    expect(
      resolveConfiguredDataDir({
        defaultDataDir: path.join(os.homedir(), ".bb"),
        env: {
          ROOM_DATA_DIR: "~",
        },
        homeDir: os.homedir(),
      }),
    ).toBe(os.homedir());
  });

  it("rejects whitespace-only data dir overrides", () => {
    expect(() =>
      resolveConfiguredDataDir({
        defaultDataDir: path.join(os.homedir(), ".bb"),
        env: {
          ROOM_DATA_DIR: " ",
        },
        homeDir: os.homedir(),
      }),
    ).toThrow("ROOM_DATA_DIR must not be empty");
  });

  it("resolves development defaults from the current checkout instance", () => {
    const homeDir = "/Users/tester";
    const repoRoot = "/Users/tester/src/bb";

    expect(
      resolveRuntimeDataDir({
        env: {},
        homeDir,
        mode: "dev",
        repoRoot,
      }),
    ).toBe(path.normalize("/Users/tester/.gui-cloudroom-dev/src-bb-9039de53a76a"));
  });

  it("keeps the legacy fallback label for degenerate checkout labels", () => {
    expect(
      resolveRuntimeDataDir({
        env: {},
        homeDir: "/Users/tester",
        mode: "dev",
        repoRoot: "/Users/tester/---",
      }),
    ).toBe(path.normalize("/Users/tester/.gui-cloudroom-dev/worktree-41987f975862"));
  });
});

describe("port helpers", () => {
  it("accepts the TCP port boundary values", () => {
    expect(
      parsePortValue({
        name: "ROOM_SERVER_PORT",
        rawPort: "1",
      }),
    ).toBe(1);
    expect(
      parsePortValue({
        name: "ROOM_SERVER_PORT",
        rawPort: "65535",
      }),
    ).toBe(65_535);
  });

  it("rejects malformed or out-of-range port values", () => {
    for (const rawPort of [
      "",
      " ",
      "0",
      "-1",
      "65536",
      "70000",
      "abc",
      "08",
      "4444.0",
      " 4444",
      "4444 ",
    ]) {
      expect(() =>
        parsePortValue({
          name: "ROOM_SERVER_PORT",
          rawPort,
        }),
      ).toThrow("ROOM_SERVER_PORT must be a valid TCP port");
    }
  });

  it("uses the default port only when the env var is unset", () => {
    expect(
      resolvePortFromEnv({
        defaultPort: 4444,
        env: {},
        name: "ROOM_SERVER_PORT",
      }),
    ).toBe(4444);

    expect(() =>
      resolvePortFromEnv({
        defaultPort: 4444,
        env: {
          ROOM_SERVER_PORT: "",
        },
        name: "ROOM_SERVER_PORT",
      }),
    ).toThrow("ROOM_SERVER_PORT must be a valid TCP port");
  });

  it("rejects whitespace-padded port env values through every port loader path", () => {
    expect(() =>
      loadServerPortConfig({
        env: {
          ROOM_SERVER_PORT: " 4444",
          NODE_ENV: "development",
        },
      }),
    ).toThrow("ROOM_SERVER_PORT must be a valid TCP port");

    expect(() =>
      resolvePortFromEnv({
        defaultPort: 4444,
        env: {
          ROOM_SERVER_PORT: " 4444",
        },
        name: "ROOM_SERVER_PORT",
      }),
    ).toThrow("ROOM_SERVER_PORT must be a valid TCP port");

    expect(() =>
      loadCliConfig({
        env: { ROOM_HOST_DAEMON_PORT: " 5555" },
      }),
    ).toThrow("ROOM_HOST_DAEMON_PORT must be a valid TCP port");
  });
});

describe("consumer-specific config", () => {
  it("builds server config from explicit runtime env", () => {
    const serverConfig = loadServerConfig({
      env: createServerRuntimeEnv({
        ROOM_APP_URL: undefined,
        ROOM_APP_VERSION: undefined,
        ROOM_EXTERNAL_URL: undefined,
        ROOM_FF_PLACEHOLDER: undefined,
        ROOM_INFERENCE: undefined,
        ROOM_INFERENCE_FALLBACK: undefined,
        ROOM_TRANSCRIPTION: undefined,
      }),
    });

    expect(serverConfig.ROOM_SERVER_PORT).toBe(4444);
    expect(serverConfig.ROOM_HOST_DAEMON_PORT).toBe(5555);
    expect(serverConfig.databasePath).toBe(
      path.resolve("/tmp/bb-data/cloudroom.db"),
    );
    expect(serverConfig.ROOM_APP_URL).toBe("");
    expect(serverConfig.ROOM_APP_SURFACE).toBe("web");
    expect(serverConfig.ROOM_APP_VERSION).toBe("0.0.0-dev");
    expect(serverConfig.ROOM_EXTERNAL_URL).toBe("");
    expect(serverConfig.ROOM_INFERENCE).toBe("codex/gpt-5.6-luna");
    expect(serverConfig.ROOM_INFERENCE_FALLBACK).toBe("codex/gpt-5.6-luna");
    expect(serverConfig.ROOM_TRANSCRIPTION).toBe("codex/gpt-transcribe");
    expect(serverConfig.OPENAI_API_KEY).toBe("test-openai-key");
    expect(serverConfig.featureFlags).toEqual({
      placeholder: false,
      timelineWindowEventBudget: 1_500,
    });
  });

  it("carries the launcher's server launch id only when it is set", () => {
    expect(
      loadServerConfig({
        env: createServerRuntimeEnv({ ROOM_SERVER_LAUNCH_ID: undefined }),
      }),
    ).not.toHaveProperty("ROOM_SERVER_LAUNCH_ID");
    expect(
      loadServerConfig({
        env: createServerRuntimeEnv({ ROOM_SERVER_LAUNCH_ID: "launch-123" }),
      }).ROOM_SERVER_LAUNCH_ID,
    ).toBe("launch-123");
  });

  it("defaults the server bind host to loopback", () => {
    const serverConfig = loadServerConfig({
      env: createServerRuntimeEnv({
        ROOM_SERVER_BIND_HOST: undefined,
      }),
    });

    expect(serverConfig.ROOM_SERVER_BIND_HOST).toBe("127.0.0.1");
  });

  it("honors an explicit wildcard server bind host", () => {
    const serverConfig = loadServerConfig({
      env: createServerRuntimeEnv({
        ROOM_SERVER_BIND_HOST: "0.0.0.0",
      }),
    });

    expect(serverConfig.ROOM_SERVER_BIND_HOST).toBe("0.0.0.0");
  });

  it.each([
    ["::1", "::1"],
    ["[::1]", "::1"],
    ["127.24.10.2", "127.24.10.2"],
  ])("accepts the loopback server bind host %s", (host, expected) => {
    const serverConfig = loadServerConfig({
      env: createServerRuntimeEnv({
        ROOM_SERVER_BIND_HOST: host,
      }),
    });

    expect(serverConfig.ROOM_SERVER_BIND_HOST).toBe(expected);
  });

  it("rejects an unsupported server bind host", () => {
    expect(() =>
      loadServerConfig({
        env: createServerRuntimeEnv({
          ROOM_SERVER_BIND_HOST: "localhost",
        }),
      }),
    ).toThrow(/ROOM_SERVER_BIND_HOST/u);
  });

  it("defaults caller auth to required", () => {
    const serverConfig = loadServerConfig({
      env: createServerRuntimeEnv({ ROOM_CALLER_AUTH: undefined }),
    });

    expect(serverConfig.ROOM_CALLER_AUTH).toBe("required");
  });

  it("honors the explicit local caller auth mode", () => {
    expect(
      loadServerConfig({
        env: createServerRuntimeEnv({ ROOM_CALLER_AUTH: "local" }),
      }).ROOM_CALLER_AUTH,
    ).toBe("local");
  });

  it("honors the legacy caller auth variable", () => {
    expect(
      loadServerConfig({
        env: createServerRuntimeEnv({
          ROOM_CALLER_AUTH: undefined,
          BB_CALLER_AUTH: "local",
        }),
      }).ROOM_CALLER_AUTH,
    ).toBe("local");
  });

  it("rejects an invalid caller auth mode", () => {
    expect(() =>
      loadServerConfig({
        env: createServerRuntimeEnv({ ROOM_CALLER_AUTH: "open" }),
      }),
    ).toThrow(/ROOM_CALLER_AUTH.*local.*required/u);
  });

  it("parses the placeholder feature flag from env", () => {
    const serverConfig = loadServerConfig({
      env: createServerRuntimeEnv({
        ROOM_FF_PLACEHOLDER: "true",
      }),
    });

    expect(serverConfig.featureFlags.placeholder).toBe(true);
  });

  it("parses the timeline window event budget from env", () => {
    const serverConfig = loadServerConfig({
      env: createServerRuntimeEnv({
        ROOM_FF_TIMELINE_WINDOW_EVENT_BUDGET: "4000",
      }),
    });

    expect(serverConfig.featureFlags.timelineWindowEventBudget).toBe(4000);
  });

  it("rejects a non-positive timeline window event budget", () => {
    expect(() =>
      loadServerConfig({
        env: createServerRuntimeEnv({
          ROOM_FF_TIMELINE_WINDOW_EVENT_BUDGET: "0",
        }),
      }),
    ).toThrow(/positive integer/);
  });

  it("rejects invalid feature flag booleans in server config", () => {
    expect(() =>
      loadServerConfig({
        env: createServerRuntimeEnv({
          ROOM_FF_PLACEHOLDER: "not-bool",
        }),
      }),
    ).toThrow(/ROOM_FF_PLACEHOLDER/u);
  });

  it("uses 0.0.0-dev as the default ROOM_APP_VERSION in production", () => {
    const serverConfig = loadServerConfig({
      env: createServerRuntimeEnv({
        ROOM_APP_VERSION: undefined,
        NODE_ENV: "production",
      }),
    });

    expect(serverConfig.ROOM_APP_VERSION).toBe("0.0.0-dev");
  });

  it("honors an explicit ROOM_APP_VERSION env override", () => {
    const serverConfig = loadServerConfig({
      env: createServerRuntimeEnv({
        ROOM_APP_VERSION: "0.1.2",
        NODE_ENV: "production",
      }),
    });

    expect(serverConfig.ROOM_APP_VERSION).toBe("0.1.2");
  });

  it("parses the internal app surface marker for server telemetry", () => {
    const serverConfig = loadServerConfig({
      env: createServerRuntimeEnv({
        ROOM_APP_SURFACE: "desktop",
        NODE_ENV: "production",
      }),
    });

    expect(serverConfig.ROOM_APP_SURFACE).toBe("desktop");

    expect(() =>
      loadServerConfig({
        env: createServerRuntimeEnv({
          ROOM_APP_SURFACE: "mobile",
          NODE_ENV: "production",
        }),
      }),
    ).toThrow("ROOM_APP_SURFACE must be one of desktop, web");
  });

  it("lets tooling read the server port without validating unrelated server env", () => {
    const serverPortConfig = loadServerPortConfig({
      env: {
        ROOM_EXTERNAL_URL: "not-a-url",
        ROOM_SERVER_PORT: "4444",
        NODE_ENV: "development",
      },
    });

    expect(serverPortConfig.ROOM_SERVER_PORT).toBe(4444);
  });

  it("validates server port env at loader call time", () => {
    expect(() =>
      loadServerPortConfig({
        env: {
          NODE_ENV: "development",
        },
      }),
    ).toThrow(/ROOM_SERVER_PORT/u);
  });

  it("derives the database path from data dir without validating unrelated server env", () => {
    const databaseConfig = loadDatabaseConfig({
      env: {
        ROOM_DATA_DIR: "/tmp/bb-data",
        ROOM_EXTERNAL_URL: "not-a-url",
        NODE_ENV: "development",
      },
    });

    expect(databaseConfig.databasePath).toBe(
      path.resolve("/tmp/bb-data/cloudroom.db"),
    );
  });

  it("requires provider/model format for ROOM_INFERENCE", () => {
    expect(() =>
      loadServerConfig({
        env: createServerRuntimeEnv({
          ROOM_INFERENCE: "gpt-4o-mini",
        }),
      }),
    ).toThrow(/ROOM_INFERENCE/u);
  });

  it("requires provider/model format for ROOM_INFERENCE_FALLBACK", () => {
    expect(() =>
      loadServerConfig({
        env: createServerRuntimeEnv({
          ROOM_INFERENCE_FALLBACK: "gpt-5.4-mini",
        }),
      }),
    ).toThrow(/ROOM_INFERENCE_FALLBACK/u);
  });

  it("loads an explicit inference fallback model", () => {
    const serverConfig = loadServerConfig({
      env: createServerRuntimeEnv({
        ROOM_INFERENCE_FALLBACK: "anthropic/claude-haiku-4-5",
      }),
    });

    expect(serverConfig.ROOM_INFERENCE_FALLBACK).toBe(
      "anthropic/claude-haiku-4-5",
    );
  });

  it("requires provider/model format for ROOM_TRANSCRIPTION", () => {
    expect(() =>
      loadServerConfig({
        env: createServerRuntimeEnv({
          ROOM_TRANSCRIPTION: "gpt-4o-mini-transcribe",
        }),
      }),
    ).toThrow(/ROOM_TRANSCRIPTION/u);
  });

  it("requires a valid server URL for the daemon and CLI", () => {
    const env = createHostDaemonRuntimeEnv({
      ROOM_SERVER_URL: "http://localhost:9999",
    });
    const hostDaemonConfig = loadHostDaemonConnectionConfig({ env });
    const cliConfig = loadCliConfig({ env });

    expect(hostDaemonConfig.ROOM_SERVER_URL).toBe("http://localhost:9999");
    expect(cliConfig.ROOM_SERVER_URL).toBe("http://localhost:9999");

    expect(() =>
      loadCliConfig({ env: { ROOM_SERVER_URL: "not-a-url" } }),
    ).toThrow(/ROOM_SERVER_URL/u);
  });

  it("normalizes server URL whitespace consistently for the daemon and CLI", () => {
    const env = createHostDaemonRuntimeEnv({
      ROOM_SERVER_URL: " http://localhost:9999 ",
    });
    const hostDaemonConfig = loadHostDaemonConnectionConfig({ env });
    const cliConfig = loadCliConfig({ env });

    expect(hostDaemonConfig.ROOM_SERVER_URL).toBe("http://localhost:9999");
    expect(cliConfig.ROOM_SERVER_URL).toBe("http://localhost:9999");

    expect(() => loadCliConfig({ env: { ROOM_SERVER_URL: "   " } })).toThrow(
      "ROOM_SERVER_URL must not be empty",
    );
  });

  it("validates host-daemon connection config without requiring data dir", () => {
    const hostDaemonConfig = loadHostDaemonConnectionConfig({
      env: {
        ROOM_HOST_DAEMON_PORT: "3999",
        ROOM_SERVER_URL: "http://localhost:9999",
        NODE_ENV: "development",
      },
    });

    expect(hostDaemonConfig.ROOM_SERVER_URL).toBe("http://localhost:9999");
    expect(hostDaemonConfig.ROOM_HOST_DAEMON_PORT).toBe(3999);
  });

  it("validates explicit host-daemon ports with the shared port validator", () => {
    expect(() =>
      loadHostDaemonConnectionConfig({
        env: {
          ROOM_SERVER_URL: "http://localhost:9999",
          NODE_ENV: "development",
        },
        hostDaemonPort: 0,
      }),
    ).toThrow("ROOM_HOST_DAEMON_PORT must be a valid TCP port");
  });

  it("builds full host-daemon config when the daemon entrypoint owns data dir", () => {
    const hostDaemonConfig = loadHostDaemonConfig({
      env: {
        ROOM_DATA_DIR: "/tmp/bb-data",
        ROOM_HOST_DAEMON_PORT: "3999",
        ROOM_SERVER_URL: "http://localhost:9999",
        NODE_ENV: "development",
      },
    });

    expect(hostDaemonConfig.ROOM_DATA_DIR).toBe(path.resolve("/tmp/bb-data"));
    expect(hostDaemonConfig.ROOM_SERVER_URL).toBe("http://localhost:9999");
    expect(hostDaemonConfig.ROOM_HOST_DAEMON_PORT).toBe(3999);
  });

  it("builds host-daemon start config from full config when data dir is not provided", () => {
    const hostDaemonStartConfig = loadHostDaemonStartConfig({
      env: {
        ROOM_DATA_DIR: "/tmp/bb-data",
        ROOM_HOST_DAEMON_PORT: "3999",
        ROOM_SERVER_URL: "http://localhost:9999",
        NODE_ENV: "development",
      },
    });

    expect(hostDaemonStartConfig.dataDir).toBe(path.resolve("/tmp/bb-data"));
    expect(hostDaemonStartConfig.connectionConfig.ROOM_SERVER_URL).toBe(
      "http://localhost:9999",
    );
    expect(hostDaemonStartConfig.connectionConfig.ROOM_HOST_DAEMON_PORT).toBe(
      3999,
    );
  });

  it("builds logger config from an explicit data dir without resolving ROOM_DATA_DIR", () => {
    const loggerConfig = loadLoggerConfig({
      dataDir: "/tmp/logger-data",
      env: {
        NODE_ENV: "development",
      },
    });

    expect(loggerConfig.ROOM_DATA_DIR).toBe("/tmp/logger-data");
    expect(loggerConfig.ROOM_LOG_LEVEL).toBe("debug");
  });

  it("defaults CLI connection to Cloudroom even inside official BB", () => {
    const cliConfig = loadCliConfig({
      env: {
        BB_SERVER_URL: "http://127.0.0.1:38886",
        BB_HOST_DAEMON_PORT: "38887",
        NODE_ENV: "development",
      },
    });

    expect(cliConfig.ROOM_SERVER_URL).toBe("http://127.0.0.1:39886");
    expect(cliConfig.ROOM_HOST_DAEMON_PORT).toBe(39887);
  });

  it("lets explicit CLI env overrides win over NODE_ENV-selected defaults", () => {
    const cliConfig = loadCliConfig({
      env: {
        ROOM_HOST_DAEMON_PORT: "3999",
        ROOM_SERVER_URL: "http://localhost:9999",
        BB_SERVER_URL: "http://127.0.0.1:38886",
        BB_HOST_DAEMON_PORT: "38887",
        NODE_ENV: "development",
      },
    });

    expect(cliConfig.ROOM_SERVER_URL).toBe("http://localhost:9999");
    expect(cliConfig.ROOM_HOST_DAEMON_PORT).toBe(3999);
  });

  it("allows app and external URLs to be omitted in production server config", () => {
    const serverConfig = loadServerConfig({
      env: createServerRuntimeEnv({
        ROOM_APP_URL: undefined,
        ROOM_EXTERNAL_URL: undefined,
        NODE_ENV: "production",
      }),
    });

    expect(serverConfig.ROOM_APP_URL).toBe("");
    expect(serverConfig.ROOM_EXTERNAL_URL).toBe("");
  });

  it("validates app and external URLs independently", () => {
    const serverConfig = loadServerConfig({
      env: createServerRuntimeEnv({
        ROOM_APP_URL: "https://app.example.test",
        ROOM_EXTERNAL_URL: "https://external.example.test",
        NODE_ENV: "production",
      }),
    });

    expect(serverConfig.ROOM_APP_URL).toBe("https://app.example.test");
    expect(serverConfig.ROOM_EXTERNAL_URL).toBe("https://external.example.test");

    expect(() =>
      loadServerConfig({
        env: createServerRuntimeEnv({
          ROOM_APP_URL: "not-a-url",
          NODE_ENV: "production",
        }),
      }),
    ).toThrow(/ROOM_APP_URL/u);

    expect(() =>
      loadServerConfig({
        env: createServerRuntimeEnv({
          ROOM_APP_URL: "https://app.example.test",
          ROOM_EXTERNAL_URL: "not-a-url",
          NODE_ENV: "production",
        }),
      }),
    ).toThrow(/ROOM_EXTERNAL_URL/u);
  });

  it("reads dev app host from its dedicated config scope", () => {
    const devAppConfig = loadDevAppConfig({
      env: {
        ROOM_DEV_APP_HOST: "0.0.0.0",
        NODE_ENV: "development",
      },
    });

    expect(devAppConfig.ROOM_DEV_APP_HOST).toBe("0.0.0.0");
    expect(devAppConfig.ROOM_DEV_APP_PORT).toBeUndefined();
  });

  it("builds app Vite dev config from the app dev entrypoint scope", () => {
    const defaultViteDevConfig = loadViteDevConfig({
      env: {
        ROOM_DEV_APP_PORT: "4173",
        ROOM_SERVER_PORT: "4444",
        NODE_ENV: "development",
      },
    });

    expect(defaultViteDevConfig).toEqual({
      appHost: "127.0.0.1",
      appPort: 4173,
      serverHttpOrigin: "http://127.0.0.1:4444",
      serverPort: 4444,
    });

    const explicitViteDevConfig = loadViteDevConfig({
      env: {
        ROOM_DEV_APP_HOST: "0.0.0.0",
        ROOM_DEV_APP_PORT: "4173",
        ROOM_SERVER_PORT: "4444",
        NODE_ENV: "development",
      },
    });

    expect(explicitViteDevConfig.appHost).toBe("0.0.0.0");
  });

  it("requires the app dev port for Vite dev config", () => {
    expect(() =>
      loadViteDevConfig({
        env: {
          ROOM_SERVER_PORT: "4444",
          NODE_ENV: "development",
        },
      }),
    ).toThrow("ROOM_DEV_APP_PORT is required to run the app dev server");
  });

  it("parses optional host-daemon entrypoint env vars in one place", () => {
    const hostDaemonEntrypointConfig = loadHostDaemonEntrypointConfig({
      env: {
        ROOM_BRIDGE_DIR: " /tmp/bridges ",
        ROOM_CLI_DIR: " /tmp/bb-bin ",
        ROOM_HOST_ENROLL_KEY: " enroll-token ",
        ROOM_HOST_DAEMON_AUTO_UPDATE: "true",
        ROOM_HOST_ID: " host-123 ",
        ROOM_HOST_NAME: " host-123 ",
      },
    });

    expect(hostDaemonEntrypointConfig).toEqual({
      ROOM_BRIDGE_DIR: "/tmp/bridges",
      ROOM_CLI_DIR: "/tmp/bb-bin",
      ROOM_HOST_ENROLL_KEY: "enroll-token",
      ROOM_HOST_DAEMON_AUTO_UPDATE: true,
      ROOM_HOST_ID: "host-123",
      ROOM_HOST_NAME: "host-123",
    });
  });

  it("drops empty optional host-daemon entrypoint env vars", () => {
    const hostDaemonEntrypointConfig = loadHostDaemonEntrypointConfig({
      env: {
        ROOM_BRIDGE_DIR: "",
        ROOM_CLI_DIR: "   ",
        ROOM_HOST_ENROLL_KEY: " ",
        ROOM_HOST_NAME: "",
      },
    });

    expect(hostDaemonEntrypointConfig).toEqual({});
  });

  it("honors CLOUDROOM_TELEMETRY and DO_NOT_TRACK alongside ROOM_TELEMETRY", () => {
    expect(loadServerConfig({ env: createServerRuntimeEnv() }).ROOM_TELEMETRY).toBe(true);
    expect(loadServerConfig({ env: createServerRuntimeEnv({ CLOUDROOM_TELEMETRY: "false" }) }).ROOM_TELEMETRY).toBe(false);
    expect(loadServerConfig({ env: createServerRuntimeEnv({ DO_NOT_TRACK: "1" }) }).ROOM_TELEMETRY).toBe(false);
    expect(loadServerConfig({ env: createServerRuntimeEnv({ DO_NOT_TRACK: "true" }) }).ROOM_TELEMETRY).toBe(false);
    expect(loadServerConfig({ env: createServerRuntimeEnv({ DO_NOT_TRACK: "0" }) }).ROOM_TELEMETRY).toBe(true);
    expect(loadServerConfig({ env: createServerRuntimeEnv({ DO_NOT_TRACK: "" }) }).ROOM_TELEMETRY).toBe(true);
  });

  it("defaults the provider catalog prewarm on and accepts on/off booleans", () => {
    expect(
      loadServerConfig({ env: createServerRuntimeEnv() })
        .ROOM_PROVIDER_CATALOG_PREWARM,
    ).toBe(true);

    for (const value of ["off", "false", "0"]) {
      expect(
        loadServerConfig({
          env: createServerRuntimeEnv({ BB_PROVIDER_CATALOG_PREWARM: value }),
        }).ROOM_PROVIDER_CATALOG_PREWARM,
      ).toBe(false);
    }

    for (const value of ["on", "true", "1"]) {
      expect(
        loadServerConfig({
          env: createServerRuntimeEnv({ BB_PROVIDER_CATALOG_PREWARM: value }),
        }).ROOM_PROVIDER_CATALOG_PREWARM,
      ).toBe(true);
    }

    expect(() =>
      loadServerConfig({
        env: createServerRuntimeEnv({
          BB_PROVIDER_CATALOG_PREWARM: "maybe",
        }),
      }),
    ).toThrow(/BB_PROVIDER_CATALOG_PREWARM/u);
  });
});

describe("provider model config", () => {
  it("parses provider/model values", () => {
    expect(
      parseProviderModelConfig({
        name: "ROOM_INFERENCE",
        value: "codex/gpt-5.4-mini",
      }),
    ).toEqual({
      provider: "codex",
      modelId: "gpt-5.4-mini",
    });
  });

  it("rejects empty or nested provider/model values", () => {
    for (const value of ["gpt-4o-mini", "/gpt-4o-mini", "openai/", "a/b/c"]) {
      expect(() =>
        parseProviderModelConfig({
          name: "ROOM_INFERENCE",
          value,
        }),
      ).toThrow(/ROOM_INFERENCE/u);
    }
  });
});
