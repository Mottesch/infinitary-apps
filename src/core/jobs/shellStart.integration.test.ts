import { ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { type StartedProgram, startProgram, startWithoutCopying } from "../programStart";
import { JobManager } from "./jobManager";

const closed = (child: StartedProgram) =>
  new Promise<number | null>((resolve) => {
    child.once("close", resolve);
  });

describe.runIf(process.platform === "linux")("Linux shell jobs", () => {
  beforeAll(async () => {
    await startWithoutCopying();
  });
  it("keeps a shell job's working directory and ignored input on the fast path", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "shell-start-"));
    try {
      const child = startProgram(
        "/bin/sh",
        ["-c", 'printf "%s\\n" "$PWD"; readlink /proc/self/fd/0'],
        {
          env: process.env,
          detached: true,
          cwd,
          stdin: "ignore",
        },
      );
      expect(child).not.toBeInstanceOf(ChildProcess);
      let output = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.stderr?.resume();
      const code = await closed(child);
      expect(code).toBe(0);
      expect(output).toBe(`${cwd}\n/dev/null\n`);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("stops a shell job and its child in their own process group", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "shell-group-"));
    const jobs = new JobManager({ onExit: () => {}, belowUi: false });
    onTestFinished(() => {
      jobs.disposeAll();
      rmSync(cwd, { recursive: true, force: true });
    });
    const result = await jobs.run({
      ownerId: "shell-group-test",
      cwd,
      background: true,
      command: 'sleep 60 & printf "%s %s" "$$" "$!" > pids; wait',
    });
    expect(result.kind).toBe("job");
    const pids = await vi.waitFor(() => readFileSync(join(cwd, "pids"), "utf8"));
    const [shell = 0, child = 0] = pids.split(" ").map(Number);
    expect(shell).toBeGreaterThan(0);
    expect(child).toBeGreaterThan(0);
    const state = (pid: number) => {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return { state: fields[0], group: Number(fields[2]) };
    };
    expect(state(shell).group).toBe(shell);
    expect(state(child).group).toBe(shell);
    jobs.killForOwner("shell-group-test");
    await vi.waitFor(() => expect(jobs.runningCount()).toBe(0));
    await vi.waitFor(() => {
      for (const pid of [shell, child]) {
        let running = false;
        try {
          running = state(pid).state !== "Z";
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        expect(running).toBe(false);
      }
    });
  });

  it("uses Node when the fast working-directory action is refused", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "shell-fallback-"));
    const listeners = process.listeners("SIGCHLD");
    const { default: koffi } = await import("koffi");
    vi.resetModules();
    vi.doMock("koffi", () => ({
      default: {
        load: (name: string) => {
          const library = koffi.load(name);
          return {
            func: (declaration: string) =>
              declaration.includes(" posix_spawn_file_actions_addchdir_np(")
                ? () => 12
                : library.func(declaration),
          };
        },
      },
    }));
    onTestFinished(() => {
      vi.doUnmock("koffi");
      vi.resetModules();
      for (const listener of process.listeners("SIGCHLD")) {
        if (!listeners.includes(listener)) process.off("SIGCHLD", listener);
      }
      rmSync(cwd, { recursive: true, force: true });
    });
    const { startProgram: start, startWithoutCopying: initialize } = await import(
      "../programStart"
    );
    await initialize();
    const child = start("/bin/sh", ["-c", 'printf "%s:%s" "$PWD" "$WORD"; exit 7'], {
      cwd,
      env: { WORD: "fallback" },
      detached: true,
      stdin: "ignore",
    });
    expect(child).toBeInstanceOf(ChildProcess);
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr?.resume();
    const code = await closed(child);
    expect(code).toBe(7);
    expect(output).toBe(`${cwd}:fallback`);
    const { JobManager: FallbackJobs } = await import("./jobManager");
    const jobs = new FallbackJobs({ onExit: () => {}, belowUi: false });
    const result = await jobs.run({
      ownerId: "fallback-test",
      cwd,
      shell: { env: { WORD: "fallback" }, path: [] },
      command: 'printf "%s:%s\\n" "$PWD" "$WORD"; printf "error\\n" >&2; exit 7',
    });
    expect(result).toEqual({ kind: "done", exitCode: 7, output: `${cwd}:fallback\nerror` });
  });

  it("runs a shell job with its environment, combined output and exit code", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "shell-job-"));
    const jobs = new JobManager({ onExit: () => {}, belowUi: false });
    try {
      const result = await jobs.run({
        ownerId: "shell-job-test",
        cwd,
        shell: { env: { JOB_TEST_VALUE: "invented" }, path: [] },
        command:
          'printf "%s\\n" "$PWD:$JOB_TEST_VALUE"; if IFS= read -r line; then printf "input:%s\\n" "$line"; else printf "eof\\n"; fi; printf "error\\n" >&2; printf "done\\n"; exit 23',
      });
      expect(result).toEqual({
        kind: "done",
        exitCode: 23,
        output: `${cwd}:invented\neof\nerror\ndone`,
      });
    } finally {
      jobs.disposeAll();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
