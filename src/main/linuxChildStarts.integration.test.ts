import { AsyncLocalStorage } from "node:async_hooks";
import childProcess, {
  type ChildProcess,
  exec,
  execFile,
  execFileSync,
  fork,
  spawn,
} from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { constants as system } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { scratchDir } from "../../tests/helpers/scratchDirs";
import { startChildrenWithoutCopying } from "./linuxChildStarts";

// Integration budget (docs/test-cohorts.md): the slowest case took 1.1 s at its
// fastest, most of it the system noting the program that aborts; five times
// that rounds up to 10 s.
vi.setConfig({ testTimeout: 10_000 });

const PAGE_BYTES = 4096;

/** How long a program waits that a case stops; none of them runs this long. */
const UNTIL_STOPPED = ["60"];

/**
 * The page faults this process takes writing to memory it already wrote to,
 * after `between`. Copying a process write-protects each of its pages, so a
 * copy costs one fault per page, however fast or busy the computer is.
 */
function faultsWritingAgain(memory: Buffer, between: () => void): number {
  const write = () => {
    for (let at = 0; at < memory.length; at += PAGE_BYTES) memory[at] = (memory[at] ?? 0) + 1;
  };
  write();
  between();
  const before = process.resourceUsage().minorPageFault;
  write();
  return process.resourceUsage().minorPageFault - before;
}

const told = (error: unknown) =>
  error instanceof Error ? { ...error, name: error.name, message: error.message } : error;

/** Everything a caller sees of a child, from its start to its "close". */
async function seen(start: () => ChildProcess, act: (child: ChildProcess) => void = () => {}) {
  let child: ChildProcess;
  try {
    child = start();
  } catch (error) {
    return { thrown: told(error) };
  }
  const events: unknown[] = [];
  for (const name of ["spawn", "error", "exit", "close"])
    child.on(name, (...heard) => events.push([name, ...heard.map(told)]));
  const closed = new Promise((close) => child.on("close", close));
  const output = child.stdio.map((stream, place) => {
    const chunks: Buffer[] = [];
    if (place > 0) stream?.on("data", (chunk) => chunks.push(chunk));
    return chunks;
  });
  act(child);
  await closed;
  const { exitCode, signalCode, killed, spawnfile, spawnargs } = child;
  return {
    started: child.pid !== undefined,
    output: output.map((chunks) => Buffer.concat(chunks).toString()),
    events,
    ...{ exitCode, signalCode, killed, spawnfile, spawnargs },
    stoppedAfterItsEnd: child.kill(),
  };
}

const settled = (work: Promise<unknown>) => work.catch(told);

const folder = scratchDir("child-starts-");
const at = (...names: string[]) => join(folder, ...names);

/** Two folders for PATH: the first holds a `tool` nobody may run, `link/..` is the second. */
function plantPrograms(): void {
  for (const name of ["first", "second"]) mkdirSync(at(name));
  writeFileSync(at("first", "tool"), "#!/bin/sh\necho first\n", { mode: 0o644 });
  writeFileSync(at("second", "tool"), '#!/bin/sh\necho "second $0 $1"\n');
  writeFileSync(at("second", "plain"), 'echo "no program named: $1 $#"\n');
  for (const name of ["tool", "plain"]) chmodSync(at("second", name), 0o755);
  mkdirSync(at("second", "inner"));
  symlinkSync(at("second", "inner"), at("link"));
}

/** Writes through the descriptor `use` hands a child, and reads what arrived. */
async function throughFile(use: (fd: number) => Promise<unknown>) {
  const file = at("written");
  const fd = openSync(file, "w");
  const result = await use(fd);
  closeSync(fd);
  return { result, written: readFileSync(file, "utf8") };
}

/** A process's state, parent, group and session, from the system's record of it. */
function kin(pid: number) {
  const record = readFileSync(`/proc/${pid}/stat`, "utf8");
  const [state, parent, group, session] = record.slice(record.lastIndexOf(")") + 2).split(" ");
  return { state, parent: Number(parent), group: Number(group), session: Number(session) };
}

const PATH = process.env.PATH;

/**
 * What a child keeps from the start it had before, each read the same way
 * under both. Node's own answer is the expected one, so a Node update that
 * changes what callers see fails here.
 */
const kept: Record<string, () => Promise<unknown>> = {
  "its input, output, folder, environment and exit code": () =>
    seen(
      () =>
        spawn("sh", ["-c", 'cat; echo "$WORD $(pwd)" >&2; exit 3'], {
          cwd: folder,
          env: { PATH, WORD: "grün" },
        }),
      (child) => child.stdin?.end("typed"),
    ),

  "no more than the environment it was given": () =>
    Promise.all([
      seen(() => spawn("env", [], { env: { PATH, ONLY: "this", LEFT_OUT: undefined } })),
      seen(() => spawn("env", [], { env: Object.create({ PATH, FROM: "a prototype" }) })),
      seen(() => spawn("env", [], { env: { WITHOUT: "a PATH" } })),
    ]),

  "the search for its program": () => {
    const both = { env: { PATH: `${at("first")}:${at("second")}:${PATH}` } };
    return Promise.all([
      seen(() => spawn("tool", ["x"], both)),
      seen(() => spawn("plain", ["x y"], both)),
      seen(() => spawn("tool", ["x"], { cwd: folder, env: { PATH: "second" } })),
      seen(() => spawn("tool", ["x"], { cwd: at("second"), env: { PATH: ":/bin" } })),
      seen(() => spawn("tool", ["x"], { env: { PATH: `${at("link")}/..:/bin` } })),
      seen(() => spawn("tool", ["x"], { cwd: at("link"), env: { PATH: "..:/bin" } })),
      seen(() => spawn("./tool", ["x"], { cwd: at("second") })),
      seen(() => spawn("sh", ["-c", "echo $0"], { argv0: "another name" })),
      seen(() => spawn("echo $((1 + 1)) | cat", { shell: true })),
    ]);
  },

  "the error for a program or folder that cannot be used": () =>
    Promise.all([
      seen(() => spawn("no-such-program", ["x"])),
      seen(() => spawn("tool", ["x"], { env: { PATH: at("first") } })),
      seen(() => spawn(at("first", "tool"))),
      seen(() => spawn(folder)),
      seen(() => spawn("true", [], { cwd: at("gone") })),
      seen(() => spawn("true", [], { cwd: at("second", "tool") })),
      seen(() => spawn("true", ["x".repeat(200_000)])).then(({ thrown }) => thrown),
    ]),

  "the signals it starts with and the ones that end it": () =>
    Promise.all([
      seen(() => spawn("grep", ["-E", "Sig(Blk|Ign|Cgt)", "/proc/self/status"])),
      ...["INT", "ABRT", "PIPE", "USR2", "IO", "KILL"].map((signal) =>
        seen(() => spawn("sh", ["-c", `kill -${signal} $$; echo survived`])),
      ),
    ]),

  "how it is stopped": () =>
    Promise.all([
      seen(
        () => spawn("sleep", UNTIL_STOPPED),
        (child) => child.kill(),
      ),
      seen(
        () => spawn("sleep", UNTIL_STOPPED),
        (child) => child.kill("SIGKILL"),
      ),
      seen(
        () => spawn("cat"),
        (child) => {
          child.kill(0);
          expect(() => child.kill("SIGNOPE" as NodeJS.Signals)).toThrow("Unknown signal");
          child.stdin?.end();
        },
      ),
      seen(
        () => spawn("sleep", UNTIL_STOPPED),
        (child) => child[Symbol.dispose](),
      ),
    ]),

  "its time limit and its cancellation": () => {
    const asked = new AbortController();
    const { signal } = asked;
    return Promise.all([
      seen(() => spawn("sleep", UNTIL_STOPPED, { timeout: 20, killSignal: "SIGINT" })),
      seen(
        () => spawn("sleep", UNTIL_STOPPED, { signal }),
        (child) => child.once("spawn", () => asked.abort("no longer needed")),
      ),
      seen(() => spawn("sleep", UNTIL_STOPPED, { signal: AbortSignal.abort() })),
    ]);
  },

  "the descriptors it was given and no other": () =>
    throughFile((fd) =>
      Promise.all([
        seen(() => spawn("sh", ["-c", "echo out; echo err >&2"], { stdio: ["ignore", fd, fd] })),
        seen(
          () =>
            spawn("sh", ["-c", "cat <&3 >&4; cat"], {
              stdio: ["ignore", "pipe", 1, "pipe", "pipe"],
            }),
          (child) => (child.stdio[3] as NodeJS.WritableStream).end("through"),
        ),
        seen(() =>
          spawn("readlink", ["/proc/self/fd/0", "/proc/self/fd/2"], {
            stdio: ["ignore", "pipe", 1],
          }),
        ),
        seen(() => spawn("ls", ["/proc/self/fd"], { stdio: "pipe" })),
        seen(() => spawn("true", { stdio: [9999, "pipe", "pipe"] })),
        seen(() => spawn("true", { stdio: [2 ** 30, "pipe", "pipe"] })),
      ]),
    ),

  "streams that wait for it, as programs expect": () => {
    const pipe = join(scratchDir("child-starts-pipe-"), "named");
    execFileSync("mkfifo", [pipe]);
    const fd = openSync(pipe, constants.O_RDWR | constants.O_NONBLOCK);
    return seen(() =>
      spawn("grep", ["flags", "/proc/self/fdinfo/0", "/proc/self/fdinfo/1"], {
        stdio: [fd, "pipe", "pipe"],
      }),
    ).finally(() => closeSync(fd));
  },

  "the end of its input while another child runs": async () => {
    const reader = spawn("cat");
    const other = spawn("sleep", UNTIL_STOPPED);
    reader.stdin.end("last words");
    const heard = await seen(() => reader);
    const otherRuns = other.exitCode === null && other.signalCode === null;
    other.kill();
    await once(other, "close");
    return { heard, otherRuns };
  },

  "its place among processes, detached or not": async () => {
    const places: unknown[] = [];
    for (const detached of [false, true]) {
      const child = spawn("sh", ["-c", "sleep 60 & echo $!; wait"], { detached });
      const [line] = await once(child.stdout, "data");
      const inner = Number(line);
      const { parent, group, session } = kin(child.pid ?? 0);
      const own = kin(process.pid);
      places.push({
        ours: parent === process.pid,
        sharesGroup: group === own.group,
        leadsGroup: group === child.pid && kin(inner).group === child.pid,
        leadsSession: session === child.pid,
      });
      if (detached) process.kill(-(child.pid ?? 0), "SIGTERM");
      else for (const pid of [inner, child.pid ?? 0]) process.kill(pid, "SIGTERM");
      // The inner program holds the output open, so "close" tells both ended.
      places.push(await once(child, "close"));
    }
    return places;
  },

  "output nobody reads, or not before its exit": async () => {
    const child = spawn("echo", ["late"]);
    const chunks: string[] = [];
    child.on("exit", () => child.stdout.on("data", (chunk) => chunks.push(String(chunk))));
    const end = await once(child, "close");
    return { chunks, end, unread: await once(spawn("echo", ["unread"]), "close") };
  },

  "output handed on to another child": async () => {
    const first = spawn("echo", ["handed on"]);
    const end = once(first, "exit");
    const second = await seen(() =>
      spawn("sh", ["-c", "sleep 0.1; cat"], { stdio: [first.stdout, "pipe", "pipe"] }),
    );
    first.stdout.destroy();
    return { second, end: await end };
  },

  "all of a large output": async () => {
    const child = spawn("head", ["-c", "20000000", "/dev/zero"]);
    let bytes = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
    });
    const end = await once(child, "close");
    return { bytes, end };
  },

  "the asynchronous context it was started in": () => {
    const context = new AsyncLocalStorage<string>();
    return context.run(
      "the caller's",
      () => new Promise((done) => spawn("true").on("exit", () => done(context.getStore()))),
    );
  },

  "its own exit among many that end together": () =>
    Promise.all(
      Array.from({ length: 60 }, (_, code) =>
        once(spawn("sh", ["-c", `exit ${code}`], { stdio: "ignore" }), "close"),
      ),
    ),

  "what execFile and exec tell": () => {
    const run = promisify(execFile);
    const limits = { timeout: 20, killSignal: "SIGKILL" } as const;
    return Promise.all([
      settled(run("sh", ["-c", "echo out; echo err >&2"])),
      settled(run("sh", ["-c", "echo out; echo err >&2; exit 4"])),
      settled(run("no-such-program", ["x"])),
      settled(run("printf", ["grün"], { encoding: "buffer" })),
      settled(run("head", ["-c", "5000", "/dev/zero"], { maxBuffer: 100 })),
      settled(run("sh", ["-c", "head -c 5000 /dev/zero >&2"], { maxBuffer: 100 })),
      settled(run("sleep", UNTIL_STOPPED, limits)),
      settled(run("sleep", UNTIL_STOPPED, { signal: AbortSignal.abort() })),
      settled(promisify(exec)("echo $WORD", { env: { PATH, WORD: "shell" } })),
      settled(promisify(exec)("exit 5")),
      new Promise((done) => execFile("env", { env: { ONLY: "this" } }, (...heard) => done(heard))),
      new Promise((done) => execFile("true", (...heard) => done(heard))),
    ]);
  },

  "which arguments it refuses, and what it makes of the rest": async () => {
    // Made anew for each start: Node writes into a list of streams it is given.
    const odd = () =>
      [
        ...[undefined, null, true, false, 0, 1, -1, 1.5, Number.NaN, 2 ** 40],
        ...["", "x", "a\0b", "5", "ignore", "SIGKILL", "sigkill", "json"],
        ...[[], Array(1), ["x"], [1], {}, { fd: 1 }, { cwd: 5 }, String],
      ] as never[];
    const options = [
      ...["cwd", "env", "detached", "uid", "gid", "shell", "argv0", "stdio", "timeout", "signal"],
      ...["killSignal", "serialization", "windowsHide", "windowsVerbatimArguments", "maxBuffer"],
    ];
    const answer = async (start: () => ChildProcess) => {
      try {
        const child = start();
        child.on("error", () => undefined);
        await new Promise((closed) => child.on("close", closed));
        return { program: child.spawnfile, words: child.spawnargs, streams: child.stdio.length };
      } catch (error) {
        return told(error);
      }
    };
    const answers: unknown[] = [];
    for (const place of odd().keys()) {
      const value = () => odd()[place] as never;
      answers.push(
        await answer(() => spawn(value())),
        await answer(() => spawn("true", value())),
        await answer(() => spawn("true", [value()])),
        await answer(() => spawn("true", [], value())),
        await answer(() => execFile(value())),
        await answer(() => execFile("true", value())),
        await answer(() => execFile("true", [value()])),
        await answer(() => execFile("true", [], value())),
        await answer(() => execFile("true", [], {}, value())),
      );
    }
    for (const option of options)
      answers.push(
        option,
        await Promise.all(
          [...odd().keys()].flatMap((place) => [
            answer(() => spawn("true", [], { [option]: odd()[place] })),
            answer(() => execFile("true", [], { [option]: odd()[place] })),
          ]),
        ),
      );
    answers.push(
      await answer(() => spawn("true", [], Object.create({ shell: true }))),
      // A gap in the arguments, which only the program itself can tell of.
      await seen(() => spawn("echo", Array(1))),
    );
    return answers;
  },

  "what only Node starts": async () => {
    const script = at("answer.mjs");
    writeFileSync(
      script,
      'process.on("message", (said) => process.send(said, () => process.disconnect()));',
    );
    const other = fork(script, { execArgv: [] });
    const answer = once(other, "message");
    other.send("over the channel");
    return Promise.all([
      answer.then(([said]) => said),
      once(other, "close"),
      // Another user: the system lets only root become one.
      seen(() => spawn("id", ["-u"], { uid: (process.getuid?.() ?? 0) + 1 })),
    ]);
  },
};

/** Loads the modules afresh, as a start of the app does, with `library` in koffi's place. */
function loadWith(library: () => object) {
  const heard = process.listeners("SIGCHLD");
  vi.resetModules();
  vi.doMock("koffi", library);
  onTestFinished(() => {
    vi.doUnmock("koffi");
    vi.resetModules();
    for (const listener of process.listeners("SIGCHLD"))
      if (!heard.includes(listener)) process.off("SIGCHLD", listener);
  });
}

// A native library that does not load must not keep the app from starting
// programs: Node starts them then.
describe.runIf(process.platform === "linux")("a child without the native library", () => {
  it("is started by Node", async () => {
    loadWith(() => {
      throw new Error("Cannot find the native Koffi module");
    });
    const node = { ...childProcess };
    const unloaded = await import("./linuxChildStarts");
    await unloaded.startChildrenWithoutCopying();
    expect({ ...childProcess }).toEqual(node);
    const child = spawn("sh", ["-c", "exit 3"]);
    expect(await once(child, "close")).toEqual([3, null]);
  });
});

// The main thread stood still for each program the app started on Linux, as
// long as the kernel took to copy the app's page tables. Started another way,
// a child must be to its caller what it was before.
describe.runIf(process.platform === "linux")("a child started on Linux", () => {
  const nodes = new Map<string, unknown>();

  beforeAll(async () => {
    plantPrograms();
    for (const [name, see] of Object.entries(kept)) nodes.set(name, await see());
    await startChildrenWithoutCopying();
  });

  it.each<[string, () => ChildProcess]>([
    ["spawn", () => spawn("true")],
    ["execFile", () => execFile("true")],
    ["exec", () => exec("true")],
  ])("starts without copying this process through %s", async (_, start) => {
    const pages = 16_384;
    const memory = Buffer.alloc(pages * PAGE_BYTES);
    const ended: Promise<unknown>[] = [];
    const faults = faultsWritingAgain(memory, () => {
      ended.push(once(start(), "close"));
    });
    await Promise.all(ended);
    expect(faults).toBeLessThan(pages / 4);
  });

  it.each(Object.entries(kept))("keeps %s", async (name, see) => {
    expect(await see()).toEqual(nodes.get(name));
  });

  // The system may give a number to another program once an exit is read, and
  // the exits of programs that end together are all read before one is told.
  it("is sent no signal once its exit was read", async () => {
    const [first, second] = [spawn("true"), spawn("true")];
    const stopped: boolean[] = [];
    first.on("exit", () => stopped.push(second.kill()));
    const signals = vi.spyOn(process, "kill");
    onTestFinished(() => {
      signals.mockRestore();
      for (const child of [first, second]) child.kill("SIGKILL");
    });
    // Nothing may hear of an exit before both programs ended, so this holds the
    // thread, and the test's own time limit with it.
    const limit = performance.now() + 2_000;
    const running = () => [first, second].some(({ pid = 0 }) => kin(pid).state !== "Z");
    while (running() && performance.now() < limit);
    expect(running()).toBe(false);
    await Promise.all([first, second].map((child) => once(child, "close")));
    expect({ stopped, signals: signals.mock.calls }).toEqual({ stopped: [false], signals: [] });
  });

  // A program must not run in the app's own folder, or on its streams,
  // because the one it was to have could not be set.
  it.each([
    ...["posix_spawn_file_actions_init", "posix_spawn_file_actions_adddup2"],
    ...["posix_spawn_file_actions_addopen", "posix_spawn_file_actions_addchdir_np"],
    ...["posix_spawnattr_init", "posix_spawnattr_setflags"],
    ...["posix_spawnattr_setsigdefault", "posix_spawnattr_setsigmask"],
  ])("is not started when %s finds no memory", async (call) => {
    const { default: koffi } = await import("koffi");
    const { ENOMEM } = system.errno;
    const load = (name: string) => {
      const library = koffi.load(name);
      const func = (declared: string) =>
        declared.includes(`${call}(`) ? () => ENOMEM : library.func(declared);
      return { func };
    };
    loadWith(() => ({ default: { load, errno: koffi.errno } }));
    const start = await (await import("./posixSpawn")).openProgramStart();
    const started = start?.({
      ...{ file: "true", argv: ["true"], env: [`PATH=${PATH}`], cwd: folder },
      ...{ ownSession: false, streams: ["ignore", "pipe", "ignore"], onEnd: () => undefined },
    });
    for (const fd of started?.pipes.values() ?? []) closeSync(fd);
    expect(started).toMatchObject({ refused: ENOMEM });
  });

  it("leaves nothing behind once it ended", async () => {
    setFlagsFromString("--expose-gc");
    const collectGarbage = runInNewContext("gc") as () => void;
    const held = () => ({
      descriptors: readdirSync("/proc/self/fd").length,
      timers: process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length,
    });
    let freed = 0;
    const registry = new FinalizationRegistry(() => {
      freed += 1;
    });
    const times = 10;
    const programs = ["true", "no-such-program"].flatMap((name) => Array(times).fill(name));
    const runAll = () =>
      Promise.all(
        programs.map((program: string) => {
          const child = spawn(program);
          registry.register(child, undefined);
          child.on("error", () => undefined);
          return new Promise((closed) => child.on("close", closed));
        }),
      );
    const before = held();
    await runAll();
    const after = held();
    // The test runner opens and ends its own meanwhile, one at a time; what a
    // child leaves is there once for each time it ran.
    expect(after.descriptors - before.descriptors).toBeLessThan(times);
    expect(after.timers - before.timers).toBeLessThan(times);
    await expect
      .poll(() => {
        collectGarbage();
        return freed;
      })
      .toBe(programs.length);
  });
});
