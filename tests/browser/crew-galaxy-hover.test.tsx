import type { DeviceView } from "@shared/devices";
import { expect, test } from "vitest";
import { userEvent } from "vitest/browser";
import { fakeBridge } from "./bridge";
import { crewPlaneCounts, nearCrew } from "./crew";
import { seededHome, subscribed } from "./freshHome";
import { openSize, openWindow } from "./window";

/**
 * The approved large-fleet plan (INF-10492): "Hover targets follow the drawn
 * size." With another computer paired, each crewmate past a cluster's named
 * limit carries a keyboard glyph target of at least 24 px, and the galaxy
 * seats 96 crew closer than that, so a neighbour's target can cover a
 * crewmate's painted centre. Pointing or pressing there reads the crewmate
 * drawn there.
 *
 * Data: 96 idle crew seeded on this computer through the core's own task
 * store, beside one paired work computer in reach.
 * Completion signal: the formation's `data-crew-inspecting`.
 * Platform prerequisites: none.
 * Shared resources: none beyond the page this file draws its one window in.
 */

const CREW = 96;
const PEER: DeviceView = {
  id: "mini",
  kind: "mac",
  name: "Mac mini",
  pairedAt: 1_700_000_000_000,
  onThisMac: false,
  inReach: true,
  seenAt: 1_700_000_100_000,
  tasks: 0,
  runs: [],
};

const nextFrame = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
const inspecting = () =>
  document.querySelector("[data-crew-formation]")?.getAttribute("data-crew-inspecting") ?? null;

/** Each glyph target's task and centre, where its crewmate is painted. */
function glyphTargets() {
  return [...document.querySelectorAll<HTMLElement>(".fm-computer-crew-target")]
    .filter((target) => !target.hidden)
    .map((target) => {
      const { left, top, width, height } = target.getBoundingClientRect();
      return {
        id: target.getAttribute("data-crew-model-name") ?? "",
        x: left + width / 2,
        y: top + height / 2,
      };
    });
}

/** Opens the galaxy at 96 crew and finds a crewmate under a neighbour's glyph target. */
async function coveredCrewmate() {
  const bridge = fakeBridge(subscribed(await seededHome({ crew: CREW })));
  bridge.answer("inf:devices:list", () => [PEER]);
  await openSize();
  await openWindow(bridge);
  await expect
    .poll(async () => (await crewPlaneCounts()).reduce((sum, n) => sum + n, 0), {
      timeout: 30_000,
    })
    .toBe(CREW);
  await expect
    .poll(() => nearCrew().getAttribute("data-large-fleet"), {
      message: "The home stage never came all the way into the galaxy",
      timeout: 30_000,
    })
    .toBe("home");
  await expect.poll(() => glyphTargets().length, { timeout: 30_000 }).toBe(CREW);

  const covered = glyphTargets().find((crewmate) => {
    const top = document.elementFromPoint(crewmate.x, crewmate.y);
    const owner = top?.closest(".fm-computer-crew-target")?.getAttribute("data-crew-model-name");
    return owner && owner !== crewmate.id;
  });
  expect(covered, "no crewmate's centre is under a neighbour's target").toBeDefined();
  if (!covered) throw new Error("no crewmate's centre is under a neighbour's target");
  return covered;
}

test("pointing at or pressing a galaxy crewmate whose centre a neighbour's glyph target covers reads that crewmate", async () => {
  const covered = await coveredCrewmate();
  await userEvent.hover(document.documentElement, {
    position: { x: covered.x, y: covered.y },
    force: true,
  });
  await nextFrame();
  expect(inspecting()).toBe(covered.id);

  // A pressed button takes focus, and the stage shows the focused crewmate
  // before the hovered one, so the press must focus no neighbour's button.
  const pressFocused: string[] = [];
  const onFocus = (event: FocusEvent) => {
    const id = (event.target as Element).getAttribute?.("data-crew-model-name");
    if (id) pressFocused.push(id);
  };
  document.addEventListener("focusin", onFocus);
  await userEvent.click(document.documentElement, {
    position: { x: covered.x, y: covered.y },
    force: true,
  });
  document.removeEventListener("focusin", onFocus);
  await expect
    .poll(() => document.querySelector("[data-task-record]")?.getAttribute("data-task-record"))
    .toBe(covered.id);
  expect(pressFocused).toEqual([covered.id]);
});
