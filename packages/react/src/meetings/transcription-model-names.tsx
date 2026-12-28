import { createContext, useContext, type ReactNode } from "react";

const TranscriptionModelNames = createContext(true);

/**
 * Whether the meetings UI inside names transcription models and their
 * providers. A public component sets it from its `showTranscriptionModels`;
 * one inside another can hide the names but not bring them back.
 */
export function TranscriptionModelNamesProvider({
  show = true,
  children,
}: {
  show?: boolean | undefined;
  children: ReactNode;
}) {
  const outer = useContext(TranscriptionModelNames);
  return (
    <TranscriptionModelNames.Provider value={outer && show}>
      {children}
    </TranscriptionModelNames.Provider>
  );
}

/** False when the host hides transcription models from the people using its meetings. */
export function useShowTranscriptionModels(): boolean {
  return useContext(TranscriptionModelNames);
}
