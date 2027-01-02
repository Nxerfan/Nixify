/**
 * Contacts service layer — all tenant-scoped Contact operations.
 *
 * CRITICAL: Every function takes `userId` explicitly. Tenant isolation is
 * enforced at the service level — no query is ever executed without a userId
 * filter. This makes it difficult to accidentally bypass ownership.
 *
 * AdminUser.id is NOT User.id. The `userId` parameter always refers to a
 * real User.id — never pass an AdminUser.id here.
 */
import { db } from "@/lib/db";
import {
  normalizeEmail,
  isValidEmail,
  validateAttributes,
  MAX_NAME_LENGTH,
  MAX_ATTRIBUTES_BYTES,
  CONTACT_SOURCES,
  type ContactSource,
} from "./validation";

// ---- Types ----

export interface CreateContactInput {
  email: string;
  name?: string;
  attributes?: Record<string, unknown>;
  source?: ContactSource;
}

export interface UpdateContactInput {
  name?: string;
  attributes?: Record<string, unknown>;
}

export interface UpsertResult {
  contact: ContactWithEvents;
  created: boolean; // true if a new Contact was created
  changed: boolean; // true if any field was modified (create or update with changes)
}

export interface ContactWithEvents {
  id: number;
  userId: number;
  email: string;
  name: string | null;
  attributes: unknown;
  source: string;
  marketingStatus: string;
  marketingConsentSource: string | null;
  marketingConsentAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  events?: ContactEventRow[];
}

export interface ContactEventRow {
  id: number;
  type: string;
  detail: unknown;
  requestId: string | null;
  createdAt: Date;
}

// ---- Service functions ----

/**
 * Create or idempotently upsert a Contact.
 * Identity: (userId, normalized email).
 *
 * Returns explicit mutation metadata:
 *   created: true if a new Contact row was created
 *   changed: true if any field was modified (create counts as changed)
 *
 * If the contact already exists with identical data, no DB mutation occurs
 * and changed=false (no timeline event created).
 */
export async function upsertContact(
  userId: number,
  input: CreateContactInput,
): Promise<UpsertResult> {
  // Service-level email validation (not just HTTP route validation)
  // Normalize first, then validate the normalized form
  if (!input.email || typeof input.email !== "string") {
    throw new ContactValidationError("Enter a valid email address.");
  }

  const email = normalizeEmail(input.email);

  if (!isValidEmail(email)) {
    throw new ContactValidationError("Enter a valid email address.");
  }
  const name = input.name?.trim() || null;
  const source = input.source ?? CONTACT_SOURCES.API;

  const attributesResult = validateAttributes(input.attributes);
  if (!attributesResult.valid) {
    throw new ContactValidationError(attributesResult.error);
  }
  const attributes = attributesResult.value;

  // STRICT-RECHECK ITEM 14 — omitting `attributes` must NOT wipe them: an
  // upsert that does not send attributes leaves the stored value untouched
  // (previously the omitted value defaulted to {} and REPLACED the stored
  // object with an empty one).
  const attributesProvided = input.attributes != null;

  // Check if contact already exists
  const existing = await db.contact.findUnique({
    where: { userId_email: { userId, email } },
  });

  if (existing) {
    return updateExistingContact(userId, existing, {
      name,
      attributes,
      attributesProvided,
    });
  }

  // Create new contact.
  // CORRECTION (audit item 5 — mutation+event atomicity): the create and the
  // "contact.created" timeline event previously ran as TWO separate
  // round-trips — a crash/rollback between them left a contact with NO
  // created-event (a broken audit trail). One transaction: create + event
  // commit or roll back TOGETHER. The P2002 unique-violation race below is
  // unchanged — the losing transaction rolls back cleanly (no half-created
  // contact/event) and completes as an update of the winner's row.
  try {
    const contact = await db.$transaction(async (tx) => {
      const created = await tx.contact.create({
        data: {
          userId,
          email,
          name,
          attributes: attributes as any,
          source,
        },
      });
      await tx.contactEvent.create({
        data: {
          contactId: created.id,
          type: "contact.created",
        },
      });
      return created;
    });

    return {
      contact: toContactWithEvents(contact),
      created: true,
      changed: true,
    };
  } catch (err) {
    // STRICT-RECHECK ITEM 14 — RACE-SAFE upsert: the (userId, email) unique
    // constraint is the authority, not the read-then-write pre-check. When two
    // concurrent upserts create the same contact, exactly one INSERT wins;
    // the loser gets the P2002 unique violation and completes as an UPDATE of
    // the row that won (never a 500, never a duplicate).
    if (isPrismaUniqueViolation(err)) {
      const winner = await db.contact.findUnique({
        where: { userId_email: { userId, email } },
      });
      if (winner) {
        return updateExistingContact(userId, winner, {
          name,
          attributes,
          attributesProvided,
        });
      }
    }
    throw err;
  }
}

/** Apply the update half of the upsert (shared by the direct + race paths). */
async function updateExistingContact(
  userId: number,
  existing: NonNullable<Awaited<ReturnType<typeof db.contact.findUnique>>>,
  input: {
    name: string | null;
    attributes: Record<string, unknown>;
    attributesProvided: boolean;
  },
): Promise<UpsertResult> {
  // Determine if any field actually changed
  const nameChanged = input.name !== null && input.name !== existing.name;
  // Only compare + write attributes when the caller actually PROVIDED them —
  // an omitted attributes field must never count as a change (or a wipe).
  const attrsChanged =
    input.attributesProvided &&
    JSON.stringify(input.attributes) !== JSON.stringify(existing.attributes);

  if (!nameChanged && !attrsChanged) {
    // No-op — return existing contact without mutation or event
    return {
      contact: toContactWithEvents(existing),
      created: false,
      changed: false,
    };
  }

  // Update with only changed fields
  const updates: Record<string, unknown> = {};
  if (nameChanged) updates.name = input.name;
  if (attrsChanged) updates.attributes = input.attributes as any;

  // CORRECTION (audit item 5 — mutation+event atomicity): the update and its
  // "contact.updated" timeline event previously ran as TWO separate
  // round-trips — a crash between them left the contact updated with NO
  // event. One transaction now.
  const updated = await db.$transaction(async (tx) => {
    const updated = await tx.contact.update({
      where: { id: existing.id },
      data: updates,
    });
    await tx.contactEvent.create({
      data: {
        contactId: updated.id,
        type: "contact.updated",
        detail: { fields: Object.keys(updates) } as any,
      },
    });
    return updated;
  });

  return {
    contact: toContactWithEvents(updated),
    created: false,
    changed: true,
  };
}

/** True when a thrown error is a Prisma unique-constraint violation (P2002). */
function isPrismaUniqueViolation(err: unknown): boolean {
  return (
    !!err &&
    typeof err === "object" &&
    (err as { code?: string }).code === "P2002"
  );
}

/**
 * Get a single Contact by ID. Tenant-scoped — returns null if the contact
 * doesn't belong to `userId`.
 */
export async function getContactById(
  userId: number,
  contactId: number,
): Promise<ContactWithEvents | null> {
  const contact = await db.contact.findFirst({
    where: { id: contactId, userId },
  });
  if (!contact) return null;
  return toContactWithEvents(contact);
}

/**
 * Get a single Contact by email. Tenant-scoped — returns null if the contact
 * doesn't belong to `userId`.
 */
export async function getContactByEmail(
  userId: number,
  email: string,
): Promise<ContactWithEvents | null> {
  const normalized = normalizeEmail(email);
  const contact = await db.contact.findFirst({
    where: { userId, email: normalized },
  });
  if (!contact) return null;
  return toContactWithEvents(contact);
}

/**
 * List contacts with pagination and search. Tenant-scoped.
 * Uses offset pagination (consistent with existing Nixify patterns).
 */
export async function listContacts(
  userId: number,
  opts: {
    page?: number;
    pageSize?: number;
    search?: string;
  } = {},
): Promise<{ contacts: ContactWithEvents[]; total: number; page: number; pageSize: number }> {
  const page = Math.max(1, opts.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, opts.pageSize ?? 50));
  const search = opts.search?.trim();

  const where = {
    userId,
    ...(search
      ? {
          OR: [
            { email: { contains: search.toLowerCase() } },
            { name: { contains: search, mode: "insensitive" as const } },
          ],
        }
      : {}),
  };

  const [contacts, total] = await Promise.all([
    db.contact.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    db.contact.count({ where }),
  ]);

  return {
    contacts: contacts.map(toContactWithEvents),
    total,
    page,
    pageSize,
  };
}

/**
 * Update a Contact. Tenant-scoped — returns null if the contact doesn't belong
 * to `userId`. Only updates `name` and `attributes` (mass-assignment safe).
 * Creates a "contact.updated" event only if meaningful data changed.
 *
 * CORRECTION (audit item 5 — lost-update guard): the previous
 * read-then-write had NO concurrency control — two concurrent PATCHes both
 * read the same row, both computed their updates from the SAME base, and the
 * second write silently overwrote the first (a classic lost update; the
 * "contact.updated" events even claimed fields that were then clobbered).
 *
 * The Contact model has no version column (schema is frozen), so the guard
 * is a CAS on the read's `updatedAt` (Prisma @updatedAt bumps it on every
 * write): the UPDATE only lands when the row is UNCHANGED since the read.
 * A concurrent writer between read and CAS makes the CAS match 0 rows and
 * the caller gets a truthful ContactConflictError (409) instead of a silent
 * lost update. Mutation + event commit atomically in one transaction.
 */
export async function updateContact(
  userId: number,
  contactId: number,
  input: UpdateContactInput,
): Promise<ContactWithEvents | null> {
  const contact = await db.contact.findFirst({
    where: { id: contactId, userId },
  });
  if (!contact) return null;

  const updates: Record<string, unknown> = {};
  let hasChanges = false;

  if (input.name !== undefined) {
    const name = input.name.trim();
    if (name !== contact.name) {
      updates.name = name || null;
      hasChanges = true;
    }
  }

  if (input.attributes !== undefined) {
    const attrsResult = validateAttributes(input.attributes);
    if (!attrsResult.valid) {
      throw new ContactValidationError(attrsResult.error);
    }
    if (JSON.stringify(attrsResult.value) !== JSON.stringify(contact.attributes)) {
      updates.attributes = attrsResult.value as any;
      hasChanges = true;
    }
  }

  if (!hasChanges) {
    return toContactWithEvents(contact);
  }

  await db.$transaction(async (tx) => {
    // CAS: only land the write if the row is unchanged since the read.
    const cas = await tx.contact.updateMany({
      where: {
        id: contactId,
        userId,
        // Schema has no version column — `updatedAt` (Prisma @updatedAt) is
        // the monotonic write marker and serves as the optimistic version.
        updatedAt: contact.updatedAt,
      },
      data: updates,
    });
    if (cas.count === 0) {
      // A concurrent writer won between our read and write — surface the
      // conflict truthfully instead of silently clobbering their write.
      throw new ContactConflictError();
    }
    await tx.contactEvent.create({
      data: {
        contactId,
        type: "contact.updated",
        detail: { fields: Object.keys(updates) } as any,
      },
    });
  });

  const updated = await db.contact.findUnique({ where: { id: contactId } });
  return updated ? toContactWithEvents(updated) : null;
}

/**
 * Delete a Contact. Tenant-scoped — returns false if the contact doesn't
 * belong to `userId`. ContactEvent rows cascade-delete (schema-level).
 */
export async function deleteContact(
  userId: number,
  contactId: number,
): Promise<boolean> {
  const contact = await db.contact.findFirst({
    where: { id: contactId, userId },
    select: { id: true },
  });
  if (!contact) return false;

  await db.contact.delete({ where: { id: contactId } });
  return true;
}

/**
 * Add a timeline event to a Contact. Tenant-scoped — verifies ownership before
 * creating the event. Throws if the contact doesn't belong to `userId`.
 */
export async function addContactEvent(
  userId: number,
  contactId: number,
  type: string,
  detail?: Record<string, unknown>,
  requestId?: string,
): Promise<void> {
  // Verify ownership before creating the event
  const contact = await db.contact.findFirst({
    where: { id: contactId, userId },
    select: { id: true },
  });
  if (!contact) {
    throw new Error(`Contact ${contactId} not found for user ${userId}.`);
  }

  await db.contactEvent.create({
    data: {
      contactId,
      type,
      detail: (detail ?? undefined) as any,
      requestId: requestId ?? undefined,
    },
  });
}

/**
 * Get the Contact's timeline (paginated). Tenant-scoped.
 */
export async function getContactTimeline(
  userId: number,
  contactId: number,
  opts: { limit?: number; offset?: number } = {},
): Promise<{ events: ContactEventRow[]; total: number }> {
  // First verify ownership
  const contact = await db.contact.findFirst({
    where: { id: contactId, userId },
    select: { id: true },
  });
  if (!contact) return { events: [], total: 0 };

  const limit = Math.min(100, Math.max(1, opts.limit ?? 20));
  const offset = Math.max(0, opts.offset ?? 0);

  const [events, total] = await Promise.all([
    db.contactEvent.findMany({
      where: { contactId },
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset,
    }),
    db.contactEvent.count({ where: { contactId } }),
  ]);

  return {
    events: events.map((e) => ({
      id: e.id,
      type: e.type,
      detail: e.detail,
      requestId: e.requestId,
      createdAt: e.createdAt,
    })),
    total,
  };
}

// ---- Helpers ----

function toContactWithEvents(contact: {
  id: number;
  userId: number;
  email: string;
  name: string | null;
  attributes: unknown;
  source: string;
  marketingStatus: string;
  marketingConsentSource: string | null;
  marketingConsentAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): ContactWithEvents {
  return {
    id: contact.id,
    userId: contact.userId,
    email: contact.email,
    name: contact.name,
    attributes: contact.attributes,
    source: contact.source,
    marketingStatus: contact.marketingStatus,
    marketingConsentSource: contact.marketingConsentSource,
    marketingConsentAt: contact.marketingConsentAt,
    createdAt: contact.createdAt,
    updatedAt: contact.updatedAt,
  };
}

// ---- Error class ----

export class ContactValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContactValidationError";
  }
}

/**
 * Truthful lost-update signal (audit item 5): thrown by updateContact when
 * the optimistic updatedAt CAS detects a concurrent writer between the read
 * and the write. Callers map it to 409 conflict (the client re-reads and
 * retries); the alternative — silently overwriting the concurrent write — is
 * exactly the lost update this guard exists to prevent.
 */
export class ContactConflictError extends Error {
  constructor() {
    super("Contact was modified concurrently. Re-read the contact and retry.");
    this.name = "ContactConflictError";
  }
}

// Re-export validation utilities for convenience
export { normalizeEmail, isValidEmail, validateAttributes, MAX_NAME_LENGTH, MAX_ATTRIBUTES_BYTES, CONTACT_SOURCES, CONTACT_SOURCES as SOURCES };
export type { ContactSource };
