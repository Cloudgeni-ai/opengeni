import type { ChatClient, ComposerDraft, SaveComposerDraftRequest } from "@opengeni/sdk";
import { useCallback, useEffect } from "react";
import type { EmbeddedSessionClientLike } from "../../client";
import { isTransientServiceFailure } from "../../lib/transient-retry";
import type { DraftLoading } from "./draft-loading";
import {
  composerDraftHasContent,
  composerDraftPayload,
  draftContentKey,
  draftPayload,
  draftSignature,
  isDraftConflictError,
  pickNotSaved,
  pickedPolicy,
  policyFromDraft,
  samePolicy,
} from "./draft-payload";
import type { ComposerFields } from "./fields";
import {
  DRAFT_CONFLICT_REREADS,
  isPageDraftWrite,
  rememberPageDraftWrite,
  sendDraftBasis,
} from "./left-drafts";
import { resolveSendExtras } from "./send-input";
import type { ComposerSettings } from "./settings";
import { normalizeError } from "../../lib/error-message";
import { isOutcomeUnknownError } from "@opengeni/contracts/values";

/** Writing the draft, and settling it with the sends that consume it. */
export function useDraftSaving({
  fields,
  settings,
  loading,
  sessionId,
  client,
  workspaceId,
  durableDrafts,
  targetKey,
}: {
  fields: ComposerFields;
  settings: ComposerSettings;
  loading: DraftLoading;
  sessionId: string | null | undefined;
  client: EmbeddedSessionClientLike<ChatClient>;
  workspaceId: string;
  durableDrafts: boolean;
  targetKey: string;
}) {
  const {
    sending,
    setError,
    setDraft,
    draftLoading,
    setDraftSaving,
    draftConflict,
    setDraftConflict,
    setPolicy,
    valueRef,
    annotationsRef,
    policyRef,
    policyPickedRef,
    setPolicyPicked,
    draftRef,
    restoredResourcesRef,
    targetGeneration,
    lastSavedSignature,
    sendBasisRef,
    saveChain,
    unsavedDraftRef,
    settledWritesRef,
    draftFencedSendRef,
    draftWriteUnconfirmedRef,
    unkeptSendRef,
  } = fields;
  const { sendExtrasRef } = settings;
  const { targetKeyRef, applyDraft, keepNewerDraftAfterSend, currentDraftPayload } = loading;

  const adoptDraftBase = useCallback(
    // `written` is false for a draft this page neither saved nor shows.
    (next: ComposerDraft, written = true): void => {
      if (targetKeyRef.current !== targetKey) return;
      draftRef.current = next;
      if (written) sendBasisRef.current = next.revision;
      setDraft(next);
      const nextPolicy = policyFromDraft(next);
      if (next.policyFollowsSession) {
        // A sent pick becomes the chat's setting and the server's next draft
        // follows the chat again; so does this composer unless the person
        // picked something else meanwhile. A following one shows the
        // server's current settings.
        if (samePolicy(policyRef.current, nextPolicy)) {
          policyPickedRef.current = false;
          setPolicyPicked(false);
        }
        if (!policyPickedRef.current && !samePolicy(policyRef.current, nextPolicy)) {
          policyRef.current = nextPolicy;
          setPolicy(nextPolicy);
        }
      }
      lastSavedSignature.current = draftSignature(draftPayload(next));
      setDraftConflict(null);
      setError(null);
    },
    [
      targetKey,
      targetKeyRef,
      draftRef,
      sendBasisRef,
      setDraft,
      policyRef,
      policyPickedRef,
      setPolicyPicked,
      setPolicy,
      lastSavedSignature,
      setDraftConflict,
      setError,
    ],
  );

  /**
   * Take the draft an accepted Send left. The server clears the draft only
   * while it still holds what was sent; a newer draft saved on another device
   * stays, and this composer shows it once the sent message has left the box,
   * unless something new is being typed here.
   */
  const followAcceptedDraft = useCallback(
    (next: ComposerDraft): void => {
      // A kept newer draft becomes a send basis only once it is shown.
      adoptDraftBase(next, !composerDraftHasContent(next));
      if (!composerDraftHasContent(next)) return;
      setTimeout(() => {
        if (
          targetKeyRef.current !== targetKey ||
          draftRef.current?.revision !== next.revision ||
          valueRef.current !== "" ||
          restoredResourcesRef.current.length > 0 ||
          annotationsRef.current.length > 0
        ) {
          return;
        }
        applyDraft(next);
      }, 0);
    },
    [
      adoptDraftBase,
      applyDraft,
      targetKey,
      targetKeyRef,
      draftRef,
      valueRef,
      restoredResourcesRef,
      annotationsRef,
    ],
  );

  /**
   * Take the session's one draft slot. Everything that writes the draft
   * waits its turn here, in order. A durable send holds it through its
   * submit: a save of this page's already under way lands first, so the
   * send names the revision that save made, and no autosave or other send
   * writes the draft before the server has cleared it. Call the returned
   * function to let the next one in; it is safe to call more than once.
   */
  const acquireDraftSlot = useCallback(async (): Promise<() => void> => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = saveChain.current;
    saveChain.current = previous.then(
      () => released,
      () => released,
    );
    await previous.catch(() => undefined);
    return release;
  }, [saveChain]);

  /**
   * Save the draft now. The caller holds the draft slot.
   *
   * A save refused as made against an old revision re-reads the draft and
   * saves again on top of it. A composer saves only what is being typed in
   * it, so the latest typing wins, wherever it happened; a composer that is
   * not being typed in follows the latest draft instead (see `loadDraft`).
   * Only a draft that keeps changing through every re-read is reported.
   *
   * Send's own save (`overNewer: false`) never lands on top of another
   * device's newer draft: it takes that draft as the save base without
   * making it a send basis, so Send goes ahead from the revision it last saw
   * and the server keeps the newer draft. A newer draft holding this page's
   * own earlier write (a lost reply, a save that landed after a remount) is
   * still saved over. Own writes are recognised by content alone, so another
   * device's draft that repeats one of this page's last few saves counts as
   * this page's; that is rare, and the cost is the plain last-writer-wins
   * result.
   */
  const saveDraftInSlot = useCallback(
    async (
      payload: SaveComposerDraftRequest,
      owner: { targetKey: string; generation: number },
      // Receives this call's own failure (never a later autosave's), so a send
      // blocked by it keeps its real cause.
      onFailure?: (problem: Error) => void,
      overNewer = true,
    ): Promise<boolean> => {
      const owned = () =>
        targetKeyRef.current === owner.targetKey && targetGeneration.current === owner.generation;
      if (!sessionId || !durableDrafts || !owned()) return false;
      const current = draftRef.current;
      if (!current) return false;
      // This content is being saved now, so leaving the chat has nothing
      // left to save for it. Until here (for example while it waits for the
      // slot) leaving still saves it.
      const unsaved = unsavedDraftRef.current;
      if (unsaved && draftContentKey(unsaved.payload) === draftContentKey(payload)) {
        unsavedDraftRef.current = null;
      }
      let request = { ...payload, expectedRevision: current.revision };
      if (draftSignature(request) === lastSavedSignature.current) return true;
      const writesKey = `${workspaceId}\u0000${sessionId}`;
      const fail = (problem: Error): false => {
        if (owned()) {
          // The conflict choice says what happened; a generic "conflicts with
          // the current state" line under it would only repeat it vaguely.
          if (isDraftConflictError(problem)) setDraftConflict(problem);
          else setError(problem);
          onFailure?.(problem);
        }
        return false;
      };
      setDraftSaving(true);
      try {
        for (let reread = 0; ; reread += 1) {
          let problem: Error;
          try {
            rememberPageDraftWrite(writesKey, draftContentKey(request));
            // Under way as the page closes, it still arrives.
            const saved = await client.saveComposerDraft(workspaceId, sessionId, request, {
              keepalive: true,
            });
            draftWriteUnconfirmedRef.current = false;
            settledWritesRef.current.set(writesKey, {
              revision: saved.revision,
              content: draftContentKey(request),
            });
            if (!owned()) return false;
            adoptDraftBase(saved);
            return true;
          } catch (cause) {
            problem = normalizeError(cause);
            // No answer: the server may hold this write all the same.
            if (isOutcomeUnknownError(cause) || isTransientServiceFailure(cause)) {
              draftWriteUnconfirmedRef.current = true;
            }
          }
          if (!owned()) return false;
          if (!isDraftConflictError(problem) || reread >= DRAFT_CONFLICT_REREADS) {
            return fail(problem);
          }
          let remote: ComposerDraft;
          try {
            remote = await client.getComposerDraft(workspaceId, sessionId);
          } catch (cause) {
            return fail(normalizeError(cause));
          }
          if (!owned()) return false;
          const remoteContent = draftContentKey(draftPayload(remote));
          if (remoteContent === draftContentKey(request)) {
            draftWriteUnconfirmedRef.current = false;
            adoptDraftBase(remote);
            return true;
          }
          if (!overNewer && !isPageDraftWrite(writesKey, remoteContent)) {
            draftRef.current = remote;
            setDraft(remote);
            return true;
          }
          draftRef.current = remote;
          setDraft(remote);
          request = { ...request, expectedRevision: remote.revision };
        }
      } finally {
        if (owned()) setDraftSaving(false);
      }
    },
    [
      adoptDraftBase,
      client,
      durableDrafts,
      sessionId,
      workspaceId,
      targetKeyRef,
      targetGeneration,
      draftRef,
      unsavedDraftRef,
      lastSavedSignature,
      setDraftConflict,
      setError,
      setDraftSaving,
      draftWriteUnconfirmedRef,
      settledWritesRef,
      setDraft,
    ],
  );

  /**
   * The draft revision a durable send names. The caller holds the draft
   * slot. The server never refuses a send over the draft: it carries its own
   * content, and afterwards the server clears the draft only while it is
   * still at this revision or holds exactly what was sent, and keeps a newer
   * one from another device. So a send saves nothing first, except when this
   * page may have written a revision it never saw (a save that got no
   * answer), when it carries a model, effort or speed pick the draft does
   * not hold yet (the server makes a pick the chat's setting only from the
   * saved draft), or when the server is older and still needs the saved
   * content.
   * `blocked` is an outage that stopped that save: nothing was sent.
   */
  const resolveSendDraftRevision = useCallback(
    async (
      payload: SaveComposerDraftRequest | null,
      owner: { targetKey: string; generation: number },
    ): Promise<{ revision: number | undefined; saved: boolean; blocked: Error | null }> => {
      let saved = false;
      if (
        payload &&
        (draftFencedSendRef.current ||
          draftWriteUnconfirmedRef.current ||
          pickNotSaved(payload, draftRef.current)) &&
        // A save base that is another device's draft this page never showed
        // is not saved over: the send goes ahead from the send basis.
        !sendDraftBasis(draftRef.current, sendBasisRef.current).behind
      ) {
        let failure = null as Error | null;
        saved = await saveDraftInSlot(
          payload,
          owner,
          (problem) => {
            failure = problem;
          },
          false,
        );
        if (!saved && failure) {
          // Only an outage holds the message; otherwise it is sent from the
          // draft as last seen, carrying what is in the box.
          if (isTransientServiceFailure(failure)) {
            return { revision: undefined, saved, blocked: failure };
          }
          setError(null);
          setDraftConflict(null);
        }
      }
      const basis = sendDraftBasis(draftRef.current, sendBasisRef.current);
      if (basis.behind) keepNewerDraftAfterSend();
      return { revision: basis.revision, saved, blocked: null };
    },
    [
      keepNewerDraftAfterSend,
      saveDraftInSlot,
      draftFencedSendRef,
      draftWriteUnconfirmedRef,
      draftRef,
      sendBasisRef,
      setError,
      setDraftConflict,
    ],
  );

  /**
   * A durable send that did not go through, or got no definitive answer (no
   * reply, or held while Opengeni is updating), saved nothing first: the
   * message is only in this page's failed or unconfirmed bubble. Keep what
   * it carries as the draft, so it survives this page closing and shows on
   * the person's other devices. Only while the draft is still at the
   * revision the send went ahead from: an accepted send has moved the draft
   * past that revision, so the write is refused and the sent text never
   * comes back, and another device's newer draft is never written over. A
   * send that lands later clears a draft holding exactly what it sent, and
   * removing its bubble clears it too. Typing since the send waits as
   * autosave does while a send is unsettled, then saves over this as usual.
   * A write that got no answer is tried again when the connection comes
   * back. The caller holds the draft slot.
   */
  const keepUndeliveredSendInDraft = useCallback(
    async (
      payload: SaveComposerDraftRequest | null | undefined,
      basis: number | undefined,
      owner: { targetKey: string; generation: number },
    ): Promise<void> => {
      const owned = () =>
        targetKeyRef.current === owner.targetKey && targetGeneration.current === owner.generation;
      unkeptSendRef.current = null;
      const current = draftRef.current;
      if (!sessionId || !durableDrafts || !payload || basis === undefined || !owned() || !current) {
        return;
      }
      if (current.revision !== basis) {
        // Another device's newer draft is here already: leave it.
        keepNewerDraftAfterSend();
        return;
      }
      const content = draftContentKey(payload);
      if (draftContentKey(draftPayload(current)) === content) {
        // Already the draft (saved before the send): the emptied box is not
        // an edit, so autosave leaves it.
        keepNewerDraftAfterSend();
        return;
      }
      const writesKey = `${workspaceId}\u0000${sessionId}`;
      try {
        rememberPageDraftWrite(writesKey, content);
        const saved = await client.saveComposerDraft(workspaceId, sessionId, {
          ...payload,
          expectedRevision: basis,
        });
        settledWritesRef.current.set(writesKey, { revision: saved.revision, content });
        if (!owned()) return;
        adoptDraftBase(saved);
        // The emptied box is not an edit: autosave leaves the kept message.
        keepNewerDraftAfterSend();
      } catch (cause) {
        // Refused: the send was accepted after all, or another device saved
        // something newer; the draft stays as it is. With no answer the
        // server may hold this write, so the next send saves first, and it
        // is tried again once the connection is back.
        if (isOutcomeUnknownError(cause) || isTransientServiceFailure(cause)) {
          draftWriteUnconfirmedRef.current = true;
          if (owned()) unkeptSendRef.current = { payload, basis, owner };
        }
        // Either way the emptied box is not an edit: autosave never saves it
        // over whatever the draft holds now.
        if (owned()) keepNewerDraftAfterSend();
      }
    },
    [
      adoptDraftBase,
      client,
      durableDrafts,
      keepNewerDraftAfterSend,
      sessionId,
      workspaceId,
      targetKeyRef,
      targetGeneration,
      unkeptSendRef,
      draftRef,
      settledWritesRef,
      draftWriteUnconfirmedRef,
    ],
  );
  /**
   * The person removed a message that was not delivered. If the draft still
   * holds exactly that message (kept above, or saved before the send) and
   * nothing is typed here, clear it, so the removed message does not come
   * back in the box after a reload or on another device. Fenced on the
   * revision this page holds: a newer draft from anywhere is left as it is.
   */
  const forgetRemovedSendDraft = useCallback(
    async (payload: SaveComposerDraftRequest): Promise<void> => {
      if (!sessionId || !durableDrafts) return;
      const owner = { targetKey, generation: targetGeneration.current };
      const owned = () =>
        targetKeyRef.current === owner.targetKey && targetGeneration.current === owner.generation;
      // A kept-send write still waiting to go out is not wanted any more.
      const unkept = unkeptSendRef.current;
      if (unkept && draftContentKey(unkept.payload) === draftContentKey(payload)) {
        unkeptSendRef.current = null;
      }
      const release = await acquireDraftSlot();
      try {
        const base = draftRef.current;
        if (
          !owned() ||
          !base ||
          !policyRef.current ||
          valueRef.current !== "" ||
          restoredResourcesRef.current.length > 0 ||
          annotationsRef.current.length > 0 ||
          draftContentKey(draftPayload(base)) !== draftContentKey(payload)
        ) {
          return;
        }
        const cleared = composerDraftPayload(
          base,
          "",
          [],
          [],
          pickedPolicy(policyPickedRef, policyRef),
          resolveSendExtras(sendExtrasRef.current).resources ?? [],
        );
        const content = draftContentKey(cleared);
        const writesKey = `${workspaceId}\u0000${sessionId}`;
        rememberPageDraftWrite(writesKey, content);
        const saved = await client.saveComposerDraft(workspaceId, sessionId, {
          ...cleared,
          expectedRevision: base.revision,
        });
        settledWritesRef.current.set(writesKey, { revision: saved.revision, content });
        if (owned()) adoptDraftBase(saved);
      } catch {
        // Refused (something newer is the draft now) or no answer: the
        // draft stays as it is, like any other draft the person can edit.
      } finally {
        release();
      }
    },
    [
      acquireDraftSlot,
      adoptDraftBase,
      client,
      durableDrafts,
      sessionId,
      targetKey,
      workspaceId,
      targetGeneration,
      targetKeyRef,
      unkeptSendRef,
      draftRef,
      policyRef,
      valueRef,
      restoredResourcesRef,
      annotationsRef,
      policyPickedRef,
      sendExtrasRef,
      settledWritesRef,
    ],
  );
  // A kept-send write that got no answer goes out again once the browser is
  // back online or the page wakes, under the same revision fence.
  useEffect(() => {
    if (!sessionId || !durableDrafts) return;
    const retry = () => {
      const unkept = unkeptSendRef.current;
      if (!unkept) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void (async () => {
        const release = await acquireDraftSlot();
        try {
          if (unkeptSendRef.current === unkept) {
            await keepUndeliveredSendInDraft(unkept.payload, unkept.basis, unkept.owner);
          }
        } finally {
          release();
        }
      })();
    };
    window.addEventListener("online", retry);
    document.addEventListener("visibilitychange", retry);
    window.addEventListener("pageshow", retry);
    return () => {
      window.removeEventListener("online", retry);
      document.removeEventListener("visibilitychange", retry);
      window.removeEventListener("pageshow", retry);
    };
  }, [acquireDraftSlot, durableDrafts, keepUndeliveredSendInDraft, sessionId, unkeptSendRef]);

  /**
   * Submit a durable send at `first.revision`. A server older than "Send
   * wins" refuses a send that is not the saved draft. Then this saves the
   * draft once, remembers that the server needs it, and submits again under
   * the same client event ID, which the refusal did not use up.
   */
  const submitDurableSend = useCallback(
    async <T>(
      payload: SaveComposerDraftRequest | null,
      owner: { targetKey: string; generation: number },
      first: { revision: number; saved: boolean },
      submit: (revision: number) => Promise<T>,
      onRevision: (revision: number) => void,
    ): Promise<T> => {
      try {
        return await submit(first.revision);
      } catch (cause) {
        if (first.saved || !payload || !isDraftConflictError(normalizeError(cause))) throw cause;
        draftFencedSendRef.current = true;
        const next = await resolveSendDraftRevision(payload, owner);
        if (next.blocked) throw next.blocked;
        if (!next.saved || next.revision === undefined) throw cause;
        onRevision(next.revision);
        return await submit(next.revision);
      }
    },
    [resolveSendDraftRevision, draftFencedSendRef],
  );

  const persistPayload = useCallback(
    async (
      payload: SaveComposerDraftRequest,
      onFailure?: (problem: Error) => void,
    ): Promise<boolean> => {
      const owner = { targetKey, generation: targetGeneration.current };
      if (!sessionId || !durableDrafts || targetKeyRef.current !== owner.targetKey) {
        return false;
      }
      const release = await acquireDraftSlot();
      try {
        return await saveDraftInSlot(payload, owner, onFailure);
      } finally {
        release();
      }
    },
    [
      acquireDraftSlot,
      durableDrafts,
      saveDraftInSlot,
      sessionId,
      targetKey,
      targetGeneration,
      targetKeyRef,
    ],
  );

  const flushDraft = useCallback(async (): Promise<void> => {
    if (draftLoading || sending || draftConflict) return;
    const payload = currentDraftPayload();
    if (!payload || draftSignature(payload) === lastSavedSignature.current) return;
    await persistPayload(payload);
  }, [
    currentDraftPayload,
    draftConflict,
    draftLoading,
    persistPayload,
    sending,
    lastSavedSignature,
  ]);

  return {
    followAcceptedDraft,
    acquireDraftSlot,
    resolveSendDraftRevision,
    keepUndeliveredSendInDraft,
    forgetRemovedSendDraft,
    submitDurableSend,
    persistPayload,
    flushDraft,
  };
}

export type DraftSaving = ReturnType<typeof useDraftSaving>;
