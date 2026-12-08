import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { userInfo } from "node:os";
import { join, posix, win32 } from "node:path";
import {
  isManagedPolicyKey,
  type ManagedPolicyValues,
  POLICY_KEY_LENGTH_MAX,
  POLICY_UNKNOWN_KEYS_MAX,
  type PolicySource,
  type PolicySourceKind,
} from "@shared/managedPolicy";
import { hostEnv } from "../hostEnv";

/**
 * Where an administrator's policy is read from (docs/managed-policy.md,
 * "Sources"). Every place here is one only an administrator writes; nothing
 * under the person's home or the app's data is ever a source, so a person or
 * a repository cannot add one that loosens it - and since the strictest value
 * wins, any source that is added can only tighten it.
 */

/** The configuration profile's preference domain on a Mac. */
export const POLICY_DOMAIN = "com.getinfinitary.infinitary";
export const POLICY_FILE = "managed-policy.json";
export const POLICY_DROP_IN = "managed-policy.d";
/** A configuration profile's own keys start with this; they are the profile's, not the policy's. */
// i18n-exempt: a key prefix macOS profiles use, never words shown to a person
const PROFILE_OWN_KEYS = "Payload";
/** The Windows policy key, read under both HKLM and HKCU. */
export const POLICY_REGISTRY_KEY = "SOFTWARE\\Policies\\Infinitary";

export type PolicyPlaces = {
  /** The managed preferences folder a Mac's profiles are written to, with this account's beside it. */
  profiles?: { folder: string; user: string };
  /** The folder holding `managed-policy.json` and its drop-in folder. */
  folder?: string;
  /** Whether the Windows policy keys are read. */
  registry?: boolean;
};

/**
 * The places one computer reads, by its system. A stand-in folder (a
 * journey's, never a packaged app's: `standIns.ts`) replaces every place
 * with folders inside it, so a run never reads this computer's own policy.
 */
export function policyPlacesFor(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  standIn?: string,
): PolicyPlaces {
  const user = userInfo().username;
  if (standIn)
    return {
      // i18n-exempt: a folder name macOS gives, never words shown to a person
      profiles: { folder: join(standIn, "Managed Preferences"), user },
      folder: standIn,
    };
  if (platform === "darwin")
    return {
      profiles: { folder: "/Library/Managed Preferences", user },
      folder: "/Library/Application Support/Infinitary",
    };
  if (platform === "win32")
    return {
      folder: win32.join(env.ProgramData || env.ALLUSERSPROFILE || "C:\\ProgramData", "Infinitary"),
      registry: true,
    };
  return { folder: posix.join("/etc", "infinitary") };
}

/** What the reader asks of the system, so a test can stand in for `reg.exe` alone. */
export type PolicyIo = {
  /** A file's text, or null when nothing is there; any other failure throws. */
  readText: (path: string) => Promise<string | null>;
  /** A folder's entries, or null when there is no folder. */
  list: (folder: string) => Promise<string[] | null>;
  /** Runs a system program and answers its exit code and output. */
  run: (file: string, args: readonly string[]) => Promise<{ code: number; stdout: string }>;
  /** The program that reads a property list: `/usr/bin/plutil`. */
  plutil: string;
  /** `reg.exe` in the system folder. */
  reg: string;
};

function absent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export function systemPolicyIo(): PolicyIo {
  const env = hostEnv();
  return {
    readText: async (path) => {
      try {
        return await readFile(path, "utf8");
      } catch (error) {
        if (absent(error)) return null;
        throw error;
      }
    },
    list: async (folder) => {
      try {
        return await readdir(folder);
      } catch (error) {
        if (absent(error)) return null;
        throw error;
      }
    },
    run: (file, args) =>
      new Promise((resolve) => {
        execFile(
          file,
          [...args],
          { env, timeout: 10_000, maxBuffer: 1024 * 1024, windowsHide: true },
          (error, stdout) => {
            const code = error ? (typeof error.code === "number" ? error.code : -1) : 0;
            resolve({ code, stdout: String(stdout ?? "") });
          },
        );
      }),
    plutil: "/usr/bin/plutil",
    reg: win32.join(env.SystemRoot || env.windir || "C:\\Windows", "System32", "reg.exe"),
  };
}

/**
 * One source's keys from a parsed object: a known key must be a boolean,
 * and any other type makes the whole source unreadable rather than guessed
 * at; an unknown key is listed and does nothing. A Mac profile's own
 * `Payload…` keys are the profile's, not the policy's.
 */
export function sourceOf(kind: PolicySourceKind, location: string, parsed: unknown): PolicySource {
  const unreadable: PolicySource = {
    kind,
    location,
    state: "unreadable",
    values: {},
    unknownKeys: [],
  };
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return unreadable;
  const values: ManagedPolicyValues = {};
  const unknownKeys: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (isManagedPolicyKey(key)) {
      if (typeof value !== "boolean") return unreadable;
      values[key] = value;
    } else if (!key.startsWith(PROFILE_OWN_KEYS) && unknownKeys.length < POLICY_UNKNOWN_KEYS_MAX)
      unknownKeys.push(key.slice(0, POLICY_KEY_LENGTH_MAX));
  }
  return { kind, location, state: "read", values, unknownKeys };
}

/** A JSON file's source, or null when the file is not there. */
async function jsonSource(
  io: PolicyIo,
  kind: PolicySourceKind,
  path: string,
): Promise<PolicySource | null> {
  let text: string | null;
  try {
    text = await io.readText(path);
  } catch {
    return sourceOf(kind, path, undefined);
  }
  if (text === null) return null;
  try {
    return sourceOf(kind, path, JSON.parse(text));
  } catch {
    return sourceOf(kind, path, undefined);
  }
}

/**
 * A configuration profile's preferences, read as a file with `plutil`, never
 * through the person's own defaults domain, which they may write. Null when
 * no profile put the file there.
 */
async function profileSource(
  io: PolicyIo,
  kind: PolicySourceKind,
  path: string,
): Promise<PolicySource | null> {
  try {
    // Present at all? Its bytes are binary or XML, so only plutil reads them.
    if ((await io.readText(path)) === null) return null;
  } catch {
    return sourceOf(kind, path, undefined);
  }
  const { code, stdout } = await io.run(io.plutil, ["-convert", "json", "-o", "-", "--", path]);
  if (code !== 0) return sourceOf(kind, path, undefined);
  try {
    return sourceOf(kind, path, JSON.parse(stdout));
  } catch {
    return sourceOf(kind, path, undefined);
  }
}

/**
 * The values of `reg query`'s answer for one key: its own values only, as
 * `name  REG_TYPE  data` lines, until the first subkey. A known key is a
 * REG_DWORD of 0 or 1; anything else is not a value of this policy.
 */
export function registryObject(answer: string, key: string): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  let inKey = false;
  for (const line of answer.split(/\r?\n/)) {
    if (/^HKEY_/i.test(line)) {
      if (inKey) break;
      inKey = line.trim().toLowerCase() === key.toLowerCase();
      continue;
    }
    if (!inKey) continue;
    const match = /^\s+(\S(?:.*?\S)?)\s{2,}(REG_[A-Z_]+)\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, name, type, data] = match as unknown as [string, string, string, string];
    if (type === "REG_DWORD" && /^0x[01]$/i.test(data.trim()))
      values[name] = data.trim().endsWith("1");
    else values[name] = `${type} ${data.trim()}`;
  }
  return values;
}

/**
 * One Windows policy key. `reg query` answers a missing key and an unreadable
 * one alike, in the system's language, so a refused key is told apart by its
 * parent: Policies is always there, and lists the key when it exists.
 */
async function registrySource(
  io: PolicyIo,
  kind: PolicySourceKind,
  hive: "HKLM" | "HKCU",
): Promise<PolicySource | null> {
  const long = hive === "HKLM" ? "HKEY_LOCAL_MACHINE" : "HKEY_CURRENT_USER";
  const location = `${long}\\${POLICY_REGISTRY_KEY}`;
  const answer = await io.run(io.reg, ["query", location, "/reg:64"]);
  if (answer.code === 0) return sourceOf(kind, location, registryObject(answer.stdout, location));
  const parent = location.slice(0, location.lastIndexOf("\\"));
  const listing = await io.run(io.reg, ["query", parent, "/reg:64"]);
  if (listing.code !== 0) return sourceOf(kind, location, undefined);
  const listed = listing.stdout
    .split(/\r?\n/)
    .some((line) => line.trim().toLowerCase() === location.toLowerCase());
  return listed ? sourceOf(kind, location, undefined) : null;
}

/**
 * Every source present on this computer, in a fixed order: the profiles,
 * the registry keys, the policy file, then its drop-in folder's `.json`
 * files by name. A drop-in folder that is there but cannot be listed is
 * itself an unreadable source.
 */
export async function readPolicySources(
  places: PolicyPlaces,
  io: PolicyIo,
): Promise<PolicySource[]> {
  const found: (PolicySource | null)[] = [];
  if (places.profiles) {
    const file = `${POLICY_DOMAIN}.plist`;
    found.push(await profileSource(io, "mac-profile", join(places.profiles.folder, file)));
    found.push(
      await profileSource(
        io,
        "mac-profile-user",
        join(places.profiles.folder, places.profiles.user, file),
      ),
    );
  }
  if (places.registry) {
    found.push(await registrySource(io, "windows-machine", "HKLM"));
    found.push(await registrySource(io, "windows-user", "HKCU"));
  }
  if (places.folder) {
    found.push(await jsonSource(io, "file", join(places.folder, POLICY_FILE)));
    const dropIn = join(places.folder, POLICY_DROP_IN);
    let names: string[] | null;
    try {
      names = await io.list(dropIn);
    } catch {
      names = null;
      found.push(sourceOf("drop-in", dropIn, undefined));
    }
    for (const name of (names ?? []).filter((entry) => entry.endsWith(".json")).sort())
      found.push(await jsonSource(io, "drop-in", join(dropIn, name)));
  }
  return found.filter((source): source is PolicySource => source !== null);
}

/** The folders a watch follows: each place's folder, whether or not it is there yet. */
export function watchedFolders(places: PolicyPlaces): string[] {
  const folders: string[] = [];
  if (places.profiles)
    folders.push(places.profiles.folder, join(places.profiles.folder, places.profiles.user));
  if (places.folder) folders.push(places.folder, join(places.folder, POLICY_DROP_IN));
  return folders;
}

/** Whether a path is a folder now; a watch is set only on one. */
export async function isFolder(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}
