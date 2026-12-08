import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { type PolicyPlaces, readPolicySources, systemPolicyIo } from "./readPolicy";

// The approved enterprise controls plan's reader on Windows
// (docs/managed-policy.md, "Sources"): a policy key read with Windows' own
// reg.exe, here a throwaway key under this account's hive with its own
// Policies parent, so the real answers of a present key, a missing one, a
// value of the wrong type and a key whose rights refuse the read are what
// the reader takes; and, where an organization blocks reg.exe (the
// captain's answer "Read through PowerShell when reg.exe is blocked"), the
// same key read through Windows PowerShell. Only Windows has either.

const REG = "C:\\Windows\\System32\\reg.exe";
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

let root: string | undefined;

/** A throwaway `SOFTWARE\<root>\Policies` under this account, and the key in it. */
function throwawayKey(): { parent: string; key: string; location: string } {
  root = `SOFTWARE\\InfinitaryPolicyCheck-${randomUUID()}`;
  const parent = `${root}\\Policies`;
  execFileSync(REG, ["add", `HKCU\\${parent}`, "/f", "/reg:64"]);
  const key = `${parent}\\Infinitary`;
  return { parent, key, location: `HKEY_CURRENT_USER\\${key}` };
}

function setValue(key: string, name: string, type: string, data: string): void {
  execFileSync(REG, ["add", `HKCU\\${key}`, "/v", name, "/t", type, "/d", data, "/f", "/reg:64"]);
}

/** Denies or allows this account reading the key's values, as an administrator's rights might. */
function refuseReading(key: string, refuse: boolean): void {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${key}', [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree, [System.Security.AccessControl.RegistryRights]'ChangePermissions, ReadPermissions')`,
    "$acl = $key.GetAccessControl()",
    "$rule = New-Object System.Security.AccessControl.RegistryAccessRule([System.Security.Principal.WindowsIdentity]::GetCurrent().User, 'QueryValues', 'Deny')",
    refuse ? "$acl.AddAccessRule($rule)" : "[void]$acl.RemoveAccessRule($rule)",
    "$key.SetAccessControl($acl)",
    "$key.Close()",
  ].join("; ");
  powershell(script);
}

const placesFor = (key: string): PolicyPlaces => ({ registry: { key, hives: ["HKCU"] } });

/** The policy an organization sets to block registry tools for an account, reg.exe among them. */
const SYSTEM_POLICIES = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\System";

function powershell(script: string): void {
  execFileSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", script]);
}

/** Blocks or unblocks registry tools for this account; PowerShell undoes it, since reg.exe cannot. */
function blockRegistryTools(block: boolean): void {
  powershell(
    block
      ? `New-Item -Path '${SYSTEM_POLICIES}' -Force | Out-Null; New-ItemProperty -Path '${SYSTEM_POLICIES}' -Name DisableRegistryTools -PropertyType DWord -Value 1 -Force | Out-Null`
      : `Remove-ItemProperty -Path '${SYSTEM_POLICIES}' -Name DisableRegistryTools -ErrorAction SilentlyContinue`,
  );
}

afterEach(() => {
  if (root) execFileSync(REG, ["delete", `HKCU\\${root}`, "/f", "/reg:64"]);
  root = undefined;
});

describe.runIf(process.platform === "win32")("a Windows policy key", () => {
  it("reads a present key's REG_DWORD values and lists its other values", async () => {
    const { key, location } = throwawayKey();
    setValue(key, "disableBrowser", "REG_DWORD", "1");
    setValue(key, "disableRemoteAccess", "REG_DWORD", "0");
    setValue(key, "Proxy Server", "REG_SZ", "http://proxy.example:8080");
    expect(await readPolicySources(placesFor(key), systemPolicyIo())).toEqual([
      {
        kind: "windows-user",
        location,
        state: "read",
        values: { disableBrowser: true, disableRemoteAccess: false },
        unknownKeys: ["Proxy Server"],
      },
    ]);
  });

  it("reads no source where Policies holds no key of ours", async () => {
    const { key } = throwawayKey();
    expect(await readPolicySources(placesFor(key), systemPolicyIo())).toEqual([]);
  });

  it.each([
    ["a REG_SZ", "REG_SZ", "1"],
    ["a REG_DWORD other than 0 or 1", "REG_DWORD", "2"],
  ])("reads a known value that is %s as unreadable", async (_, type, data) => {
    const { key, location } = throwawayKey();
    setValue(key, "disableBrowser", type, data);
    expect(await readPolicySources(placesFor(key), systemPolicyIo())).toEqual([
      { kind: "windows-user", location, state: "unreadable", values: {}, unknownKeys: [] },
    ]);
  });

  describe("where an organization blocks reg.exe", () => {
    it("reg.exe refuses, and PowerShell reads the key's values", async () => {
      const { key, location } = throwawayKey();
      setValue(key, "disableRemoteAccess", "REG_DWORD", "1");
      setValue(key, "Proxy Server", "REG_SZ", "http://proxy.example:8080");
      blockRegistryTools(true);
      try {
        expect(() => execFileSync(REG, ["query", `HKCU\\${key}`, "/reg:64"])).toThrow();
        expect(await readPolicySources(placesFor(key), systemPolicyIo())).toEqual([
          {
            kind: "windows-user",
            location,
            state: "read",
            values: { disableRemoteAccess: true },
            unknownKeys: ["Proxy Server"],
          },
        ]);
      } finally {
        blockRegistryTools(false);
      }
    });

    it("reads no source where PowerShell finds no key of ours", async () => {
      const { key } = throwawayKey();
      blockRegistryTools(true);
      try {
        expect(await readPolicySources(placesFor(key), systemPolicyIo())).toEqual([]);
      } finally {
        blockRegistryTools(false);
      }
    });

    it("reads a key whose rights refuse PowerShell too as unreadable", async () => {
      const { key, location } = throwawayKey();
      setValue(key, "disableBrowser", "REG_DWORD", "0");
      refuseReading(key, true);
      blockRegistryTools(true);
      try {
        expect(await readPolicySources(placesFor(key), systemPolicyIo())).toEqual([
          { kind: "windows-user", location, state: "unreadable", values: {}, unknownKeys: [] },
        ]);
      } finally {
        blockRegistryTools(false);
        refuseReading(key, false);
      }
    });
  });

  it("reads a key whose rights refuse the read as unreadable", async () => {
    const { key, location } = throwawayKey();
    setValue(key, "disableBrowser", "REG_DWORD", "0");
    refuseReading(key, true);
    try {
      expect(await readPolicySources(placesFor(key), systemPolicyIo())).toEqual([
        { kind: "windows-user", location, state: "unreadable", values: {}, unknownKeys: [] },
      ]);
    } finally {
      refuseReading(key, false);
    }
  });
});
