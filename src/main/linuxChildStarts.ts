import { AsyncResource } from "node:async_hooks";
import childProcess, {
  ChildProcess,
  type ExecFileException,
  type SpawnOptions,
} from "node:child_process";
import { addAbortListener, EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { Socket } from "node:net";
import { constants as system } from "node:os";
import { getSystemErrorName, promisify } from "node:util";
import {
  type ChildStream,
  openProgramStart,
  type ProgramStart,
  type ProgramStarted,
} from "./posixSpawn";

/**
 * `spawn`, `execFile` and `exec` of node:child_process on Linux, starting each
 * program without a copy of this process (docs/architecture.md, "Starting a
 * child on Linux"). Node starts it with a fork, which holds the main thread
 * while the kernel copies the page tables of everything the app has in native
 * memory.
 *
 * Node's own ChildProcess cannot be given another start: it owns a native
 * handle that only its own start lets it free. So the child here is one of
 * its own, with the same members, events and errors, built from Node's public
 * parts. What it cannot do, and every argument Node would refuse, goes to
 * Node's own function.
 */

type StartProgram = (program: ProgramStart) => ProgramStarted;

type ChildRequest = Omit<ProgramStart, "onEnd"> &
  Pick<SpawnOptions, "timeout" | "killSignal" | "signal">;

/** The longest delay a Node timer takes. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/** Node's default for `maxBuffer`. */
const MAX_BUFFER_BYTES = 1024 * 1024;

const { errno } = system;

/** The refusals Node gives as an "error" event; it throws any other. */
const SAID_AS_EVENT: readonly number[] = [
  errno.EACCES,
  errno.EAGAIN,
  errno.EMFILE,
  errno.ENFILE,
  errno.ENOENT,
];

/** A refused system call as Node words it. */
function systemError(refused: number, syscall: string, about: object = {}): Error {
  const code = getSystemErrorName(-refused);
  const error = new Error(`${syscall} ${code}`);
  return Object.assign(error, { errno: -refused, code, syscall }, about);
}

/** Streams another child reads or writes in this process's place. */
const handedOn = new WeakSet<object>();

/** ChildProcess's documented members, for a program `start` runs. */
class StartedChild extends EventEmitter {
  readonly stdio: (Socket | null)[];
  readonly stdin: Socket | null;
  readonly stdout: Socket | null;
  readonly stderr: Socket | null;
  readonly pid: number | undefined;
  readonly spawnfile: string;
  readonly spawnargs: string[];
  readonly connected = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  /** Holds the event loop open while the program runs. */
  private readonly alive = setInterval(() => undefined, LONGEST_TIMER_MS);
  private ended = false;
  /** What "close" still waits for: the end, and each stream read from the child. */
  private open = 1;

  constructor(start: StartProgram, request: ChildRequest) {
    super();
    this.spawnfile = request.file;
    this.spawnargs = [...request.argv];
    // Its listeners run where the child was started, as with Node's own handle.
    const end = AsyncResource.bind(this.end.bind(this));
    const { pid, refused, pipes } = start({ ...request, onEnd: end });
    this.pid = pid;
    this.stdio = request.streams.map((_, place) => {
      const fd = pipes.get(place);
      if (fd === undefined) return null;
      const read = place > 0;
      const stream = new Socket({ fd, readable: read });
      if (read) {
        this.open += 1;
        stream.on("close", () => this.closeOne());
      }
      return stream;
    });
    [this.stdin = null, this.stdout = null, this.stderr = null] = this.stdio;
    if (refused === undefined) {
      process.nextTick(() => this.emit("spawn"));
      return;
    }
    if (!SAID_AS_EVENT.includes(refused)) {
      clearInterval(this.alive);
      for (const stream of this.stdio) stream?.destroy();
      throw systemError(refused, "spawn");
    }
    const about = { path: request.file, spawnargs: request.argv.slice(1) };
    const error = systemError(refused, `spawn ${request.file}`, about);
    process.nextTick(end, -refused, null, error);
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    // Once its exit is read, the system may give the number to another program.
    if (this.ended || this.pid === undefined) return false;
    try {
      process.kill(this.pid, signal);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ESRCH") return false;
      if (code !== "EPERM") throw error;
      this.emit("error", error);
      return false;
    }
    this.killed = true;
    return true;
  }

  ref(): void {
    if (!this.ended) this.alive.ref();
  }

  unref(): void {
    this.alive.unref();
  }

  private end(code: number | null, signal: NodeJS.Signals | null, error?: Error): void {
    this.ended = true;
    clearInterval(this.alive);
    this.exitCode = code;
    this.signalCode = signal;
    this.stdin?.destroy();
    if (error) this.emit("error", error);
    else this.emit("exit", code, signal);
    // A stream nobody reads is read to its end, which lets "close" come. The
    // listeners of this exit come first, as one may still start reading.
    for (const stream of this.stdio) if (stream?.readable && !handedOn.has(stream)) stream.resume();
    this.closeOne();
  }

  private closeOne(): void {
    this.open -= 1;
    if (this.open === 0) this.emit("close", this.exitCode, this.signalCode);
  }
}

// A child is an instance of ChildProcess, as Node's are.
Object.setPrototypeOf(StartedChild.prototype, ChildProcess.prototype);

const whole = (text: unknown): text is string => typeof text === "string" && !text.includes("\0");

const counts = (value: number | null | undefined) =>
  value == null || (Number.isInteger(value) && value >= 0);

const knownSignal = (signal: NodeJS.Signals | number | null | undefined) =>
  signal == null ||
  (typeof signal === "number" ? Object.values(system.signals) : Object.keys(system.signals)).some(
    (known) => known === signal,
  );

function streamOf(asked: unknown, place: number): ChildStream | undefined {
  if (asked === "pipe" || asked === "overlapped") return "pipe";
  if (asked === "ignore") return "ignore";
  if (asked === "inherit") return place;
  if (asked == null) return place < 3 ? "pipe" : "ignore";
  const fd = typeof asked === "object" && "fd" in asked ? asked.fd : asked;
  return typeof fd === "number" && fd >= 0 ? fd : undefined;
}

/** What Node would start for these arguments, or undefined to leave them to Node. */
function requestOf(
  file: unknown,
  args: readonly unknown[],
  options: SpawnOptions,
): ChildRequest | undefined {
  const { cwd, detached, shell, argv0, timeout, signal, killSignal, stdio } = options;
  if (!whole(file) || file === "") return undefined;
  if (options.uid != null || options.gid != null) return undefined;
  if (cwd != null && !whole(cwd)) return undefined;
  if (detached != null && typeof detached !== "boolean") return undefined;
  if (argv0 != null && !whole(argv0)) return undefined;
  if (!counts(timeout) || !knownSignal(killSignal)) return undefined;
  if (signal !== undefined && !(signal instanceof AbortSignal)) return undefined;
  // Node warns of arguments a shell reads unescaped.
  if (shell && (args.length > 0 || (shell !== true && !whole(shell)))) return undefined;
  // Node hands a coverage run's folder to children given another environment.
  if (process.env.NODE_V8_COVERAGE) return undefined;

  const asked = Array.isArray(stdio) ? [...stdio] : Array(3).fill(stdio || "pipe");
  while (asked.length < 3) asked.push(undefined);
  const streams = asked.map(streamOf);
  if (!streams.every((stream) => stream !== undefined)) return undefined;

  const env: string[] = [];
  const given = options.env || process.env;
  // Inherited names count, as they do for Node.
  for (const name in given) {
    const value = given[name];
    if (value !== undefined) env.push(`${name}=${value}`);
  }
  const program = shell ? (shell === true ? "/bin/sh" : shell) : file;
  const words = shell ? ["-c", file] : args.map(String);
  if (![...words, ...env].every(whole)) return undefined;
  return {
    file: program,
    argv: [argv0 ?? program, ...words],
    env,
    ...(cwd ? { cwd } : {}),
    ownSession: detached === true,
    streams,
    timeout,
    killSignal,
    signal,
  };
}

/** Node's own error for a cancelled child, which it does not export. */
function abortError(cause: unknown): Error {
  const error = new Error("The operation was aborted", { cause });
  return Object.assign(error, { name: "AbortError", code: "ABORT_ERR" });
}

function startChild(start: StartProgram, request: ChildRequest): ChildProcess {
  const { timeout, signal } = request;
  const killSignal = request.killSignal ?? undefined;
  const child = new StartedChild(start, request);
  const stop = (error?: Error) => {
    try {
      if (child.kill(killSignal) && error) child.emit("error", error);
    } catch (refused) {
      child.emit("error", refused);
    }
  };
  if (timeout) {
    const limit = setTimeout(stop, timeout);
    child.once("close", () => clearTimeout(limit));
  }
  if (signal) {
    const cancel = () => stop(abortError(signal.reason));
    if (signal.aborted) process.nextTick(cancel);
    else {
      const listening = addAbortListener(signal, cancel);
      child.once("exit", () => listening[Symbol.dispose]());
    }
  }
  return child as unknown as ChildProcess;
}

type Output = string | Buffer;

type ExecFileDone = (error: ExecFileException | null, stdout: Output, stderr: Output) => void;

type ExecFileOptions = SpawnOptions & { encoding?: string | null; maxBuffer?: number };

/** What a child writes to one stream, up to `maxBuffer` bytes. */
function collect(
  stream: Socket,
  encoding: BufferEncoding | undefined,
  maxBuffer: number,
  overflow: () => void,
): () => Output {
  const chunks: Output[] = [];
  let bytes = 0;
  if (encoding) stream.setEncoding(encoding);
  stream.on("data", (chunk: Output) => {
    const left = maxBuffer - bytes;
    const size = Buffer.byteLength(chunk, stream.readableEncoding ?? undefined);
    bytes += size;
    if (size <= left) {
      chunks.push(chunk);
      return;
    }
    chunks.push(chunk.slice(0, left));
    overflow();
  });
  return () =>
    stream.readableEncoding ? chunks.join("") : Buffer.concat(chunks as readonly Buffer[]);
}

/** execFile's part after the start: the child's output and end, told once to `done`. */
function tellWhenDone(
  child: ChildProcess,
  command: string,
  options: ExecFileOptions,
  done: ExecFileDone | undefined,
): void {
  const { maxBuffer = MAX_BUFFER_BYTES, killSignal } = options;
  const asked = options.encoding === undefined ? "utf8" : options.encoding;
  const encoding = asked && asked !== "buffer" && Buffer.isEncoding(asked) ? asked : undefined;
  let failure: Error | undefined;
  let stopped = false;
  let told = false;
  const letGo = () => {
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
  const stop = () => {
    letGo();
    stopped = true;
    child.kill((killSignal ?? undefined) as NodeJS.Signals | undefined);
  };
  const read = (name: "stdout" | "stderr") => {
    const stream = child[name] as Socket | null;
    if (!stream) return () => (encoding ? "" : Buffer.alloc(0));
    return collect(stream, encoding, maxBuffer, () => {
      failure = Object.assign(new RangeError(`${name} maxBuffer length exceeded`), {
        code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
      });
      stop();
    });
  };
  const stdout = read("stdout");
  const stderr = read("stderr");
  const limit = options.timeout ? setTimeout(stop, options.timeout) : undefined;
  const tell = (code: number | null, signal: NodeJS.Signals | null) => {
    if (told) return;
    told = true;
    clearTimeout(limit);
    if (!done) return;
    const [out, err] = [stdout(), stderr()];
    if (!failure && code === 0 && signal === null) {
      done(null, out, err);
      return;
    }
    failure ??= Object.assign(new Error(`Command failed: ${command}\n${err}`), {
      code: code !== null && code < 0 ? getSystemErrorName(code) : code,
      killed: child.killed || stopped,
      signal,
    });
    done(Object.assign(failure, { cmd: command }) as ExecFileException, out, err);
  };
  child.on("close", tell);
  child.on("error", (error) => {
    failure = error;
    letGo();
    tell(null, null);
  });
}

/** Node's optional arguments, in each order it takes them. */
function execFileArguments(given: readonly unknown[]): {
  args: readonly unknown[];
  options: ExecFileOptions;
  done: ExecFileDone | undefined;
} {
  const [first] = given;
  const left = Array.isArray(first) || first == null ? given.slice(1) : given;
  const told = typeof left[0] === "function";
  return {
    args: Array.isArray(first) ? first : [],
    options: (told ? {} : (left[0] ?? {})) as ExecFileOptions,
    done: ((told ? left[0] : left[1]) ?? undefined) as ExecFileDone | undefined,
  };
}

/**
 * Once this settles, the programs this thread starts through
 * node:child_process start without a copy of the process. Node keeps `fork`
 * and the functions that wait for their program, and every start where the
 * other one cannot be opened.
 */
export async function startChildrenWithoutCopying(): Promise<void> {
  const start = await openProgramStart();
  if (!start) return;
  const node = { spawn: childProcess.spawn, execFile: childProcess.execFile };

  const spawn = (file: unknown, ...given: unknown[]): ChildProcess => {
    const [args, options] = Array.isArray(given[0]) || given[0] == null ? given : [[], given[0]];
    const request =
      options == null || typeof options === "object"
        ? requestOf(file, (args ?? []) as readonly unknown[], options ?? {})
        : undefined;
    if (request) return startChild(start, request);
    const { stdio } = (options ?? {}) as SpawnOptions;
    if (Array.isArray(stdio))
      for (const stream of stdio) if (stream instanceof Socket) handedOn.add(stream);
    return Reflect.apply(node.spawn, childProcess, [file, ...given]);
  };

  const execFile = (file: unknown, ...given: unknown[]): ChildProcess => {
    const { args, options, done } = execFileArguments(given);
    const understood =
      typeof options === "object" &&
      (done === undefined || typeof done === "function") &&
      (options.maxBuffer === undefined || options.maxBuffer >= 0) &&
      counts(options.timeout) &&
      knownSignal(options.killSignal);
    // The rest of what spawn takes is not execFile's to choose, and the time
    // limit and its signal are kept here.
    const { cwd, env, gid, uid, shell, signal } = options;
    const request = understood
      ? requestOf(file, args, { cwd, env, gid, uid, shell, signal })
      : undefined;
    if (!request) return Reflect.apply(node.execFile, childProcess, [file, ...given]);
    const child = startChild(start, request);
    tellWhenDone(child, [file, ...args].join(" "), options, done);
    return child;
  };

  const execFilePromise = (file: unknown, ...given: unknown[]) => {
    let done: ExecFileDone = () => undefined;
    const promise = new Promise((resolve, reject) => {
      done = (error, stdout, stderr) =>
        error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr });
    });
    return Object.assign(promise, { child: execFile(file, ...given, done) });
  };
  Object.defineProperty(execFile, promisify.custom, { value: execFilePromise });

  Object.assign(childProcess, { spawn, execFile });
  // Modules that import these names hold a copy, which this renews.
  syncBuiltinESMExports();
}
