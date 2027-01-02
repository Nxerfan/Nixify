/**
 * Import limits and constants (Phase 8, section 13).
 */
export const MAX_UPLOAD_SIZE = 5 * 1024 * 1024; // 5 MiB
export const MAX_ROWS = 10_000;
export const MAX_COLUMNS = 50;
export const MAX_CELL_LENGTH = 2 * 1024; // 2 KiB per cell
export const MAX_ATTRIBUTES = 50;
export const MAX_ATTRIBUTE_DEPTH = 4;
export const MAX_ATTRIBUTE_KEY_LENGTH = 100;
export const MAX_NAME_LENGTH = 200;
export const PREVIEW_SAMPLE_SIZE = 100;
export const PROCESSOR_BATCH_SIZE = 100;
export const IMPORT_STALE_LOCK_TIMEOUT_MS = 5 * 60 * 1000; // 5 min

// ---- Upload abuse limits (audit item 4a/4c) --------------------------------

/** Per-user import UPLOAD rate limit (POST /api/dashboard/contacts/imports). */
export const IMPORTS_UPLOAD_RATE_LIMIT = 20;
/** Per-user import upload rate-limit window (1 hour). */
export const IMPORTS_UPLOAD_RATE_WINDOW_MS = 60 * 60 * 1000;
/** Multipart-overhead allowance added to the file cap for BODY-size checks. */
export const IMPORT_BODY_OVERHEAD_BYTES = 64 * 1024;
export const DANGEROUS_KEYS = new Set(["__proto__", "prototype", "constructor"]);
