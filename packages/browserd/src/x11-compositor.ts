import { connect, type Socket } from "node:net";

/**
 * The core X11 requests a seat needs to learn whether a compositing manager
 * runs on its display, spoken over the display's local socket: the managed
 * image ships no X client tools, and this is three fixed-size requests.
 */
export class X11Display {
  private buffered = Buffer.alloc(0);
  private wake: (() => void) | null = null;
  private failure: Error | null = null;

  private constructor(private readonly socket: Socket) {
    socket.on("data", (chunk: Buffer) => {
      this.buffered = Buffer.concat([this.buffered, chunk]);
      this.wake?.();
    });
    const fail = (error: Error) => {
      this.failure ??= error;
      this.wake?.();
    };
    socket.on("error", fail);
    socket.on("close", () => fail(new Error("X11 display connection closed")));
  }

  /** Opens display `:n` without credentials, as the seat's own Xvfb (`-ac`) allows. */
  static async open(displayNumber: string, timeoutMs = 2_000): Promise<X11Display> {
    if (!/^(0|[1-9][0-9]{0,4})$/u.test(displayNumber)) {
      throw new Error("invalid X11 display number");
    }
    const path = `/tmp/.X11-unix/X${displayNumber}`;
    let lastError: unknown;
    // Linux X servers listen on an abstract socket as well as the file one;
    // either may be absent (a private /tmp, -nolisten), so try both.
    for (const candidate of [`\0${path}`, path]) {
      try {
        const socket = await connectWithin(candidate, timeoutMs);
        const display = new X11Display(socket);
        try {
          await display.handshake(timeoutMs);
          return display;
        } catch (error) {
          display.close();
          throw error;
        }
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("could not open the X11 display");
  }

  /** The window owning `selection`, or 0 when no client owns it. */
  async selectionOwner(selection: number, timeoutMs = 2_000): Promise<number> {
    const request = Buffer.alloc(8);
    request.writeUInt8(23, 0); // GetSelectionOwner
    request.writeUInt16LE(2, 2);
    request.writeUInt32LE(selection, 4);
    return (await this.request(request, timeoutMs)).readUInt32LE(8);
  }

  /** The atom named `name`, interned if the server does not know it yet. */
  async atom(name: string, timeoutMs = 2_000): Promise<number> {
    const bytes = Buffer.from(name, "latin1");
    const padded = (bytes.length + 3) & ~3;
    const request = Buffer.alloc(8 + padded);
    request.writeUInt8(16, 0); // InternAtom, only-if-exists false
    request.writeUInt16LE(request.length / 4, 2);
    request.writeUInt16LE(bytes.length, 4);
    bytes.copy(request, 8);
    return (await this.request(request, timeoutMs)).readUInt32LE(8);
  }

  /** Whether the server implements the named extension. */
  async hasExtension(name: string, timeoutMs = 2_000): Promise<boolean> {
    const bytes = Buffer.from(name, "latin1");
    const padded = (bytes.length + 3) & ~3;
    const request = Buffer.alloc(8 + padded);
    request.writeUInt8(98, 0); // QueryExtension
    request.writeUInt16LE(request.length / 4, 2);
    request.writeUInt16LE(bytes.length, 4);
    bytes.copy(request, 8);
    return (await this.request(request, timeoutMs)).readUInt8(8) === 1;
  }

  close(): void {
    this.socket.destroy();
  }

  private async handshake(timeoutMs: number): Promise<void> {
    const setup = Buffer.alloc(12);
    setup.write("l", 0, "latin1"); // little-endian
    setup.writeUInt16LE(11, 2);
    setup.writeUInt16LE(0, 4);
    this.socket.write(setup);
    const deadline = Date.now() + timeoutMs;
    const header = await this.read(8, deadline);
    const body = await this.read(header.readUInt16LE(6) * 4, deadline);
    if (header.readUInt8(0) !== 1) {
      const reason = body.subarray(0, header.readUInt8(1)).toString("latin1");
      throw new Error(`X11 display refused the connection${reason ? `: ${reason}` : ""}`);
    }
  }

  /** Sends one request and returns its 32-byte reply (these requests have no extra data). */
  private async request(request: Buffer, timeoutMs: number): Promise<Buffer> {
    this.socket.write(request);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const packet = await this.read(32, deadline);
      const kind = packet.readUInt8(0);
      if (kind === 0)
        throw new Error(
          `X11 request ${request.readUInt8(0)} failed (error ${packet.readUInt8(1)})`,
        );
      if (kind === 1) {
        await this.read(packet.readUInt32LE(4) * 4, deadline);
        return packet;
      }
      // An event: nothing here selects any, but skip one rather than misread it.
    }
  }

  private async read(length: number, deadline: number): Promise<Buffer> {
    while (this.buffered.length < length) {
      if (this.failure) throw this.failure;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("X11 display did not answer in time");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = null;
    }
    const out = this.buffered.subarray(0, length);
    this.buffered = this.buffered.subarray(length);
    return out;
  }
}

async function connectWithin(path: string, timeoutMs: number): Promise<Socket> {
  return await new Promise<Socket>((resolve, reject) => {
    const socket = connect({ path });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("X11 display did not accept a connection in time"));
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.removeAllListeners("error");
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** Extensions a compositing manager needs from the X server. */
const COMPOSITOR_EXTENSIONS = ["Composite", "DAMAGE", "XFIXES", "RENDER"];

export type X11CompositorWait = "composited" | "unsupported" | "timed_out";

/**
 * Waits until a compositing manager owns `_NET_WM_CM_S0` on display `:n`.
 * Returns "unsupported" without waiting when the server lacks what
 * compositing needs, and "timed_out" at the deadline; throws only when
 * `check` does (a manager that exited) or the display cannot be read.
 */
export async function waitForX11Compositor(
  displayNumber: string,
  timeoutMs: number,
  check: () => void,
): Promise<X11CompositorWait> {
  const display = await X11Display.open(displayNumber);
  try {
    for (const extension of COMPOSITOR_EXTENSIONS) {
      if (!(await display.hasExtension(extension))) return "unsupported";
    }
    const selection = await display.atom("_NET_WM_CM_S0");
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if ((await display.selectionOwner(selection)) !== 0) return "composited";
      check();
      if (Date.now() >= deadline) return "timed_out";
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally {
    display.close();
  }
}
