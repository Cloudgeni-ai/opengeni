import type { FetchLike, FileUploadSource } from "@opengeni/sdk";

export type NativeLifecycleState = "active" | "background" | "inactive";

export interface NativeLifecycleAdapter {
  currentState(): NativeLifecycleState;
  subscribe(listener: (state: NativeLifecycleState) => void): () => void;
}

export interface NativePersistenceAdapter {
  hydrate(): Promise<void>;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  /** Verify this exact value in persistent storage, ordered after earlier writes. */
  confirmItem?(key: string, value: string): Promise<boolean>;
  removeItem(key: string): void;
  clear(): void;
  flush(): Promise<void>;
  invalidate(): Promise<void>;
  /**
   * Every key currently held, as `sessionStorage.key()` and `length` report
   * them. Optional: without it storage reads as empty to code that lists it,
   * such as unsent messages kept on the device.
   */
  keys?(): string[];
}

export interface AsyncKeyValueStorage {
  getAllKeys(): Promise<readonly string[]>;
  multiGet(keys: readonly string[]): Promise<readonly (readonly [string, string | null])[]>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface NativeCryptoAdapter {
  randomUUID(): string;
  sha256Hex(bytes: Uint8Array): Promise<string>;
}

export interface NativePickedFile {
  id: string;
  uri: string;
  name: string;
  contentType: string;
  sizeBytes: number | null;
  kind: "document" | "image" | "video";
  /** Local picture of an image; videos have none. */
  previewUri?: string;
  /** Length of a video, when the picker knows it. */
  durationSeconds?: number;
}

export interface NativeFileAdapter {
  pickDocuments(): Promise<NativePickedFile[]>;
  /** Photos and videos from the photo library. */
  pickImages(): Promise<NativePickedFile[]>;
  /** Take a photo or record a video with the camera (asks for camera access first). Optional. */
  takePhoto?(): Promise<NativePickedFile[]>;
  readBytes(file: NativePickedFile): Promise<Uint8Array>;
  /**
   * The file as an upload the device streams from disk to the signed URL,
   * reporting the fraction sent. Optional: without it the file is read into
   * memory, which suits photos and documents but not long videos.
   */
  uploadSource?(file: NativePickedFile, onProgress: (fraction: number) => void): FileUploadSource;
}

/**
 * Where links a person taps go. A host app can open its own deployment's
 * conversations in place and hand everything else to the system browser.
 */
export interface NativeLinkAdapter {
  openUrl(url: string): void;
}

/** The device's connection, as the system reports it. */
export interface NativeNetworkAdapter {
  /**
   * Called with true when the device has a connection and false when it has
   * none, on each change. Returns the unsubscribe.
   */
  subscribe(listener: (online: boolean) => void): () => void;
}

export interface OpenGeniReactNativeAdapters {
  lifecycle: NativeLifecycleAdapter;
  persistence: NativePersistenceAdapter;
  crypto: NativeCryptoAdapter;
  files: NativeFileAdapter;
  fetch: FetchLike;
  /** Optional; without it tapped links open in the system browser. */
  links?: NativeLinkAdapter;
  /**
   * Optional; with it the environment's `window` gets `online` and `offline`
   * events, so messages waiting for a connection go the moment it is back
   * instead of at their next retry.
   */
  network?: NativeNetworkAdapter;
}

/**
 * Build the synchronous storage facade required by the official composer from
 * an asynchronous native key/value store. Rendering waits for `hydrate`, so
 * reads never race the initial native load.
 */
export function createHydratedPersistenceAdapter(
  storage: AsyncKeyValueStorage,
  namespace: string,
): NativePersistenceAdapter {
  const prefix = `${namespace.replace(/:+$/, "")}:`;
  const memory = new Map<string, string>();
  let hydrated = false;
  let hydration: Promise<void> | null = null;
  let active = true;
  let mutations = Promise.resolve();
  let invalidation: Promise<void> | null = null;
  // Listed once per change: callers read it index by index.
  let keyList: string[] | null = null;

  const enqueueMutation = (operation: () => Promise<void>) => {
    mutations = mutations.then(operation, operation).catch(() => undefined);
  };

  const removePersistedNamespace = async () => {
    const keys = (await storage.getAllKeys()).filter((key) => key.startsWith(prefix));
    await Promise.all(keys.map((key) => storage.removeItem(key)));
  };

  return {
    hydrate: async () => {
      if (!active) return;
      hydration ??= (async () => {
        const keys = (await storage.getAllKeys()).filter((key) => key.startsWith(prefix));
        const entries = keys.length > 0 ? await storage.multiGet(keys) : [];
        if (!active) return;
        memory.clear();
        keyList = null;
        for (const [key, value] of entries) {
          if (value !== null) memory.set(key.slice(prefix.length), value);
        }
        hydrated = true;
      })();
      const loading = hydration;
      try {
        await loading;
      } catch (error) {
        // The next call reads the storage again.
        if (hydration === loading) hydration = null;
        throw error;
      }
    },
    getItem: (key) => {
      if (!active || !hydrated) return null;
      return memory.get(key) ?? null;
    },
    setItem: (key, value) => {
      if (!active) return;
      if (!memory.has(key)) keyList = null;
      memory.set(key, value);
      enqueueMutation(async () => {
        if (!active) return;
        await storage.setItem(`${prefix}${key}`, value);
      });
    },
    confirmItem: (key, value) => {
      // flush() drains best-effort writes, including failed ones. Read the
      // exact record back before a later draft edit can replace its shadow.
      const confirmed = mutations.then(async () => {
        if (!active || !hydrated) return false;
        const persistedKey = `${prefix}${key}`;
        const [entry] = await storage.multiGet([persistedKey]);
        return active && entry?.[0] === persistedKey && entry[1] === value;
      });
      mutations = confirmed.then(
        () => undefined,
        () => undefined,
      );
      return confirmed;
    },
    removeItem: (key) => {
      if (!active) return;
      if (memory.delete(key)) keyList = null;
      enqueueMutation(async () => {
        if (!active) return;
        await storage.removeItem(`${prefix}${key}`);
      });
    },
    keys: () => {
      if (!active || !hydrated) return [];
      keyList ??= [...memory.keys()];
      return keyList;
    },
    clear: () => {
      if (!active) return;
      memory.clear();
      keyList = null;
      enqueueMutation(async () => {
        if (!active) return;
        await removePersistedNamespace();
      });
    },
    flush: async () => await mutations,
    invalidate: () => {
      if (invalidation) return invalidation;
      active = false;
      hydrated = false;
      memory.clear();
      keyList = null;
      invalidation = (async () => {
        await hydration?.catch(() => undefined);
        await mutations;
        await removePersistedNamespace();
      })();
      return invalidation;
    },
  };
}

export function sha256HexToArrayBuffer(hex: string): ArrayBuffer {
  if (!/^[a-f\d]{64}$/i.test(hex)) {
    throw new TypeError("SHA-256 adapter returned an invalid digest");
  }
  const bytes = new Uint8Array(32);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes.buffer;
}
