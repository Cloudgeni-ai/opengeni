import { useEffect, useRef, useState } from "react";

import {
  setSignOutRecordingsPrompt,
  type SignOutRecordingsChoice,
} from "@opengeni/react/meetings-recorder";
import { ConfirmDialog } from "@opengeni/react/ui/confirm-dialog";

type Prompt = {
  recordings: number;
  unreadable: boolean;
  resolve: (choice: SignOutRecordingsChoice) => void;
};

/**
 * Asked when someone signs out while recordings of theirs are still
 * uploading from this device: wait for the upload and stay signed in, or
 * discard the recordings and sign out. When this device's recordings can't be
 * read, it says that some may not be uploaded instead.
 */
export function SignOutRecordingsDialog() {
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const chosen = useRef<SignOutRecordingsChoice>("wait");

  useEffect(
    () =>
      setSignOutRecordingsPrompt(
        ({ recordings, unreadable = false }) =>
          new Promise<SignOutRecordingsChoice>((resolve) => {
            chosen.current = "wait";
            setPrompt({ recordings, unreadable, resolve });
          }),
      ),
    [],
  );

  if (!prompt) return null;
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (open) return;
        prompt.resolve(chosen.current);
        setPrompt(null);
      }}
      title={
        prompt.unreadable
          ? "Recordings may not have been uploaded"
          : "Recordings are still uploading"
      }
      description={
        prompt.unreadable
          ? "Recordings on this device can't be checked right now. Signing out may delete any that haven't been uploaded."
          : prompt.recordings === 1
            ? "A recording on this device hasn't finished uploading. Signing out now deletes it."
            : "Recordings on this device haven't finished uploading. Signing out now deletes them."
      }
      cancelLabel={prompt.unreadable ? "Stay signed in" : "Wait for upload"}
      cancelAutoFocus
      confirmLabel="Discard and sign out"
      onConfirm={() => {
        chosen.current = "discard";
      }}
    />
  );
}
