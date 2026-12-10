import { constants as files } from "node:fs";
import { constants as system } from "node:os";

/**
 * Starts a program on Linux through glibc's posix_spawn and reads its exit
 * (docs/architecture.md, "Starting a child on Linux"). The new process shares
 * this one's memory until its program runs, where a fork copies the page
 * tables of it. The calling thread still waits until then, a short time that
 * does not grow with the memory this process holds. Everything the child
 * finds - its streams, folder, signals and the search for its program - is as
 * libuv leaves it.
 */

const LIBC = "libc.so.6";
// i18n-exempt: a C declaration koffi reads
const POSIX_SPAWN =
  "int posix_spawn(_Out_ int *pid, const char *path, void *actions, void *attributes, const char **argv, const char **envp)";
// i18n-exempt: a C declaration koffi reads
const ADD_OPEN =
  "int posix_spawn_file_actions_addopen(void *actions, int fd, const char *path, int flags, unsigned int mode)";

/** glibc's values on Linux, the same on x64 and arm64, which Node's constants leave out. */
const AF_UNIX = 1;
const SOCK_STREAM = 1;
const SOCK_CLOEXEC = 0o2000000;
const F_GETFL = 3;
const F_SETFL = 4;
const F_DUPFD_CLOEXEC = 1030;
const WNOHANG = 1;
const POSIX_SPAWN_SETSIGDEF = 0x04;
const POSIX_SPAWN_SETSIGMASK = 0x08;
const POSIX_SPAWN_SETSID = 0x80;

/** Room for each of glibc's opaque structs; the largest, posix_spawnattr_t, is 336 bytes. */
const STRUCT_BYTES = 512;

/** Where execvp looks when the child's environment has no PATH. */
const DEFAULT_PATH = "/bin:/usr/bin";

const { errno } = system;

/** What execvp passes over on its way along PATH; any other refusal ends its search. */
const NOT_IN_THIS_FOLDER: readonly number[] = [
  errno.ENOENT,
  errno.ENOTDIR,
  errno.ESTALE,
  errno.ENODEV,
  errno.ETIMEDOUT,
];

/** Each signal's first name: the system gives SIGABRT and SIGIO a second one. */
const signalNames = new Map<number, NodeJS.Signals>();
for (const [name, number] of Object.entries(system.signals))
  if (!signalNames.has(number)) signalNames.set(number, name as NodeJS.Signals);

/** One of the child's numbered streams: a pipe to this process, one of its descriptors, or nothing. */
export type ChildStream = "pipe" | "ignore" | number;

export type ProgramEnd = (code: number | null, signal: NodeJS.Signals | null) => void;

export type ProgramStart = {
  file: string;
  /** The child's arguments, its own name first. */
  argv: readonly string[];
  /** The child's whole environment, each as `NAME=value`. */
  env: readonly string[];
  cwd?: string;
  /** Whether the child leads a session and a process group of its own. */
  ownSession: boolean;
  streams: readonly ChildStream[];
  /**
   * Hears the exit of a started child as soon as it is read, from when the
   * system may give its number to another program. The exits of others may
   * still wait then, so the caller's listeners hear of it in a later turn.
   */
  onEnd: ProgramEnd;
};

/**
 * The started child, or the system's number for refusing it. `pipes` holds
 * this process's end of each piped stream by the stream's number, the
 * caller's to close. A refused start has them too, each at its end; only one
 * refused for want of descriptors has none.
 */
export type ProgramStarted = { pipes: Map<number, number> } & (
  | { pid: number; refused?: undefined }
  | { pid?: undefined; refused: number }
);

type Libc = Awaited<ReturnType<typeof openLibc>>;

async function openLibc() {
  // An import at the top would refuse this whole module where koffi's native
  // library does not load, and with it the answer that leaves starts to Node.
  const { default: koffi } = await import("koffi");
  const library = koffi.load(LIBC);
  // i18n-exempt: C declarations koffi reads
  return {
    spawn: library.func(POSIX_SPAWN),
    initActions: library.func("int posix_spawn_file_actions_init(void *actions)"),
    destroyActions: library.func("int posix_spawn_file_actions_destroy(void *actions)"),
    addDup2: library.func("int posix_spawn_file_actions_adddup2(void *actions, int fd, int to)"),
    addOpen: library.func(ADD_OPEN),
    addChdir: library.func(
      "int posix_spawn_file_actions_addchdir_np(void *actions, const char *path)",
    ),
    initAttributes: library.func("int posix_spawnattr_init(void *attributes)"),
    destroyAttributes: library.func("int posix_spawnattr_destroy(void *attributes)"),
    setFlags: library.func("int posix_spawnattr_setflags(void *attributes, short flags)"),
    setDefaultSignals: library.func(
      "int posix_spawnattr_setsigdefault(void *attributes, void *signals)",
    ),
    setSignalMask: library.func("int posix_spawnattr_setsigmask(void *attributes, void *signals)"),
    fillSignals: library.func("int sigfillset(void *signals)"),
    emptySignals: library.func("int sigemptyset(void *signals)"),
    socketPair: library.func("int socketpair(int domain, int type, int protocol, void *fds)"),
    control: library.func("int fcntl(int fd, int command, int value)"),
    access: library.func("int access(const char *path, int mode)"),
    close: library.func("int close(int fd)"),
    waitFor: library.func("int waitpid(int pid, void *status, int options)"),
    /** The system's number for the refusal the last call met. */
    refusal: () => koffi.errno(),
  };
}

/** Started children whose exit is still to be read. */
const running = new Map<number, ProgramEnd>();

/**
 * Reads the exit of each child that ended. The system merges the signals of
 * children that end together, so each is asked, and only by its own number: a
 * wait for any child would take the exits of the ones Node and Chromium start.
 */
function readExits(c: Libc): void {
  const status = new Int32Array(1);
  for (const [pid, onEnd] of running) {
    if (c.waitFor(pid, status, WNOHANG) !== pid) continue;
    running.delete(pid);
    const ended = status[0] ?? 0;
    const signal = signalNames.get(ended & 0x7f) ?? null;
    onEnd(signal ? null : (ended >> 8) & 0xff, signal);
  }
}

/** The child's end of each stream, undefined where it has nothing there. */
type ChildEnds = (number | undefined)[];

/**
 * Opens the child's ends, and this process's end of each pipe. `made`
 * gathers the child's descriptors, for the caller to close once it started.
 */
function openStreams(
  c: Libc,
  streams: readonly ChildStream[],
  pipes: Map<number, number>,
  made: number[],
): ChildEnds | undefined {
  const ends: ChildEnds = [];
  for (const [place, stream] of streams.entries()) {
    if (stream === "pipe") {
      const pair = new Int32Array(2);
      if (c.socketPair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair) !== 0) return undefined;
      const [here = -1, there = -1] = pair;
      pipes.set(place, here);
      made.push(there);
      ends.push(there);
    } else ends.push(stream === "ignore" ? undefined : stream);
  }
  // An end numbered below its place is moved out of the way: an earlier
  // stream put in the place it stands in would overwrite it.
  for (const [place, end] of ends.entries()) {
    if (end === undefined || end >= place) continue;
    const moved = c.control(end, F_DUPFD_CLOEXEC, streams.length);
    if (moved < 0) return undefined;
    made.push(moved);
    ends[place] = moved;
  }
  return ends;
}

/**
 * The actions that put each stream in its place, then enter the child's
 * folder. Answers 0, or the refusal of one: the child would run without it.
 */
function addActions(c: Libc, actions: Buffer, ends: ChildEnds, cwd: string | undefined): number {
  for (const [place, end] of ends.entries()) {
    if (end !== undefined) {
      const refused = c.addDup2(actions, end, place);
      if (refused) return refused;
      // Programs expect their standard streams to wait. The mode belongs to
      // the open file, not to the descriptor, so it is cleared from here.
      const mode = place <= 2 ? c.control(end, F_GETFL, 0) : 0;
      if (mode > 0 && mode & files.O_NONBLOCK) c.control(end, F_SETFL, mode & ~files.O_NONBLOCK);
    } else if (place <= 2) {
      const mode = place === 0 ? files.O_RDONLY : files.O_RDWR;
      const refused = c.addOpen(actions, place, "/dev/null", mode, 0);
      if (refused) return refused;
    }
  }
  return cwd ? c.addChdir(actions, cwd) : 0;
}

/** The child's signals and session. Answers 0 or the refusal. */
function setAttributes(c: Libc, attributes: Buffer, ownSession: boolean): number {
  const every = Buffer.alloc(STRUCT_BYTES);
  const none = Buffer.alloc(STRUCT_BYTES);
  c.fillSignals(every);
  c.emptySignals(none);
  const session = ownSession ? POSIX_SPAWN_SETSID : 0;
  return (
    // Handled signals reset by themselves; the ones this process ignores, as
    // Node ignores a broken pipe, would stay ignored in the child.
    c.setDefaultSignals(attributes, every) ||
    c.setSignalMask(attributes, none) ||
    c.setFlags(attributes, POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK | session)
  );
}

/** Runs `attempt` on the program as execvp finds it, and answers 0 or the refusal. */
function searchProgram(
  c: Libc,
  { file, env, cwd }: ProgramStart,
  attempt: (path: string) => number,
): number {
  // The child enters its folder before it looks for the program, so a folder
  // it cannot enter is the answer whatever PATH holds.
  if (cwd && c.access(`${cwd}/.`, files.X_OK) !== 0) return c.refusal();
  if (file.includes("/")) return attempt(file);
  const named = "PATH=";
  const path = env.find((pair) => pair.startsWith(named))?.slice(named.length);
  let answer: number = errno.ENOENT;
  let denied = false;
  for (const folder of (path ?? DEFAULT_PATH).split(":")) {
    const program = folder ? `${folder}/${file}` : file;
    // Joined as written: the system follows a link before the ".." after it.
    const fromHere = cwd && !program.startsWith("/") ? `${cwd}/${program}` : program;
    const there = c.access(fromHere, files.X_OK) === 0;
    answer = there ? attempt(program) : c.refusal();
    if (answer === errno.EACCES) denied = true;
    else if (!NOT_IN_THIS_FOLDER.includes(answer)) return answer;
  }
  return denied ? errno.EACCES : answer;
}

function start(c: Libc, program: ProgramStart): ProgramStarted {
  const pipes = new Map<number, number>();
  const made: number[] = [];
  const ends = openStreams(c, program.streams, pipes, made);
  if (!ends) {
    const refused = c.refusal();
    for (const fd of [...made, ...pipes.values()]) c.close(fd);
    return { refused, pipes: new Map() };
  }
  // Filled with zeros, each can be destroyed below even where the call that
  // sets it up was refused or never made.
  const actions = Buffer.alloc(STRUCT_BYTES);
  const attributes = Buffer.alloc(STRUCT_BYTES);
  const unprepared =
    c.initActions(actions) ||
    c.initAttributes(attributes) ||
    addActions(c, actions, ends, program.cwd) ||
    setAttributes(c, attributes, program.ownSession);
  const pid: [number] = [0];
  const env = [...program.env, null];
  const attempt = (path: string) => {
    const answer = c.spawn(pid, path, actions, attributes, [...program.argv, null], env);
    if (answer !== errno.ENOEXEC) return answer;
    // A script that names no program of its own runs in the system's shell.
    const script = ["/bin/sh", path, ...program.argv.slice(1), null];
    return c.spawn(pid, "/bin/sh", actions, attributes, script, env);
  };
  const refused = unprepared || searchProgram(c, program, attempt);
  c.destroyActions(actions);
  c.destroyAttributes(attributes);
  for (const fd of made) c.close(fd);
  if (refused) return { refused, pipes };
  running.set(pid[0], program.onEnd);
  return { pid: pid[0], pipes };
}

/**
 * The start, for this thread; undefined where koffi does not load or this
 * system's C library lacks one of the calls it makes. Only the main thread
 * hears the signal that tells of an exit.
 */
export async function openProgramStart(): Promise<
  ((program: ProgramStart) => ProgramStarted) | undefined
> {
  let c: Libc;
  try {
    c = await openLibc();
  } catch {
    return undefined;
  }
  process.on("SIGCHLD", () => readExits(c));
  return (program) => start(c, program);
}
