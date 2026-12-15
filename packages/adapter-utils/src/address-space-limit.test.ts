import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

const capturedSpawns = vi.hoisted(
  () => [] as Array<{ command: string; args: string[] }>,
);

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: vi.fn((command: string, args: string[], options: unknown) => {
      capturedSpawns.push({ command, args });
      return actual.spawn(command, args, options as Parameters<typeof actual.spawn>[2]);
    }),
  };
});

import {
  LOCAL_ADAPTER_BUN_RLIMIT_AS_DEFAULT_BYTES,
  resolveLocalAdapterBunRlimitAsBytes,
  runChildProcess,
} from "./server-utils.js";

const BASE_ENV = {
  cwd: process.cwd(),
  env: {},
  timeoutSec: 0,
  graceSec: 1,
  onLog: async () => {},
};

afterEach(() => {
  capturedSpawns.length = 0;
  vi.unstubAllEnvs();
});

describe("resolveLocalAdapterBunRlimitAsBytes", () => {
  it("uses the 12 GiB platform default when the operator override is unset", () => {
    expect(LOCAL_ADAPTER_BUN_RLIMIT_AS_DEFAULT_BYTES).toBe(12884901888);
    expect(resolveLocalAdapterBunRlimitAsBytes({})).toBe(12884901888);
  });

  it("honours a valid operator override", () => {
    expect(
      resolveLocalAdapterBunRlimitAsBytes({
        PAPERCLIP_BUN_RLIMIT_AS_BYTES: "8589934592",
      }),
    ).toBe(8589934592);
  });

  it.each(["", "0", "abc", "-1", "1.5", "1023", "9007199254740993"])(
    "keeps the safe default for invalid override %j",
    (raw) => {
      expect(
        resolveLocalAdapterBunRlimitAsBytes({
          PAPERCLIP_BUN_RLIMIT_AS_BYTES: raw,
        }),
      ).toBe(LOCAL_ADAPTER_BUN_RLIMIT_AS_DEFAULT_BYTES);
    },
  );
});

describe("runChildProcess address space limit", () => {
  it("spawns the command directly when no limit is requested", async () => {
    const result = await runChildProcess(
      randomUUID(),
      process.execPath,
      ["-e", "process.stdout.write('direct')"],
      BASE_ENV,
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("direct");
    expect(capturedSpawns).toEqual([
      {
        command: process.execPath,
        args: ["-e", "process.stdout.write('direct')"],
      },
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "wraps the spawn in a POSIX shell that applies RLIMIT_AS before exec",
    async () => {
      const result = await runChildProcess(
        randomUUID(),
        process.execPath,
        ["-e", "process.stdout.write('bounded')"],
        {
          ...BASE_ENV,
          addressSpaceLimitBytes: 12884901888,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("bounded");
      expect(capturedSpawns).toHaveLength(1);
      expect(capturedSpawns[0]).toEqual({
        command: "sh",
        args: [
          "-c",
          'ulimit -v 12582912 || exit 1; exec "$@"',
          "sh",
          process.execPath,
          "-e",
          "process.stdout.write('bounded')",
        ],
      });
    },
  );

  it.skipIf(process.platform !== "linux")(
    "preserves the PID, process group, and hard/soft RLIMIT_AS seen by the exec'd process",
    async () => {
      let spawnedPid: number | null = null;
      let spawnedGroupId: number | null = null;
      const script = [
        "const fs = require('node:fs');",
        "const limits = fs.readFileSync('/proc/self/limits', 'utf8')",
        "  .split('\\n').find((line) => line.startsWith('Max address space'));",
        "const stat = fs.readFileSync('/proc/self/stat', 'utf8');",
        "const pgrp = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);",
        "process.stdout.write(JSON.stringify({ pid: process.pid, pgrp, limits }));",
      ].join(" ");
      const result = await runChildProcess(
        randomUUID(),
        process.execPath,
        ["-e", script],
        {
          ...BASE_ENV,
          addressSpaceLimitBytes: 12884901888,
          onSpawn: async (meta) => {
            spawnedPid = meta.pid;
            spawnedGroupId = meta.processGroupId;
          },
        },
      );

      expect(result.exitCode).toBe(0);
      const observed = JSON.parse(result.stdout) as {
        pid: number;
        pgrp: number;
        limits: string;
      };
      expect(observed.pid).toBe(spawnedPid);
      expect(observed.pgrp).toBe(observed.pid);
      expect(spawnedGroupId).toBe(observed.pid);
      expect(observed.limits).toMatch(
        /Max address space\s+12884901888\s+12884901888\s+bytes/,
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps timeout and process-group kill semantics when the wrapper is active",
    async () => {
      const result = await runChildProcess(
        randomUUID(),
        process.execPath,
        [
          "-e",
          [
            "const { spawn } = require('node:child_process');",
            "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
            "process.stdout.write(String(child.pid));",
            "setInterval(() => {}, 1000);",
          ].join(" "),
        ],
        {
          ...BASE_ENV,
          timeoutSec: 1,
          graceSec: 1,
          addressSpaceLimitBytes: 12884901888,
        },
      );

      const descendantPid = Number.parseInt(result.stdout.trim(), 10);
      expect(result.timedOut).toBe(true);
      expect(Number.isInteger(descendantPid) && descendantPid > 0).toBe(true);
      let alive = true;
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        try {
          process.kill(descendantPid, 0);
          await new Promise((resolve) => setTimeout(resolve, 50));
        } catch {
          alive = false;
          break;
        }
      }
      expect(alive).toBe(false);
    },
  );

  it("rejects an unsafe address space limit instead of spawning unbounded", async () => {
    await expect(
      runChildProcess(
        randomUUID(),
        process.execPath,
        ["-e", "process.exit(0)"],
        {
          ...BASE_ENV,
          addressSpaceLimitBytes: 100,
        },
      ),
    ).rejects.toThrow("Invalid address space limit");
  });

  it("does not add a POSIX shell wrapper on win32", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", {
      value: "win32",
      configurable: true,
    });
    try {
      const result = await runChildProcess(
        randomUUID(),
        process.execPath,
        ["-e", "process.stdout.write('win')"],
        {
          ...BASE_ENV,
          addressSpaceLimitBytes: 12884901888,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("win");
      expect(capturedSpawns).toEqual([
        {
          command: process.execPath,
          args: ["-e", "process.stdout.write('win')"],
        },
      ]);
    } finally {
      if (descriptor) Object.defineProperty(process, "platform", descriptor);
    }
  });
});
