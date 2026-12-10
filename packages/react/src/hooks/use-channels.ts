import type { ChatClient } from "@opengeni/sdk";
import type {
  Channel,
  CreateChannelRequest,
  ChatSession as Session,
  Session as FullSession,
  OpenGeniClient,
  UpdateChannelRequest,
} from "@opengeni/sdk";
import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import { useOpenGeni, type ClientOverride } from "../provider";
import { channelCacheFor } from "./channel-cache";
import { useMutationRunner, usePolledValue } from "./internal";
import { MOUNT_READ_REUSE_MS } from "../lib/mount-read-reuse";

export type UseChannelsOptions<Client extends ChatClient = OpenGeniClient> =
  ClientOverride<Client> & {
    pollIntervalMs?: number | undefined;
    enabled?: boolean | undefined;
    /**
     * Read the list anew when mounting, joining only a read still in flight,
     * instead of reusing one that finished moments ago.
     */
    freshRead?: boolean | undefined;
  };

export type UseChannelsResult<S extends Session = FullSession> = {
  channels: Channel[];
  loading: boolean;
  /**
   * Whether this hook's own read of the list has succeeded (with
   * `freshRead`, one that started no earlier than a read in flight at
   * mount). `channels` can show a list cached from earlier before that.
   */
  listed: boolean;
  error: Error | null;
  refresh: () => Promise<void>;
  create: (request: CreateChannelRequest) => Promise<Channel | null>;
  update: (channelId: string, request: UpdateChannelRequest) => Promise<Channel | null>;
  reorder: (channelIds: string[]) => Promise<Channel[] | null>;
  remove: (channelId: string) => Promise<boolean>;
  /** Re-file a session into a channel; null moves it back to the inbox. */
  moveSession: (sessionId: string, channelId: string | null) => Promise<S | null>;
  mutating: boolean;
  mutationError: Error | null;
  clearMutationError: () => void;
};

/**
 * Workspace-shared channels: rail organization for root sessions
 * ("workstreams") by work type. Pure metadata — filing a session into a
 * channel never affects execution.
 */
export function useChannels(options?: UseChannelsOptions): UseChannelsResult;
export function useChannels(options: UseChannelsOptions<ChatClient>): UseChannelsResult<Session>;
export function useChannels(
  options: UseChannelsOptions<ChatClient> = {},
): UseChannelsResult<Session> {
  const { client, workspaceId } = useOpenGeni(options);
  const cache = useMemo(() => channelCacheFor(client, workspaceId), [client, workspaceId]);
  const snapshot = useSyncExternalStore(cache.subscribe, cache.getSnapshot, cache.getSnapshot);
  // The cache this hook has read once; until then a read may join another's.
  const readOnce = useRef<object | null>(null);
  const freshRead = options.freshRead === true;
  const load = useCallback(async () => {
    const first = readOnce.current !== cache;
    readOnce.current = cache;
    const shared = first ? cache.recentLoad(freshRead ? 0 : MOUNT_READ_REUSE_MS) : null;
    if (shared) return (await shared) as Channel[];
    const read = (async () => {
      const ticket = cache.beginLoad();
      const channels = await client.listChannels(workspaceId);
      cache.acceptLoad(ticket, channels);
      return channels;
    })();
    cache.trackLoad(read);
    return await read;
  }, [cache, client, freshRead, workspaceId]);
  const { data, loading, error, refresh } = usePolledValue(load, {
    pollIntervalMs: options.pollIntervalMs,
    enabled: options.enabled,
  });
  const { run, mutating, mutationError, clearMutationError } = useMutationRunner(cache);

  const create = useCallback(
    async (request: CreateChannelRequest): Promise<Channel | null> => {
      const result = await run(() => client.createChannel(workspaceId, request));
      if (result) {
        // Publish the canonical write response before this promise can resolve.
        // The composer may create a session with this id immediately, while a
        // sibling rail hook could still have an older list request in flight.
        cache.publishCreated(result);
        await refresh();
      }
      return result;
    },
    [cache, client, workspaceId, run, refresh],
  );

  const update = useCallback(
    async (channelId: string, request: UpdateChannelRequest): Promise<Channel | null> => {
      const result = await run(() => client.updateChannel(workspaceId, channelId, request));
      if (result) {
        await refresh();
      }
      return result;
    },
    [client, workspaceId, run, refresh],
  );

  const remove = useCallback(
    async (channelId: string): Promise<boolean> => {
      const result = await run(async () => {
        await client.deleteChannel(workspaceId, channelId);
        return true;
      });
      if (result) {
        await refresh();
      }
      return result === true;
    },
    [client, workspaceId, run, refresh],
  );

  const reorder = useCallback(
    async (channelIds: string[]): Promise<Channel[] | null> => {
      const result = await run(() => client.reorderChannels(workspaceId, { channelIds }));
      if (result) await refresh();
      return result;
    },
    [client, workspaceId, run, refresh],
  );

  const moveSession = useCallback(
    async (sessionId: string, channelId: string | null): Promise<Session | null> => {
      return await run(() => client.updateSessionChannel(workspaceId, sessionId, { channelId }));
    },
    [client, workspaceId, run],
  );

  return {
    // Cache snapshots replace arrays instead of mutating them, so preserve the
    // stable reference expected from the previous polled-value implementation.
    channels: snapshot.channels as Channel[],
    loading: loading && !snapshot.ready,
    listed: data !== null,
    error,
    refresh,
    create,
    update,
    reorder,
    remove,
    moveSession,
    mutating,
    mutationError,
    clearMutationError,
  };
}
