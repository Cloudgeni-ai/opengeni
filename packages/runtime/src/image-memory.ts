/**
 * Gives the memory of finished image work back to the operating system.
 *
 * The image library allocates its pixels through the C library, on its own
 * threads. glibc keeps what those threads free for the next allocation, and
 * with a pool of threads each keeps its own: a process that has handled a few
 * screenshots at once holds hundreds of megabytes it no longer uses, for as
 * long as it lives. A garbage collection does not reach that memory, since no
 * JavaScript object owns it.
 *
 * So image work runs through `withImageMemory`, which asks glibc to return
 * its free memory at most once a second while images are handled, and once
 * after the last one. Results do not depend on it, and where glibc or Bun's
 * FFI is missing (macOS, musl, Node.js) nothing happens.
 */

/** Image work arrives in bursts; one release covers all of a burst. */
export const IMAGE_MEMORY_RELEASE_DELAY_MS = 1_000;

/** `mallopt` parameter number of glibc's `M_MMAP_THRESHOLD`. */
const M_MMAP_THRESHOLD = -3;
/**
 * Blocks from this size on are mapped on their own and returned when freed.
 * It is glibc's initial value; setting it keeps glibc from raising it to the
 * size of a whole decoded image, which would keep those in its free lists.
 */
const MMAP_THRESHOLD_BYTES = 128 * 1024;

export type ImageMemoryReleaser = {
  run<T>(work: () => Promise<T>): Promise<T>;
};

export function createImageMemoryReleaser(dependencies: {
  /** Loaded with the first image; null where memory cannot be released. */
  loadRelease: () => Promise<(() => void) | null>;
  delayMs?: number;
}): ImageMemoryReleaser {
  const delayMs = dependencies.delayMs ?? IMAGE_MEMORY_RELEASE_DELAY_MS;
  let loading: Promise<(() => void) | null> | undefined;
  let scheduled = false;
  const schedule = (release: () => void) => {
    if (scheduled) return;
    scheduled = true;
    const timer = setTimeout(() => {
      scheduled = false;
      release();
    }, delayMs);
    timer.unref?.();
  };
  return {
    async run(work) {
      loading ??= dependencies.loadRelease().catch(() => null);
      const release = await loading;
      try {
        return await work();
      } finally {
        if (release) schedule(release);
      }
    },
  };
}

async function loadGlibcRelease(): Promise<(() => void) | null> {
  if (process.platform !== "linux" || !process.versions.bun) return null;
  const { dlopen } = await import("bun:ffi");
  const { symbols } = dlopen("libc.so.6", {
    mallopt: { args: ["i32", "i32"], returns: "i32" },
    malloc_trim: { args: ["usize"], returns: "i32" },
  });
  symbols.mallopt(M_MMAP_THRESHOLD, MMAP_THRESHOLD_BYTES);
  return () => {
    symbols.malloc_trim(0);
  };
}

const processImageMemory = createImageMemoryReleaser({ loadRelease: loadGlibcRelease });

/** Run image library work; its memory goes back to the system afterwards. */
export function withImageMemory<T>(work: () => Promise<T>): Promise<T> {
  return processImageMemory.run(work);
}
