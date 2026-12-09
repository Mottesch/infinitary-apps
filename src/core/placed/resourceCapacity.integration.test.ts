import { freemem, totalmem } from "node:os";
import { expect, it } from "vitest";
import { ComputerResources } from "./computerResources";
import { readProcessPass } from "./processResources";
import { ResourceSampler } from "./resourceSampler";

it("keeps home capacity fresh while process attribution is held (stale home regression)", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let passes = 0;
  const sampler = new ResourceSampler({
    memory: () => ({ totalBytes: totalmem(), freeBytes: freemem() }),
    processes: async () => {
      const pass = await readProcessPass();
      if (++passes === 2) await held;
      return pass;
    },
  });
  const resources = new ComputerResources({
    local: sampler,
    work: {
      ask: async () => undefined,
      inReach: () => false,
      version: () => undefined,
      onWorkDevice: () => () => {},
    },
  });
  try {
    const first = await resources.refresh(null);
    expect(first.status).toBe("fresh");
    const second = await resources.refresh(null);
    expect(second.status).toBe("fresh");
    if (first.status === "fresh" && second.status === "fresh") {
      expect(second.observation.sequence).toBeGreaterThan(first.observation.sequence);
    }
  } finally {
    release();
    resources.dispose();
    sampler.dispose();
  }
}, 15_000);
