import { connect } from "node:net";

/**
 * Whether the machine this worker runs on can reach the internet at all.
 *
 * A model endpoint that cannot be reached says nothing by itself about why:
 * the machine may have lost its connection (then the turn should wait for
 * it), or the endpoint may be misconfigured or down while everything else
 * works (then waiting hours helps nobody). This signal tells the two apart
 * from the worker's side, never from the failed request's text.
 *
 * The probe opens a TCP connection to well-known anycast addresses by IP, so
 * it needs no name lookup and sends no data, and counts the machine online
 * as soon as one connects. A network that blocks all of them reads as
 * offline, which keeps the longer wait.
 */
export type WorkerConnectivity = "online" | "offline";

export type ConnectivityProbeTarget = { host: string; port: number };

export const WORKER_CONNECTIVITY_PROBE_TARGETS: readonly ConnectivityProbeTarget[] = [
  { host: "1.1.1.1", port: 443 },
  { host: "8.8.8.8", port: 443 },
  { host: "2606:4700:4700::1111", port: 443 },
  { host: "2001:4860:4860::8888", port: 443 },
];
export const WORKER_CONNECTIVITY_PROBE_TIMEOUT_MS = 3_000;
/** One probe answers every failure that settles within this window. */
export const WORKER_CONNECTIVITY_CACHE_MS = 15_000;

export type ConnectTarget = (target: ConnectivityProbeTarget, timeoutMs: number) => Promise<void>;

const connectTarget: ConnectTarget = (target, timeoutMs) =>
  new Promise<void>((resolve, reject) => {
    const socket = connect({ host: target.host, port: target.port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("connectivity probe timed out"));
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve();
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    });
  });

export async function probeWorkerConnectivity(
  options: {
    targets?: readonly ConnectivityProbeTarget[];
    timeoutMs?: number;
    connect?: ConnectTarget;
  } = {},
): Promise<WorkerConnectivity> {
  const targets = options.targets ?? WORKER_CONNECTIVITY_PROBE_TARGETS;
  const attempt = options.connect ?? connectTarget;
  const timeoutMs = options.timeoutMs ?? WORKER_CONNECTIVITY_PROBE_TIMEOUT_MS;
  try {
    await Promise.any(targets.map((target) => attempt(target, timeoutMs)));
    return "online";
  } catch {
    return "offline";
  }
}

let cached: { at: number; result: Promise<WorkerConnectivity> } | null = null;
let probe: () => Promise<WorkerConnectivity> = () => probeWorkerConnectivity();

/** The worker's current connectivity, probing at most once per cache window. */
export function workerConnectivity(now = Date.now()): Promise<WorkerConnectivity> {
  if (cached && now >= cached.at && now - cached.at < WORKER_CONNECTIVITY_CACHE_MS) {
    return cached.result;
  }
  const result = probe();
  cached = { at: now, result };
  return result;
}

/** Replace the probe (tests and embedders); `null` restores the network probe. */
export function configureWorkerConnectivityProbe(
  next: (() => Promise<WorkerConnectivity>) | null,
): void {
  probe = next ?? (() => probeWorkerConnectivity());
  cached = null;
}
