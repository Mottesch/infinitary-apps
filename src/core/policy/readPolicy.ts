import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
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
import { z } from "zod";
import { hostEnv } from "../hostEnv";
import { hostPlatform } from "../platform";

/**
 * Where an administrator's policy is read from (docs/managed-policy.md,
 * "Sources"). Every place here is one an administrator controls: nothing
 * under the person's home or the app's data is ever a source, and no place
 * is found through the person's own environment alone, which they can set
 * without an administrator. Since the strictest value wins, any source that
 * is added can only tighten the policy; what an administrator must still do
 * is keep the policy folders read-only for standard users, so no one else
 * can delete a source there.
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

/** The Windows hives whose policy key is read: the machine's, then this account's. */
export type PolicyHive = "HKLM" | "HKCU";

export type PolicyPlaces = {
  /** The managed preferences folder a Mac's profiles are written to, with this account's beside it when the account is known. */
  profiles?: { folder: string; user?: string };
  /** The folders holding `managed-policy.json` and its drop-in folder, each read. */
  folders?: readonly string[];
  /** The Windows policy key, under `SOFTWARE\Policies`, and the hives it is read in. */
  registry?: { key: string; hives: readonly PolicyHive[] };
};

/** Windows' own shared app data folder, where it is installed in the usual place. */
const WINDOWS_PROGRAM_DATA = "C:\\ProgramData";

/**
 * This account's name, for its own profile folder on a Mac; unknown where
 * the system has no entry for the account, as in some containers, and then
 * only the machine's profile is read.
 */
function accountName(): string | undefined {
  try {
    return userInfo().username || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The places one computer reads, by its system. A stand-in folder (a
 * journey's, never a packaged app's: `standIns.ts`) replaces every place
 * with folders inside it, so a run never reads this computer's own policy.
 * On Windows the fixed shared folder is always read; one the environment
 * names elsewhere is read beside it, so a changed environment only adds.
 */
export function policyPlacesFor(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  standIn?: string,
): PolicyPlaces {
  if (standIn) {
    const user = platform === "darwin" ? accountName() : undefined;
    return {
      // i18n-exempt: a folder name macOS gives, never words shown to a person
      profiles: { folder: join(standIn, "Managed Preferences"), ...(user ? { user } : {}) },
      folders: [standIn],
    };
  }
  if (platform === "darwin") {
    const user = accountName();
    return {
      profiles: { folder: "/Library/Managed Preferences", ...(user ? { user } : {}) },
      folders: ["/Library/Application Support/Infinitary"],
    };
  }
  if (platform === "win32") {
    const fixed = win32.join(WINDOWS_PROGRAM_DATA, "Infinitary");
    const named = env.ProgramData || env.ALLUSERSPROFILE;
    const folders = [fixed];
    if (named) {
      const folder = win32.join(named, "Infinitary");
      if (folder.toLowerCase() !== fixed.toLowerCase()) folders.push(folder);
    }
    return { folders, registry: { key: POLICY_REGISTRY_KEY, hives: ["HKLM", "HKCU"] } };
  }
  return { folders: [posix.join("/etc", "infinitary")] };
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
  /** Windows PowerShell in the system folder, which reads the registry where `reg.exe` is blocked. */
  powershell: string;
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
    reg: windowsProgram(env, "System32", "reg.exe"),
    powershell: windowsProgram(env, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
  };
}

/** Where Windows is installed in the usual place. */
const WINDOWS_FOLDER = "C:\\Windows";

/**
 * One of Windows' own programs: from its usual place whenever it is there,
 * since the environment that names the system folder is the person's to
 * change, and from the environment's only on a PC with Windows installed
 * elsewhere.
 */
function windowsProgram(env: NodeJS.ProcessEnv, ...path: string[]): string {
  const usual = win32.join(WINDOWS_FOLDER, ...path);
  if (hostPlatform() !== "win32" || existsSync(usual)) return usual;
  return win32.join(env.SystemRoot || env.windir || WINDOWS_FOLDER, ...path);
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
 * one alike, in the system's language, so its parent is asked first: a
 * readable Policies lists the key when it exists, which also costs a PC with
 * no policy one `reg` a hive. When `reg` refuses the listing or the key -
 * "Prevent access to registry editing tools" makes it refuse every query, and
 * a Policies key whose rights refuse the account answers the same - PowerShell
 * reads the key instead, and only a key that neither can read is unreadable.
 */
async function registrySource(
  io: PolicyIo,
  kind: PolicySourceKind,
  hive: PolicyHive,
  key: string,
): Promise<PolicySource | null> {
  const long = hive === "HKLM" ? "HKEY_LOCAL_MACHINE" : "HKEY_CURRENT_USER";
  const location = `${long}\\${key}`;
  const parent = location.slice(0, location.lastIndexOf("\\"));
  const listing = await io.run(io.reg, ["query", parent, "/reg:64"]);
  if (listing.code !== 0) return powershellSource(io, kind, hive, key);
  const listed = listing.stdout
    .split(/\r?\n/)
    .some((line) => line.trim().toLowerCase() === location.toLowerCase());
  if (!listed) return null;
  const answer = await io.run(io.reg, ["query", location, "/reg:64"]);
  if (answer.code !== 0) return powershellSource(io, kind, hive, key);
  return sourceOf(kind, location, registryObject(answer.stdout, location));
}

/** What `powershellRead` prints: whether the key is there, and its values by name. */
const powershellAnswer = z.discriminatedUnion("state", [
  z.object({ state: z.literal("absent") }),
  z.object({ state: z.literal("refused") }),
  z.object({
    state: z.literal("read"),
    values: z.record(z.string(), z.object({ kind: z.string(), value: z.string() })),
  }),
]);

/** A PowerShell string literal: single quotes, each one inside doubled. */
const quoted = (text: string) => `'${text.replaceAll("'", "''")}'`;

/**
 * A script that reads one policy key through .NET's registry, in its 64-bit
 * view, as JSON: absent when Policies does not list it, refused when either
 * cannot be read, and otherwise each value's kind and data.
 */
function powershellRead(hive: PolicyHive, key: string): string {
  const cut = key.lastIndexOf("\\");
  const base = hive === "HKLM" ? "LocalMachine" : "CurrentUser";
  // i18n-exempt: a PowerShell script for the computer, never shown to a person
  return [
    "$ErrorActionPreference = 'Stop'",
    "try {",
    `$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey('${base}', 'Registry64')`,
    `$parent = $base.OpenSubKey(${quoted(key.slice(0, cut))})`,
    `if ($null -eq $parent -or -not ($parent.GetSubKeyNames() -contains ${quoted(key.slice(cut + 1))})) { '{"state":"absent"}'; exit 0 }`,
    `$key = $parent.OpenSubKey(${quoted(key.slice(cut + 1))})`,
    "$values = [ordered]@{}",
    "foreach ($name in $key.GetValueNames()) { if ($name) { $values[$name] = @{ kind = [string]$key.GetValueKind($name); value = [string]$key.GetValue($name) } } }",
    "@{ state = 'read'; values = $values } | ConvertTo-Json -Compress -Depth 4",
    `} catch { '{"state":"refused"}' }`,
  ].join("\n");
}

/**
 * One Windows policy key read through PowerShell, where `reg` could not
 * answer. A known value is a DWord of 0 or 1, as `registryObject` reads it.
 */
async function powershellSource(
  io: PolicyIo,
  kind: PolicySourceKind,
  hive: PolicyHive,
  key: string,
): Promise<PolicySource | null> {
  const location = `${hive === "HKLM" ? "HKEY_LOCAL_MACHINE" : "HKEY_CURRENT_USER"}\\${key}`;
  const { code, stdout } = await io.run(io.powershell, [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    powershellRead(hive, key),
  ]);
  let answer: z.infer<typeof powershellAnswer>;
  try {
    if (code !== 0) return sourceOf(kind, location, undefined);
    answer = powershellAnswer.parse(JSON.parse(stdout));
  } catch {
    return sourceOf(kind, location, undefined);
  }
  if (answer.state === "absent") return null;
  if (answer.state === "refused") return sourceOf(kind, location, undefined);
  const values: Record<string, unknown> = {};
  for (const [name, { kind: type, value }] of Object.entries(answer.values))
    values[name] = type === "DWord" && /^[01]$/.test(value) ? value === "1" : `${type} ${value}`;
  return sourceOf(kind, location, values);
}

/** One policy folder's file, then its drop-in folder's `.json` files by name. */
async function folderSources(io: PolicyIo, folder: string): Promise<(PolicySource | null)[]> {
  const dropIn = join(folder, POLICY_DROP_IN);
  const [file, names] = await Promise.all([
    jsonSource(io, "file", join(folder, POLICY_FILE)),
    io.list(dropIn).catch(() => undefined),
  ]);
  // A drop-in folder that is there but cannot be listed is itself unreadable.
  if (names === undefined) return [file, sourceOf("drop-in", dropIn, undefined)];
  const dropIns = await Promise.all(
    (names ?? [])
      .filter((entry) => entry.endsWith(".json"))
      .sort()
      .map((name) => jsonSource(io, "drop-in", join(dropIn, name))),
  );
  return [file, ...dropIns];
}

/**
 * Every source present on this computer, read side by side and listed in a
 * fixed order: the profiles, the registry keys, then each policy folder's
 * file and drop-ins.
 */
export async function readPolicySources(
  places: PolicyPlaces,
  io: PolicyIo,
): Promise<PolicySource[]> {
  const reads: Promise<PolicySource | null | (PolicySource | null)[]>[] = [];
  if (places.profiles) {
    const file = `${POLICY_DOMAIN}.plist`;
    reads.push(profileSource(io, "mac-profile", join(places.profiles.folder, file)));
    if (places.profiles.user)
      reads.push(
        profileSource(
          io,
          "mac-profile-user",
          join(places.profiles.folder, places.profiles.user, file),
        ),
      );
  }
  if (places.registry) {
    const { key } = places.registry;
    for (const hive of places.registry.hives)
      reads.push(
        registrySource(io, hive === "HKLM" ? "windows-machine" : "windows-user", hive, key),
      );
  }
  for (const folder of places.folders ?? []) reads.push(folderSources(io, folder));
  return (await Promise.all(reads))
    .flat()
    .filter((source): source is PolicySource => source !== null);
}

/** The folders a watch follows: each place's folder, whether or not it is there yet. */
export function watchedFolders(places: PolicyPlaces): string[] {
  const folders: string[] = [];
  if (places.profiles) {
    folders.push(places.profiles.folder);
    if (places.profiles.user) folders.push(join(places.profiles.folder, places.profiles.user));
  }
  for (const folder of places.folders ?? []) folders.push(folder, join(folder, POLICY_DROP_IN));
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
