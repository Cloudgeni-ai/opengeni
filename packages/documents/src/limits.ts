export const DEFAULT_DOCUMENT_PARSER = "liteparse";

export const DEFAULT_DOCUMENT_EMBEDDING_MODEL = "text-embedding-3-large";

export const DEFAULT_DOCUMENT_EMBEDDING_DIMENSIONS = 3072;

export const DEFAULT_DOCUMENT_CHUNK_SIZE = 1200;

export const DEFAULT_DOCUMENT_CHUNK_OVERLAP = 160;

export const DEFAULT_DOCUMENT_CURATION_MODEL = "gpt-4o-mini";

// Curator input is a preview, not the whole document — enough to name and
// classify without paying for a full-document prompt on every drop.
export const DOCUMENT_CURATION_MAX_INPUT_CHARS = 24_000;

export const DOCUMENT_AUTHORITY_SUBJECT_MAX_BYTES = 1024;

export const DOCUMENT_INDEX_CHECKPOINT_MAX_CHARS = 1_024;

// A base move is applied automatically only at or above this curator
// confidence; below it the suggestion is surfaced for human review instead.
export const DOCUMENT_CURATION_AUTO_FILE_CONFIDENCE = 0.75;

// The per-workspace default base: where knowledge drops land (created on
// first drop) and stay unless configured curation files them into a topical base.
export const DEFAULT_BASE_NAME = "Default";

export const DEFAULT_BASE_DESCRIPTION = "Default base for dropped files and notes.";
