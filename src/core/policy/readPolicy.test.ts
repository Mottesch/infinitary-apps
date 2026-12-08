import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import {
  type PolicyIo,
  policyPlacesFor,
  readPolicySources,
  registryObject,
  systemPolicyIo,
} from "./readPolicy";

// The approved enterprise controls plan's reader (docs/managed-policy.md,
// "Sources" and "The strictest value wins"): the policy file and its drop-in
// folder on real files, and the Windows policy keys from `reg query`'s own
// answers, with a source that is there but cannot be read reading unreadable
// (the captain's answer "unreadable") and one that is not there absent.

const MACHINE = "HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Infinitary";
const USER = "HKEY_CURRENT_USER\\SOFTWARE\\Policies\\Infinitary";

/**
 * `reg query` as Windows answers it, by the key asked: its output lines and
 * exit code. A key that is missing and one that is refused both exit 1.
 */
type RegAnswers = Record<string, { code: number; stdout: string }>;

const NOT_FOUND = {
  code: 1,
  stdout: "",
};

/** The Policies key's listing, naming the subkeys it holds. */
function policies(hive: "HKEY_LOCAL_MACHINE" | "HKEY_CURRENT_USER", ...subkeys: string[]) {
  return {
    code: 0,
    stdout: ["", ...subkeys.map((name) => `${hive}\\SOFTWARE\\Policies\\${name}`), ""].join("\r\n"),
  };
}

function registryIo(answers: RegAnswers): PolicyIo & { asked: string[][] } {
  const asked: string[][] = [];
  return {
    ...systemPolicyIo(),
    reg: "C:\\Windows\\System32\\reg.exe",
    asked,
    run: async (file, args) => {
      asked.push([file, ...args]);
      return answers[args[1] ?? ""] ?? NOT_FOUND;
    },
  };
}

describe("the policy file and its drop-in folder", () => {
  it("reads nothing where no file is", async () => {
    const folder = scratchDir("policy-none-");
    expect(await readPolicySources({ folder }, systemPolicyIo())).toEqual([]);
  });

  it("reads the file, then the drop-in's .json files by name, listing unknown keys", async () => {
    const folder = scratchDir("policy-files-");
    writeFileSync(join(folder, "managed-policy.json"), '{"disableBrowser": true}\n');
    const dropIn = join(folder, "managed-policy.d");
    mkdirSync(dropIn);
    writeFileSync(join(dropIn, "50-remote.json"), '{"disableRemoteAccess": false}');
    writeFileSync(
      join(dropIn, "10-team.json"),
      '{"disableRemoteAccess": true, "allowTelemetry": false, "proxy": "http://example"}',
    );
    writeFileSync(join(dropIn, "README.txt"), "not a source");
    expect(await readPolicySources({ folder }, systemPolicyIo())).toEqual([
      {
        kind: "file",
        location: join(folder, "managed-policy.json"),
        state: "read",
        values: { disableBrowser: true },
        unknownKeys: [],
      },
      {
        kind: "drop-in",
        location: join(dropIn, "10-team.json"),
        state: "read",
        values: { disableRemoteAccess: true },
        unknownKeys: ["allowTelemetry", "proxy"],
      },
      {
        kind: "drop-in",
        location: join(dropIn, "50-remote.json"),
        state: "read",
        values: { disableRemoteAccess: false },
        unknownKeys: [],
      },
    ]);
  });

  it.each([
    ["not JSON", "{ disableBrowser: true"],
    ["not an object", "[true]"],
    ["a known key that is a string", '{"disableBrowser": "true"}'],
    ["a known key that is a number", '{"disableRemoteAccess": 1}'],
  ])("reads a file that is %s as unreadable, with nothing taken from it", async (_, text) => {
    const folder = scratchDir("policy-broken-");
    writeFileSync(join(folder, "managed-policy.json"), text);
    expect(await readPolicySources({ folder }, systemPolicyIo())).toEqual([
      {
        kind: "file",
        location: join(folder, "managed-policy.json"),
        state: "unreadable",
        values: {},
        unknownKeys: [],
      },
    ]);
  });

  it("reads a policy file it cannot open as unreadable", async () => {
    const folder = scratchDir("policy-folder-");
    // A folder where the file should be: present, and no read gives its text.
    mkdirSync(join(folder, "managed-policy.json"));
    expect(await readPolicySources({ folder }, systemPolicyIo())).toEqual([
      {
        kind: "file",
        location: join(folder, "managed-policy.json"),
        state: "unreadable",
        values: {},
        unknownKeys: [],
      },
    ]);
  });
});

describe("the Windows policy keys", () => {
  it("reads both keys' REG_DWORD values in the 64-bit view", async () => {
    const io = registryIo({
      [MACHINE]: {
        code: 0,
        stdout: [
          "",
          MACHINE,
          "    disableBrowser    REG_DWORD    0x1",
          "    disableRemoteAccess    REG_DWORD    0x0",
          "    Proxy Server    REG_SZ    http://proxy.example:8080",
          "",
          `${MACHINE}\\Extensions`,
          "",
        ].join("\r\n"),
      },
      [USER]: {
        code: 0,
        stdout: ["", USER, "    disableRemoteAccess    REG_DWORD    0x1", ""].join("\r\n"),
      },
    });
    expect(await readPolicySources({ registry: true }, io)).toEqual([
      {
        kind: "windows-machine",
        location: MACHINE,
        state: "read",
        values: { disableBrowser: true, disableRemoteAccess: false },
        unknownKeys: ["Proxy Server"],
      },
      {
        kind: "windows-user",
        location: USER,
        state: "read",
        values: { disableRemoteAccess: true },
        unknownKeys: [],
      },
    ]);
    expect(io.asked.slice(0, 2)).toEqual([
      ["C:\\Windows\\System32\\reg.exe", "query", MACHINE, "/reg:64"],
      ["C:\\Windows\\System32\\reg.exe", "query", USER, "/reg:64"],
    ]);
  });

  it("reads a key missing from Policies as no source", async () => {
    const io = registryIo({
      "HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies": policies(
        "HKEY_LOCAL_MACHINE",
        "Microsoft",
        "Google",
      ),
      "HKEY_CURRENT_USER\\SOFTWARE\\Policies": policies("HKEY_CURRENT_USER", "Microsoft"),
    });
    expect(await readPolicySources({ registry: true }, io)).toEqual([]);
  });

  it("reads a key Policies lists but reg could not read as unreadable", async () => {
    const io = registryIo({
      "HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies": policies(
        "HKEY_LOCAL_MACHINE",
        "Microsoft",
        "Infinitary",
      ),
      "HKEY_CURRENT_USER\\SOFTWARE\\Policies": policies("HKEY_CURRENT_USER"),
    });
    expect(await readPolicySources({ registry: true }, io)).toEqual([
      {
        kind: "windows-machine",
        location: MACHINE,
        state: "unreadable",
        values: {},
        unknownKeys: [],
      },
    ]);
  });

  it("reads a value that is not a REG_DWORD of 0 or 1 as unreadable", async () => {
    const io = registryIo({
      [MACHINE]: {
        code: 0,
        stdout: ["", MACHINE, "    disableBrowser    REG_SZ    1", ""].join("\r\n"),
      },
      [USER]: {
        code: 0,
        stdout: ["", USER, "    disableBrowser    REG_DWORD    0x2", ""].join("\r\n"),
      },
    });
    expect((await readPolicySources({ registry: true }, io)).map((source) => source.state)).toEqual(
      ["unreadable", "unreadable"],
    );
  });

  it("takes only the key's own values, never a subkey's", () => {
    const answer = [
      "",
      MACHINE,
      "    disableBrowser    REG_DWORD    0x0",
      "",
      `${MACHINE}\\Later`,
      "    disableBrowser    REG_DWORD    0x1",
      "",
    ].join("\r\n");
    expect(registryObject(answer, MACHINE)).toEqual({ disableBrowser: false });
  });
});

describe("where each system reads", () => {
  it("names only places an administrator writes", () => {
    const mac = policyPlacesFor("darwin", {});
    expect(mac.profiles?.folder).toBe("/Library/Managed Preferences");
    expect(mac.folder).toBe("/Library/Application Support/Infinitary");
    expect(mac.registry).toBeUndefined();
    expect(policyPlacesFor("win32", { ProgramData: "D:\\ProgramData" })).toEqual({
      folder: "D:\\ProgramData\\Infinitary",
      registry: true,
    });
    expect(policyPlacesFor("linux", { HOME: "/home/someone" })).toEqual({
      folder: "/etc/infinitary",
    });
  });

  it("reads a journey's stand-in folder instead of every system place", () => {
    const places = policyPlacesFor("win32", {}, "/scratch/policy");
    expect(places.folder).toBe("/scratch/policy");
    expect(places.profiles?.folder).toBe(join("/scratch/policy", "Managed Preferences"));
    expect(places.registry).toBeUndefined();
  });
});
