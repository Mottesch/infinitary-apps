import { CONNECTION_PORT } from "@shared/connection";
import {
  type DeviceGrant,
  linkAddresses,
  PAIRING_LINK_ALSO_MAX,
  type ReachAtAnswer,
  typedDialAddress,
} from "@shared/devices";
import { HomeKeyMismatchError } from "./dial";
import { JoinedHome } from "./joinedHome";

/**
 * Try it under the Controlling row while the first mate is out of reach
 * (docs/view.md, "Out of reach: another address"): the typed address is
 * dialed once, pinned to the first mate's key, and kept only when the first
 * mate answered there. Another computer's key, or no answer, keeps nothing.
 *
 * `probe` is that one pinned dial (`probeHome`), which rejects with
 * `HomeKeyMismatchError` when another computer answers. `keep` is told the
 * grant's new addresses: the one that answered first, then every address it
 * kept before, as many as a grant keeps.
 */
export async function reachAnother(
  text: string,
  grant: Pick<DeviceGrant, "at" | "also" | "homeKey" | "via">,
  probe: (at: string, homeKey: string) => Promise<void>,
  keep: (routes: { at: string; also: string[] }) => void,
): Promise<ReachAtAnswer> {
  if (grant.via === "ssh") return { outcome: "no-route" };
  const at = typedDialAddress(text, CONNECTION_PORT);
  if (!at) return { outcome: "not-an-address" };
  try {
    await probe(at, grant.homeKey);
  } catch (error) {
    return { outcome: error instanceof HomeKeyMismatchError ? "other-key" : "no-answer", at };
  }
  keep(keptRoutes(grant, at));
  return { outcome: "reached", at };
}

/** The grant's addresses once `at` answered: it first, then every address kept before it. */
export function keptRoutes(
  grant: Pick<DeviceGrant, "at" | "also">,
  at: string,
): { at: string; also: string[] } {
  const also = linkAddresses({ at, also: [grant.at, ...(grant.also ?? [])] }).slice(
    1,
    1 + PAIRING_LINK_ALSO_MAX,
  );
  return { at, also };
}

/**
 * The work this computer runs for the same first mate keeps `at` too, in the
 * grant its folder holds, so its next try dials there (docs/helper.md,
 * "Finding the home again"). A folder joined to another first mate is left
 * as it was.
 */
export function keepInWorkFolder(dataDir: string, homeKey: string, at: string): void {
  const work = new JoinedHome(dataDir, () => {});
  const grant = work.read()?.grant;
  if (!grant || grant.homeKey !== homeKey || grant.via === "ssh") return;
  const kept = keptRoutes(grant, at);
  work.routes(kept.at, kept.also);
}
