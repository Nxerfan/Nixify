import { db } from "@/lib/db";
import { normalizeEmail } from "@/lib/contacts";
import { type ParseResult } from "./parsers";
import { PROCESSOR_BATCH_SIZE, IMPORT_STALE_LOCK_TIMEOUT_MS, PREVIEW_SAMPLE_SIZE } from "./limits";
import { randomUUID } from "crypto";

/**
 * Preview classification for staged rows whose email matches an EXISTING
 * contact AND whose import was confirmed with `updateExisting: true`.
 *
 * Schema-free mode transport (audit item 4b): ContactImport has no
 * `updateExisting` column (NO schema changes allowed), so the confirm-time
 * choice is marked ON THE ROWS — confirmImport rewrites the matching staged
 * rows' previewStatus from "existing" to "existing_update" (one bounded
 * updateMany), and the processor's processRow branches on that value to
 * UPDATE name/attributes instead of skipping. Rows not yet claimed keep a
 * stable, truthful preview ("this row will update the existing contact").
 */
export const PREVIEW_STATUS_EXISTING_UPDATE = "existing_update";

export interface CreateImportInput { userId: number; format: string; originalFilename: string | null; parseResult: ParseResult; targetGroupId?: number | null; }
export interface ImportSummary { importId: string; status: string; format: string; totalRows: number; validRows: number; invalidRows: number; duplicateRows: number; existingRows: number; importedRows: number; failedRows: number; newContacts: number; existingContacts: number; targetGroupId: number | null; createdAt: Date; confirmedAt: Date | null; completedAt: Date | null; }
export interface ImportPreviewRow { rowNumber: number; email: string; name: string | null; status: string; previewStatus: string | null; errorCode: string | null; }

export async function createImport(input: CreateImportInput): Promise<ImportSummary> {
  const { userId, format, originalFilename, parseResult, targetGroupId } = input;
  if (parseResult.error) {
    const imp = await db.contactImport.create({ data: { userId, originalFilename, format, status: "failed", totalRows: parseResult.totalRows, validRows: parseResult.validRows, invalidRows: parseResult.invalidRows, duplicateRows: parseResult.duplicateRows, targetGroupId: targetGroupId ?? null, lastError: parseResult.error, failedAt: new Date() } });
    return toSummary(imp, 0, 0);
  }
  // Check existing contacts in bounded chunks for valid rows only.
  const validEmails = parseResult.rows.filter((r) => r.status === "valid").map((r) => normalizeEmail(r.email));
  const existingEmailSet = new Set<string>();
  for (let i = 0; i < validEmails.length; i += 500) {
    const chunk = validEmails.slice(i, i + 500);
    const found = await db.contact.findMany({ where: { userId, email: { in: chunk } }, select: { email: true } });
    for (const f of found) existingEmailSet.add(f.email);
  }
  const newCount = validEmails.length - existingEmailSet.size;
  const existingCount = existingEmailSet.size;

  const imp = await db.$transaction(async (tx) => {
    const created = await tx.contactImport.create({ data: { userId, originalFilename, format, status: "preview_ready", targetGroupId: targetGroupId ?? null, totalRows: parseResult.totalRows, validRows: parseResult.validRows, invalidRows: parseResult.invalidRows, duplicateRows: parseResult.duplicateRows, existingRows: existingCount } });
    // Persist ALL rows (valid, invalid, duplicate_file) for preview.
    const allRows = parseResult.rows.map((r) => {
      const normalizedEmail = normalizeEmail(r.email);
      let previewStatus: string;
      let rowStatus: string;
      if (r.status === "valid") {
        previewStatus = existingEmailSet.has(normalizedEmail) ? "existing" : "new";
        rowStatus = "staged";
      } else {
        previewStatus = r.status; // "invalid" or "duplicate_file"
        rowStatus = r.status; // terminal — never enters processing
      }
      return { importId: created.id, userId, rowNumber: r.rowNumber, email: r.email.slice(0, 254), name: r.name, attributes: (r.attributes ?? null) as any, status: rowStatus, previewStatus, errorCode: r.errorCode ?? null };
    });
    if (allRows.length > 0) await tx.contactImportRow.createMany({ data: allRows });
    return created;
  });
  return toSummary(imp, newCount, existingCount);
}

export async function listImports(userId: number, opts: { page?: number; pageSize?: number } = {}): Promise<{ imports: ImportSummary[]; total: number }> {
  const page = Math.max(1, opts.page ?? 1);
  const pageSize = Math.min(50, Math.max(1, opts.pageSize ?? 20));
  const [imports, total] = await Promise.all([
    db.contactImport.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
    db.contactImport.count({ where: { userId } }),
  ]);
  const summaries: ImportSummary[] = [];
  for (const imp of imports) {
    const preview = await derivePreviewCounts(imp.id);
    summaries.push(toSummary(imp, preview.newContacts, preview.existingContacts));
  }
  return { imports: summaries, total };
}

export async function getImport(userId: number, importId: string): Promise<ImportSummary | null> {
  const imp = await db.contactImport.findFirst({ where: { importId, userId } });
  if (!imp) return null;
  const counts = await deriveCounts(imp.id);
  const preview = await derivePreviewCounts(imp.id);
  return toSummary(imp, preview.newContacts, preview.existingContacts);
}

export async function getImportRows(userId: number, importId: string, opts: { page?: number; pageSize?: number; status?: string } = {}): Promise<{ rows: ImportPreviewRow[]; total: number } | null> {
  const imp = await db.contactImport.findFirst({ where: { importId, userId }, select: { id: true } });
  if (!imp) return null;
  const page = Math.max(1, opts.page ?? 1);
  const pageSize = Math.min(PREVIEW_SAMPLE_SIZE, Math.max(1, opts.pageSize ?? PREVIEW_SAMPLE_SIZE));
  const where: Record<string, unknown> = { importId: imp.id };
  if (opts.status) where.status = opts.status;
  const [rows, total] = await Promise.all([
    db.contactImportRow.findMany({ where, orderBy: { rowNumber: "asc" }, skip: (page - 1) * pageSize, take: pageSize }),
    db.contactImportRow.count({ where }),
  ]);
  return { rows: rows.map((r) => ({ rowNumber: r.rowNumber, email: r.email, name: r.name, status: r.status, previewStatus: r.previewStatus, errorCode: r.errorCode })), total };
}

export async function confirmImport(
  userId: number,
  importId: string,
  targetGroupId?: number | null,
  updateExisting?: boolean,
): Promise<{ confirmed: boolean; importId: string }> {
  const claimed = await db.contactImport.updateMany({
    where: { importId, userId, status: "preview_ready" },
    data: { status: "queued", confirmedAt: new Date(), targetGroupId: targetGroupId ?? undefined },
  });
  if (claimed.count === 0) return { confirmed: false, importId };
  const imp = await db.contactImport.findFirst({ where: { importId, userId }, select: { id: true } });
  if (!imp) return { confirmed: true, importId };

  // Audit item 4b — update-existing-contacts mode. The user opted in at
  // confirm time; mark every staged row that matches an EXISTING contact so
  // the processor UPDATES it (name/attributes) instead of skipping it. One
  // bounded updateMany — the choice travels on the rows (see
  // PREVIEW_STATUS_EXISTING_UPDATE), because ContactImport has no column for
  // a per-import processing option (schema is frozen).
  if (updateExisting) {
    await db.contactImportRow.updateMany({
      where: { importId: imp.id, status: "staged", previewStatus: "existing" },
      data: { previewStatus: PREVIEW_STATUS_EXISTING_UPDATE },
    });
  }

  const stagedCount = await db.contactImportRow.count({ where: { importId: imp.id, status: "staged" } });
  if (stagedCount === 0) {
    await db.contactImport.updateMany({ where: { id: imp.id, status: "queued" }, data: { status: "completed", completedAt: new Date() } });
  }
  return { confirmed: true, importId };
}

export async function cancelImport(userId: number, importId: string): Promise<boolean> {
  const result = await db.contactImport.updateMany({ where: { importId, userId, status: "preview_ready" }, data: { status: "cancelled" } });
  return result.count > 0;
}

export async function processImports(): Promise<{ processed: number; completed: number; failed: number; recovered: number }> {
  const result = { processed: 0, completed: 0, failed: 0, recovered: 0 };

  result.recovered = await recoverStaleImports();
  await recoverStaleRows();
  const workerId = randomUUID();
  const importToProcess = await claimQueuedImport(workerId);
  if (!importToProcess) return result;

  const rows = await claimStagedRows(importToProcess.id, workerId, PROCESSOR_BATCH_SIZE);
  if (rows.length === 0) {
    await db.contactImport.updateMany({ where: { id: importToProcess.id, status: "processing", lockedBy: workerId }, data: { status: "queued", lockedAt: null, lockedBy: null } });
    return result;
  }

  for (const row of rows) {
    result.processed++;
    const outcome = await processRow(importToProcess, row, workerId);
    if (outcome === "failed") result.failed++;
  }
  // Finalization: check NO staged AND NO processing rows remain.
  if (await tryFinalizeImport(importToProcess.id, workerId)) result.completed++;
  // Release import lock if more work remains.
  const remainingStaged = await db.contactImportRow.count({ where: { importId: importToProcess.id, status: "staged" } });
  if (remainingStaged > 0) {
    await db.contactImport.updateMany({ where: { id: importToProcess.id, status: "processing", lockedBy: workerId }, data: { status: "queued", lockedAt: null, lockedBy: null } });
  }
  return result;
}

// Row-level atomic claiming via compare-and-swap.
async function claimStagedRows(importId: number, workerId: string, batchSize: number) {
  const candidates = await db.contactImportRow.findMany({ where: { importId, status: "staged" }, orderBy: { rowNumber: "asc" }, take: batchSize });
  const claimed: typeof candidates = [];
  for (const candidate of candidates) {
    const updateResult = await db.contactImportRow.updateMany({ where: { id: candidate.id, status: "staged" }, data: { status: "processing", lockedAt: new Date(), lockedBy: workerId } });
    if (updateResult.count === 1) {
      const fresh = await db.contactImportRow.findUnique({ where: { id: candidate.id } });
      if (fresh) claimed.push(fresh);
    }
  }
  return claimed;
}

// Per-row transactional processing — createMany(skipDuplicates) avoids P2002 in interactive tx.
async function processRow(
  imp: { id: number; importId: string; userId: number; targetGroupId: number | null },
  row: { id: number; email: string; name: string | null; attributes: unknown; previewStatus?: string | null },
  workerId: string,
): Promise<"imported" | "existing" | "failed" | "lost_ownership"> {
  // Audit item 4b — rows marked "existing_update" at confirm time (the
  // update-existing-contacts mode) UPDATE the existing contact's name and
  // attributes instead of being skipped as duplicates.
  const shouldUpdateExisting = row.previewStatus === PREVIEW_STATUS_EXISTING_UPDATE;
  try {
    let outcome: "imported" | "existing" | "failed" | "lost_ownership" = "failed";
    // Single transaction: verify ownership + create Contact + membership + event + terminal row state.
    await db.$transaction(async (tx) => {
      // CAS: verify we still own this row inside the transaction.
      // Use findFirst (not updateMany with empty data — Prisma rejects empty data).
      const owned = await tx.contactImportRow.updateMany({
        where: { id: row.id, status: "processing", lockedBy: workerId },
        data: { lockedAt: new Date() },
      });
      if (owned.count !== 1) { outcome = "lost_ownership"; return; } // stale worker

      const normalizedEmail = normalizeEmail(row.email);
      let contactId: number;
      let isNew = false;

      // createMany(skipDuplicates) — avoids P2002 in interactive tx.
      const createResult = await tx.contact.createMany({
        data: [{ userId: imp.userId, email: normalizedEmail, name: row.name ?? null, attributes: (row.attributes as any) ?? {}, source: "import", marketingStatus: "unknown" }],
        skipDuplicates: true,
      });
      if (createResult.count === 1) {
        const created = await tx.contact.findUnique({ where: { userId_email: { userId: imp.userId, email: normalizedEmail } }, select: { id: true } });
        if (!created) { await tx.contactImportRow.updateMany({ where: { id: row.id, status: "processing", lockedBy: workerId }, data: { status: "failed", errorCode: "contact_not_found", lockedAt: null, lockedBy: null } }); return; }
        contactId = created.id; isNew = true;
      } else {
        const existing = await tx.contact.findUnique({ where: { userId_email: { userId: imp.userId, email: normalizedEmail } }, select: { id: true, name: true, attributes: true } });
        if (!existing) { await tx.contactImportRow.updateMany({ where: { id: row.id, status: "processing", lockedBy: workerId }, data: { status: "failed", errorCode: "contact_not_found", lockedAt: null, lockedBy: null } }); return; }
        contactId = existing.id;

        // Audit item 4b — update-existing mode: apply the imported name and
        // attributes onto the retained contact. Least-destructive merge:
        // a value the file does NOT provide (null) leaves the existing field
        // untouched; a provided value overwrites. The row is still terminal
        // "existing" (the contact was not created), but an idempotent
        // contact.import_updated event records the mutation.
        if (shouldUpdateExisting) {
          const nextName = row.name !== null ? row.name : existing.name;
          const nextAttributes = row.attributes !== null && row.attributes !== undefined ? (row.attributes as any) : existing.attributes;
          await tx.contact.update({
            where: { id: contactId },
            data: { name: nextName, attributes: nextAttributes },
          });
          await tx.contactEvent.createMany({
            data: [{ contactId, type: "contact.import_updated", detail: { importId: imp.importId } as any, dedupeKey: `import:${imp.importId}:update:${contactId}` }],
            skipDuplicates: true,
          });
        }
      }

      // Optional group membership (idempotent via createMany skipDuplicates).
      if (imp.targetGroupId) {
        await tx.contactGroupMembership.createMany({
          data: [{ userId: imp.userId, groupId: imp.targetGroupId, contactId, source: "import" }],
          skipDuplicates: true,
        });
      }

      // ContactEvent with dedupeKey (idempotent via createMany skipDuplicates).
      if (isNew) {
        await tx.contactEvent.createMany({
          data: [{ contactId, type: "contact.imported", detail: { importId: imp.importId } as any, dedupeKey: `import:${imp.importId}:contact:${contactId}` }],
          skipDuplicates: true,
        });
      }

      // Terminal row transition — CAS protected by the transaction.
      await tx.contactImportRow.updateMany({
        where: { id: row.id, status: "processing", lockedBy: workerId },
        data: { status: isNew ? "imported" : "existing", lockedAt: null, lockedBy: null },
      });
      outcome = isNew ? "imported" : "existing";
    });
    return outcome;
  } catch (err) {
    const errorCode = err instanceof Error && err.message.includes("validation") ? "validation_error" : "processing_error";
    await markRowFailed(row.id, errorCode, workerId);
    return "failed";
  }
  return "failed"; // unreachable — satisfies TS
}

async function markRowFailed(rowId: number, errorCode: string, workerId: string): Promise<void> {
  // CAS: only fail if we still own the row.
  await db.contactImportRow.updateMany({
    where: { id: rowId, status: "processing", lockedBy: workerId },
    data: { status: "failed", errorCode, lockedAt: null, lockedBy: null },
  });
}

// Finalization: complete ONLY when NO staged AND NO processing rows remain.
async function tryFinalizeImport(importId: number, workerId: string): Promise<boolean> {
  const nonTerminal = await db.contactImportRow.count({ where: { importId, status: { in: ["staged", "processing"] } } });
  if (nonTerminal > 0) return false;
  const result = await db.contactImport.updateMany({ where: { id: importId, status: "processing", lockedBy: workerId }, data: { status: "completed", completedAt: new Date(), lockedAt: null, lockedBy: null } });
  if (result.count === 1) {
    // Derive final counts from terminal row states (no mutable counters).
    const counts = await deriveCounts(importId);
    await db.contactImport.update({ where: { id: importId }, data: { importedRows: counts.imported, existingRows: counts.existing, failedRows: counts.failed } });
    return true;
  }
  return false;
}

// Derive preview counts from previewStatus (stable before/during/after processing).
async function derivePreviewCounts(importId: number): Promise<{ newContacts: number; existingContacts: number }> {
  const [newCount, existingCount] = await Promise.all([
    db.contactImportRow.count({ where: { importId, previewStatus: "new" } }),
    // "existing_update" rows (update-existing mode, marked at confirm) are
    // still contacts that already exist — counted in the same bucket.
    db.contactImportRow.count({ where: { importId, previewStatus: { in: ["existing", PREVIEW_STATUS_EXISTING_UPDATE] } } }),
  ]);
  return { newContacts: newCount, existingContacts: existingCount };
}

// Derive canonical counts from terminal ContactImportRow states.
async function deriveCounts(importId: number): Promise<{ imported: number; existing: number; failed: number }> {
  const [imported, existing, failed] = await Promise.all([
    db.contactImportRow.count({ where: { importId, status: "imported" } }),
    db.contactImportRow.count({ where: { importId, status: "existing" } }),
    db.contactImportRow.count({ where: { importId, status: "failed" } }),
  ]);
  return { imported, existing, failed };
}

async function claimQueuedImport(workerId: string) {
  const candidates = await db.contactImport.findMany({
    where: { status: "queued" },
    orderBy: { confirmedAt: "asc" },
    take: 50,
  });
  for (const candidate of candidates) {
    const stagedCount = await db.contactImportRow.count({
      where: { importId: candidate.id, status: "staged" },
    });
    if (stagedCount === 0) continue;
    const result = await db.contactImport.updateMany({
      where: { id: candidate.id, status: "queued" },
      data: { status: "processing", lockedAt: new Date(), lockedBy: workerId },
    });
    if (result.count === 1) {
      return db.contactImport.findUnique({ where: { id: candidate.id } });
    }
  }
  return null;
}

async function recoverStaleImports(): Promise<number> {
  const cutoff = new Date(Date.now() - IMPORT_STALE_LOCK_TIMEOUT_MS);
  const stale = await db.contactImport.findMany({ where: { status: "processing", lockedAt: { lt: cutoff } }, select: { id: true } });
  let recovered = 0;
  for (const imp of stale) {
    const result = await db.contactImport.updateMany({ where: { id: imp.id, status: "processing", lockedAt: { lt: cutoff } }, data: { status: "queued", lockedAt: null, lockedBy: null } });
    if (result.count === 1) recovered++;
  }
  return recovered;
}

// Row-level stale lock recovery with compare-and-swap.
async function recoverStaleRows(): Promise<number> {
  const cutoff = new Date(Date.now() - IMPORT_STALE_LOCK_TIMEOUT_MS);
  const stale = await db.contactImportRow.findMany({ where: { status: "processing", lockedAt: { lt: cutoff } }, select: { id: true } });
  let recovered = 0;
  for (const row of stale) {
    const result = await db.contactImportRow.updateMany({ where: { id: row.id, status: "processing", lockedAt: { lt: cutoff } }, data: { status: "staged", lockedAt: null, lockedBy: null } });
    if (result.count === 1) recovered++;
  }
  return recovered;
}

function toSummary(imp: { importId: string; status: string; format: string; totalRows: number; validRows: number; invalidRows: number; duplicateRows: number; existingRows: number; importedRows: number; failedRows: number; targetGroupId: number | null; createdAt: Date; confirmedAt: Date | null; completedAt: Date | null; }, newContacts?: number, existingContacts?: number): ImportSummary {
  return { importId: imp.importId, status: imp.status, format: imp.format, totalRows: imp.totalRows, validRows: imp.validRows, invalidRows: imp.invalidRows, duplicateRows: imp.duplicateRows, existingRows: imp.existingRows, importedRows: imp.importedRows, failedRows: imp.failedRows, newContacts: newContacts ?? 0, existingContacts: existingContacts ?? imp.existingRows, targetGroupId: imp.targetGroupId, createdAt: imp.createdAt, confirmedAt: imp.confirmedAt, completedAt: imp.completedAt };
}

// ---- Stale staged-PII purge (deep-audit M-TCI-5) -----------------------------

/**
 * Import lifecycle statuses that are NOT terminal. An import stuck in one of
 * these statuses is mid-flight: its staged ContactImportRow rows (email,
 * name, attributes — raw PII from the uploaded file) are still expected to
 * either be processed or abandoned.
 */
const NON_TERMINAL_IMPORT_STATUSES = ["parsing", "preview_ready", "queued", "processing"] as const;

/** Terminal import statuses — the lifecycle is finished. */
const TERMINAL_IMPORT_STATUSES = ["completed", "failed", "cancelled"] as const;

/** Rows of NON-TERMINAL (abandoned) imports are purged after this many days. */
export const STALE_IMPORT_ROWS_MAX_AGE_DAYS = 7;

/** Rows of TERMINAL imports (an audit record, not pending work) are purged after this many days. */
export const TERMINAL_IMPORT_ROWS_RETENTION_DAYS = 30;

export interface PurgeStaleImportRowsResult {
  /** ContactImportRow rows deleted from abandoned NON-TERMINAL imports (> 7 days stale). */
  staleNonTerminalRows: number;
  /** ContactImportRow rows deleted from TERMINAL imports older than the retention window. */
  terminalRows: number;
  /** Total ContactImportRow rows deleted (both categories). */
  rowsDeleted: number;
  /** Abandoned non-terminal imports marked failed with lastError="expired_stale". */
  importsExpired: number;
}

/**
 * deep-audit M-TCI-5 — staged import PII expiration.
 *
 * ContactImportRow carries the raw PII of every uploaded file row (email,
 * name, attributes). Before this fix NOTHING ever deleted those rows for
 * imports that were never confirmed/processed: a user who uploaded a file
 * and walked away left that PII staged in the database FOREVER (the admin
 * cleanup route pruned OtpCode/OtpEvent/RequestLog/WebhookDelivery/
 * RateLimitBucket but not ContactImportRow).
 *
 * Purge rules (age-based, not plan-based — abandonment is not a per-plan
 * property):
 *   1. NON-TERMINAL imports (parsing|preview_ready|queued|processing) that
 *      have been stale for more than STALE_IMPORT_ROWS_MAX_AGE_DAYS (7) have
 *      ALL their staged rows deleted and are marked failed with
 *      lastError="expired_stale". ContactImport has no updatedAt column, so
 *      the last-activity timestamp is lockedAt while a worker holds the
 *      import, and createdAt otherwise (a fresh lock means a worker is alive
 *      and the import is NOT abandoned even if it was created long ago).
 *   2. Rows of TERMINAL imports (completed|failed|cancelled) are deleted
 *      after TERMINAL_IMPORT_ROWS_RETENTION_DAYS (30), using completedAt /
 *      failedAt (falling back to createdAt for cancelled imports, which have
 *      no dedicated timestamp).
 *
 * The ContactImport record itself is kept (audit metadata: counts, filename,
 * status transitions) — only the row-level PII is purged.
 */
export async function purgeStaleImportRows(): Promise<PurgeStaleImportRowsResult> {
  const staleNonTerminalCutoff = new Date(
    Date.now() - STALE_IMPORT_ROWS_MAX_AGE_DAYS * 24 * 60 * 60 * 1000,
  );
  const terminalCutoff = new Date(
    Date.now() - TERMINAL_IMPORT_ROWS_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  );

  // 1. Abandoned non-terminal imports (> 7 days with no live worker).
  const staleImports = await db.contactImport.findMany({
    where: {
      status: { in: [...NON_TERMINAL_IMPORT_STATUSES] },
      OR: [
        { lockedAt: { lt: staleNonTerminalCutoff } },
        { lockedAt: null, createdAt: { lt: staleNonTerminalCutoff } },
      ],
    },
    select: { id: true },
  });

  let staleNonTerminalRows = 0;
  let importsExpired = 0;
  if (staleImports.length > 0) {
    const staleIds = staleImports.map((imp) => imp.id);
    // Delete the staged PII first — the purge converges even if the status
    // transition below races with a concurrent state change (the next run
    // would re-mark the import failed; its rows are already gone).
    staleNonTerminalRows = (
      await db.contactImportRow.deleteMany({
        where: { importId: { in: staleIds } },
      })
    ).count;

    for (const imp of staleImports) {
      // CAS on the non-terminal status: an import that a live worker
      // completed between the findMany and now is NOT overwritten.
      const marked = await db.contactImport.updateMany({
        where: { id: imp.id, status: { in: [...NON_TERMINAL_IMPORT_STATUSES] } },
        data: { status: "failed", lastError: "expired_stale", failedAt: new Date() },
      });
      if (marked.count === 1) importsExpired++;
    }
  }

  // 2. Terminal-import rows older than the retention window.
  const terminalRows = (
    await db.contactImportRow.deleteMany({
      where: {
        import: {
          status: { in: [...TERMINAL_IMPORT_STATUSES] },
          OR: [
            { completedAt: { lt: terminalCutoff } },
            { failedAt: { lt: terminalCutoff } },
            // cancelled imports have no dedicated timestamp — fall back to createdAt.
            { completedAt: null, failedAt: null, createdAt: { lt: terminalCutoff } },
          ],
        },
      },
    })
  ).count;

  return {
    staleNonTerminalRows,
    terminalRows,
    rowsDeleted: staleNonTerminalRows + terminalRows,
    importsExpired,
  };
}
