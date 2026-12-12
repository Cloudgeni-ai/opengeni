import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  LinuxVirtualComputerEnvironmentAllocator,
  type ComputerEnvironmentLease,
} from "../src/computer-environment";
import { X11Display } from "../src/x11-compositor";

async function compositorOwner(lease: ComputerEnvironmentLease): Promise<number> {
  const display = await X11Display.open(lease.displayId.slice(1));
  try {
    return await display.selectionOwner(await display.atom("_NET_WM_CM_S0"));
  } finally {
    display.close();
  }
}

async function allocate(
  allocator: LinuxVirtualComputerEnvironmentAllocator,
  root: string,
): Promise<ComputerEnvironmentLease> {
  const computerSessionId = randomUUID();
  return await allocator.allocate({
    computerSessionId,
    controllerGeneration: randomUUID(),
    sessionDirectory: join(root, computerSessionId),
    baseEnvironment: process.env,
  });
}

test.skipIf(process.platform !== "linux" || process.env.OPENGENI_CUA_E2E !== "1")(
  "a composited seat is handed out only once its compositor owns the display",
  async () => {
    const root = await mkdtemp("/tmp/opengeni-cua-compositor-");
    const leases: ComputerEnvironmentLease[] = [];
    try {
      // Two at once, as the CUA test starts them: each is ready on return.
      const composited = new LinuxVirtualComputerEnvironmentAllocator({ compositing: true });
      leases.push(...(await Promise.all([allocate(composited, root), allocate(composited, root)])));
      for (const lease of leases) expect(await compositorOwner(lease)).not.toBe(0);
      // The same read on a seat without compositing finds no owner.
      const plain = await allocate(new LinuxVirtualComputerEnvironmentAllocator(), root);
      leases.push(plain);
      expect(await compositorOwner(plain)).toBe(0);
    } finally {
      await Promise.allSettled(leases.map((lease) => lease.close()));
      await rm(root, { recursive: true, force: true });
    }
  },
);
