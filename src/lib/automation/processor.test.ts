import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { randomUUID } from "crypto";
import { db } from "@/lib/db";
import { hashPassword } from "@/lib/auth/password";
import { createTemplate } from "@/lib/transactional-templates";
import { upsertContact, normalizeEmail } from "@/lib/contacts";
import {
  sendTransactionalEmail,
  getEmailProviderForService,
  MessagingValidationError,
  MessagingQuotaError,
  IdempotencyConflictError,
  type SendResult,
} from "@/lib/messaging";
import { processOtpVerifiedJob } from "@/lib/automation/processor";
import {
  upsertAutomationSetting,
  AUTOMATION_TYPE_OTP_VERIFIED_WELCOME,
} from "@/lib/automation/service";
import type { QueuedJob } from "@/lib/automation/queue";
import type { OtpVerifiedPayload } from "@/lib/automation/processor";

/**
 * Automation Processor — DB integration tests (Phase 5, sections 4, 7, 8,
 * 10, 11, 12, 13).
 *
 * This file is GATED — only runs when RUN_AUTOMATION_INTEGRATION=1 AND a
 * TEST_DATABASE_URL is supplied. Generic `bun run test` skips this file
 * silently. Mirrors the gate pattern of src/lib/messaging/service.test.ts
 * (RUN_MESSAGING_INTEGRATION).
 *
 * The Phase 4 messaging layer (sendTransactionalEmail + SmtpEmailProvider)
 * is MOCKED at the module level — we never make a real SMTP call. The
 * processor.ts internally constructs `new SmtpEmailProvider()`, but since
 * sendTransactionalEmail is mocked, the provider instance is never actually
 * used. SmtpEmailProvider is also mocked so its constructor (which would
 * otherwise call createMailTransport()) is a no-op.
 *
 * Coverage (per task spec):
 *
 * Contact sync (sections 7, 8):
 * - processOtpVerifiedJob on a user with no existing Contact → creates
 *   Contact with source="otp"
 * - processOtpVerifiedJob when Contact already exists → reuses it, does NOT
 *   overwrite name/attributes/marketingStatus/source
 * - processOtpVerifiedJob adds ContactEvent type="otp.verified" with
 *   detail.environment
 * - same job retried → ContactEvent NOT duplicated (idempotent via
 *   requestId = "otp_verified:<otpCodeId>")
 * - Contact normalization: email is lowercased/trimmed
 * - P2002 race on Contact creation → handled (fetches existing, no failure)
 *
 * Automation (sections 10, 11, 12):
 * - automation missing (no AutomationSetting) → job completes, no email sent
 * - automation disabled → job completes, no email sent
 * - automation enabled + compatible template → sendTransactionalEmail called
 *   once with correct variables (email + name if contact has name)
 * - automation enabled + incompatible template (requires vars not in
 *   [email,name]) → job marked FAILED (permanent), no email sent
 * - automation enabled + template deleted → job marked as failed
 * - automation enabled + cross-tenant template → setting.resolveConfig
 *   finds template not owned → compatible=false → job fails
 * - same job retried after successful send → sendTransactionalEmail returns
 *   replay=true → job completes, NO second send
 * - messaging failure (status=failed, errorCode=provider_error) → job
 *   RETRIED (transient)
 * - messaging failure (status=failed, errorCode=configuration_error) → job
 *   FAILED permanently
 * - messaging failure does NOT undo Contact sync or ContactEvent
 * - messaging quota exhaustion (MessagingQuotaError thrown) → job RETRIED
 *   (transient — resets next period)
 *
 * Error classification:
 * - isTransientError called correctly for various error types
 */

// ---- Mocks (hoisted by vitest before imports) -----------------------------
//
// Mock the Phase 4 messaging module so we never make a real SMTP call and
// the SmtpEmailProvider constructor is a no-op (avoids createMailTransport
// env-var lookups). Error classes (MessagingValidationError,
// MessagingQuotaError, IdempotencyConflictError) are preserved via
// `...real` so instanceof checks in processor.ts still work.
vi.mock("@/lib/messaging", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/messaging")>();
  return {
    ...real,
    sendTransactionalEmail: vi.fn(),
    SmtpEmailProvider: vi.fn(),
    getEmailProviderForService: vi.fn(() => ({ name: "smtp", capabilities: {}, send: vi.fn() })),
  };
});

// ---- Gate: skip silently when RUN_AUTOMATION_INTEGRATION is not set ------

const RUN = process.env.RUN_AUTOMATION_INTEGRATION === "1";

describe.skipIf(!RUN)("Automation Processor — DB integration", () => {
  let userA: number;
  let userB: number;
  let setupComplete = false;
  let otpCounter = 10_000;

  beforeAll(async () => {
    await db.$queryRaw`SELECT 1`;

    // Clean up any leftover test data from previous runs.
    await db.emailMessage.deleteMany({
      where: { user: { email: { contains: "proc-test-" } } },
    });
    await db.contactEvent.deleteMany({
      where: { contact: { user: { email: { contains: "proc-test-" } } } },
    });
    await db.contact.deleteMany({
      where: { user: { email: { contains: "proc-test-" } } },
    });
    await db.automationSetting.deleteMany({
      where: { user: { email: { contains: "proc-test-" } } },
    });
    await db.jobQueue.deleteMany({
      where: { user: { email: { contains: "proc-test-" } } },
    });
    await db.transactionalTemplateVersion.deleteMany({
      where: { template: { user: { email: { contains: "proc-test-" } } } },
    });
    await db.transactionalTemplate.deleteMany({
      where: { user: { email: { contains: "proc-test-" } } },
    });
    await db.user.deleteMany({
      where: { email: { contains: "proc-test-" } },
    });

    const a = await db.user.create({
      data: {
        email: "proc-test-a@nixify-test.com",
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true,
        plan: "PRO",
      },
    });
    userA = a.id;

    const b = await db.user.create({
      data: {
        email: "proc-test-b@nixify-test.com",
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true,
        plan: "PRO",
      },
    });
    userB = b.id;

    setupComplete = true;
  });

  beforeEach(async () => {
    if (!setupComplete) return;

    // Reset the messaging mock between tests.
    vi.mocked(sendTransactionalEmail).mockReset();

    // Clean tables between tests so dedupeKey hashes, Contact fixtures,
    // and AutomationSetting state don't bleed across tests.
    await db.emailMessage.deleteMany({
      where: { userId: { in: [userA, userB] } },
    });
    await db.contactEvent.deleteMany({
      where: { contact: { userId: { in: [userA, userB] } } },
    });
    await db.contact.deleteMany({
      where: { userId: { in: [userA, userB] } },
    });
    await db.automationSetting.deleteMany({
      where: { userId: { in: [userA, userB] } },
    });
    await db.jobQueue.deleteMany({
      where: { userId: { in: [userA, userB] } },
    });
    await db.transactionalTemplateVersion.deleteMany({
      where: { template: { userId: { in: [userA, userB] } } },
    });
    await db.transactionalTemplate.deleteMany({
      where: { userId: { in: [userA, userB] } },
    });
  });

  afterAll(async () => {
    if (!setupComplete) {
      await db.$disconnect();
      return;
    }
    await db.emailMessage.deleteMany({
      where: { userId: { in: [userA, userB] } },
    });
    await db.contactEvent.deleteMany({
      where: { contact: { userId: { in: [userA, userB] } } },
    });
    await db.contact.deleteMany({
      where: { userId: { in: [userA, userB] } },
    });
    await db.automationSetting.deleteMany({
      where: { userId: { in: [userA, userB] } },
    });
    await db.jobQueue.deleteMany({
      where: { userId: { in: [userA, userB] } },
    });
    await db.transactionalTemplateVersion.deleteMany({
      where: { template: { userId: { in: [userA, userB] } } },
    });
    await db.transactionalTemplate.deleteMany({
      where: { userId: { in: [userA, userB] } },
    });
    await db.user.deleteMany({ where: { id: { in: [userA, userB] } } });
    await db.$disconnect();
  });

  // ---- Helpers -----------------------------------------------------------

  /** Build a valid OtpVerifiedPayload. Each call uses a fresh otpCodeId. */
  function buildPayload(opts: {
    email: string;
    userId?: number;
    environment?: string | null;
    purpose?: string;
  }): OtpVerifiedPayload {
    otpCounter += 1;
    return {
      otpCodeId: otpCounter,
      userId: opts.userId ?? userA,
      email: opts.email,
      environment: opts.environment !== undefined ? opts.environment : "production",
      purpose: opts.purpose ?? "signup",
    };
  }

  /**
   * Insert a JobQueue row in 'processing' state matching what claimJobs would
   * have produced. The processor expects the job to already be in
   * 'processing' state when processOtpVerifiedJob is invoked.
   */
  async function makeProcessingJob(
    payload: OtpVerifiedPayload,
  ): Promise<{ row: Awaited<ReturnType<typeof db.jobQueue.create>>; queuedJob: QueuedJob }> {
    const row = await db.jobQueue.create({
      data: {
        jobId: randomUUID(),
        userId: payload.userId,
        type: "otp_verified",
        status: "processing",
        payload: payload as any,
        dedupeKey: `otp_verified:${payload.otpCodeId}`,
        attempts: 1,
        maxAttempts: 5,
        lockedAt: new Date(),
        lockedBy: "test-worker",
      },
    });
    return { row, queuedJob: row as unknown as QueuedJob };
  }

  /** Reset a completed/failed job back to 'processing' for retry-style tests. */
  async function resetToProcessing(jobId: number): Promise<void> {
    await db.jobQueue.update({
      where: { id: jobId },
      data: {
        status: "processing",
        completedAt: null,
        failedAt: null,
        lastError: null,
        lockedAt: new Date(),
        // CORRECTION (test harness): must match the lockedBy on the row
        // SNAPSHOT this test passes to the processor (queuedJob.lockedBy =
        // "test-worker"). Production claimJobs re-reads the row so its
        // lockedBy is always fresh; the harness must not invent a new one or
        // completeJob's (status=processing, lockedBy) CAS matches 0 rows and
        // the job would stay processing forever.
        lockedBy: "test-worker",
      },
    });
  }

  /** Default successful send result. */
  function sentResult(messageId: string = "msg-" + randomUUID()): SendResult {
    return { messageId, status: "sent", replay: false, created: true };
  }

  /**
   * H9 (deep audit): positively opt a contact into marketing BEFORE
   * processing. The welcome automation is marketing-class mail and the H9
   * consent gate refuses to send to contacts whose marketingStatus is not
   * "subscribed" — every send-path test must pre-subscribe (the gate itself
   * is covered by the dedicated H9 tests below). Returns the contact id so
   * tests can assert the PER-CONTACT welcome dedupe key.
   */
  async function subscribeContact(userId: number, email: string): Promise<number> {
    const normalized = normalizeEmail(email);
    const existing = await db.contact.findUnique({
      where: { userId_email: { userId, email: normalized } },
    });
    if (existing) {
      await db.contact.update({
        where: { userId_id: { userId, id: existing.id } },
        data: { marketingStatus: "subscribed" },
      });
      return existing.id;
    }
    // Mirror the processor's OTP-created contact EXACTLY (source="otp") so
    // tests keep asserting the processor-created semantics — the ONLY
    // difference is the positive marketing opt-in.
    const created = await db.contact.create({
      data: { userId, email: normalized, source: "otp", marketingStatus: "subscribed" },
    });
    return created.id;
  }

  /** Create a compatible template requiring only {{email}} or {{name}}. */
  async function createCompatibleTemplate(opts: {
    userId?: number;
    slug?: string;
    subject?: string;
    html?: string;
  } = {}): Promise<{ id: number; slug: string }> {
    const userId = opts.userId ?? userA;
    const slug = opts.slug ?? "welcome-" + randomUUID().slice(0, 8);
    const created = await createTemplate(userId, {
      name: "Welcome Email",
      slug,
      subject: opts.subject ?? "Hi {{email}}!",
      html: opts.html ?? "<p>Welcome {{email}}</p>",
    });
    return { id: created.template.id, slug };
  }

  // ---- Contact sync: section 7 ------------------------------------------

  it("processOtpVerifiedJob on a user with no existing Contact → creates Contact with source=otp", async () => {
    const payload = buildPayload({ email: "newcontact@example.com" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    const contact = await db.contact.findUnique({
      where: { userId_email: { userId: userA, email: "newcontact@example.com" } },
    });
    expect(contact).not.toBeNull();
    expect(contact!.source).toBe("otp");
    expect(contact!.email).toBe("newcontact@example.com");
    expect(contact!.name).toBeNull();
    expect(contact!.marketingStatus).toBe("unknown"); // default

    // Job completes (no automation setting → no email).
    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("completed");
  });

  it("processOtpVerifiedJob when Contact already exists → reuses it, does NOT overwrite name/attributes/marketingStatus/source", async () => {
    const email = "existing@example.com";
    // Pre-create a Contact with rich fields via the contacts service.
    await upsertContact(userA, {
      email,
      name: "Alice Original",
      attributes: { plan: "pro", signup_date: "2026-01-01" },
    });
    // Manually upgrade marketingStatus (the service default is "unknown").
    await db.contact.update({
      where: { userId_email: { userId: userA, email } },
      data: {
        marketingStatus: "subscribed",
        marketingConsentSource: "dashboard",
        marketingConsentAt: new Date(),
      },
    });

    const before = await db.contact.findUnique({
      where: { userId_email: { userId: userA, email } },
    });
    expect(before!.source).toBe("api");
    expect(before!.marketingStatus).toBe("subscribed");

    const payload = buildPayload({ email });
    const { queuedJob } = await makeProcessingJob(payload);
    await processOtpVerifiedJob(queuedJob);

    const after = await db.contact.findUnique({
      where: { userId_email: { userId: userA, email } },
    });
    expect(after!.id).toBe(before!.id);
    expect(after!.name).toBe("Alice Original"); // preserved
    expect(after!.source).toBe("api"); // NOT overwritten with "otp"
    expect(after!.marketingStatus).toBe("subscribed"); // preserved
    expect(after!.marketingConsentSource).toBe("dashboard"); // preserved
    expect(after!.attributes).toEqual({
      plan: "pro",
      signup_date: "2026-01-01",
    }); // preserved
  });

  it("processOtpVerifiedJob adds ContactEvent type=otp.verified with detail.environment", async () => {
    const email = "event@example.com";
    const payload = buildPayload({ email, environment: "production" });
    const { queuedJob } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    const contact = await db.contact.findUnique({
      where: { userId_email: { userId: userA, email } },
    });
    expect(contact).not.toBeNull();

    const events = await db.contactEvent.findMany({
      where: { contactId: contact!.id, type: "otp.verified" },
    });
    expect(events.length).toBe(1);
    const detail = events[0].detail as Record<string, unknown>;
    expect(detail.environment).toBe("production");
    expect(events[0].requestId).toBe(`otp_verified:${payload.otpCodeId}`);
  });

  it("processOtpVerifiedJob adds ContactEvent with detail.environment=null when environment is null", async () => {
    const email = "event-null@example.com";
    const payload = buildPayload({ email, environment: null });
    const { queuedJob } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    const contact = await db.contact.findUnique({
      where: { userId_email: { userId: userA, email } },
    });
    const events = await db.contactEvent.findMany({
      where: { contactId: contact!.id, type: "otp.verified" },
    });
    expect(events.length).toBe(1);
    const detail = events[0].detail as Record<string, unknown> | null;
    // The processor passes { environment: null } — JSON persists as null.
    expect(detail).not.toBeNull();
    expect((detail as Record<string, unknown>).environment).toBeNull();
  });

  it("same job retried → ContactEvent NOT duplicated (idempotent via requestId = otp_verified:<otpCodeId>)", async () => {
    const email = "idem-event@example.com";
    const payload = buildPayload({ email });
    const { queuedJob, row } = await makeProcessingJob(payload);

    // First processing run.
    await processOtpVerifiedJob(queuedJob);
    // Reset the job (simulating a retry — e.g. transient failure recovery).
    await resetToProcessing(row.id);
    // Second processing run with the same otpCodeId. In production the worker
    // always processes the job it FRESHLY claimed (claimJobs returns the
    // current row incl. its new lockedBy) — so re-read the job after the
    // reset instead of reusing the stale pre-reset object.
    const freshJob = (await db.jobQueue.findUniqueOrThrow({
      where: { id: row.id },
    })) as unknown as QueuedJob;
    await processOtpVerifiedJob(freshJob);

    const contact = await db.contact.findUnique({
      where: { userId_email: { userId: userA, email } },
    });
    expect(contact).not.toBeNull();

    // Exactly ONE otp.verified event — the second run was a no-op for events.
    const events = await db.contactEvent.findMany({
      where: { contactId: contact!.id, type: "otp.verified" },
    });
    expect(events.length).toBe(1);
  });

  it("Contact normalization: email is lowercased and trimmed", async () => {
    const email = "  MixedCase@Example.COM  ";
    const payload = buildPayload({ email });
    const { queuedJob } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    const contact = await db.contact.findUnique({
      where: {
        userId_email: {
          userId: userA,
          email: "mixedcase@example.com",
        },
      },
    });
    expect(contact).not.toBeNull();
    expect(contact!.email).toBe("mixedcase@example.com");
  });

  it("P2002 race on Contact creation → handled (fetches existing, no failure)", async () => {
    // Two jobs for the same email processed concurrently → second hits P2002
    // on Contact.create. The processor must handle this gracefully (fetch
    // the existing Contact and continue) rather than failing the job.
    const email = "race@example.com";
    const payload1 = buildPayload({ email });
    const payload2 = buildPayload({ email });
    const job1 = await makeProcessingJob(payload1);
    const job2 = await makeProcessingJob(payload2);

    await Promise.all([
      processOtpVerifiedJob(job1.queuedJob),
      processOtpVerifiedJob(job2.queuedJob),
    ]);

    // Exactly ONE Contact exists (the race was handled).
    const contacts = await db.contact.findMany({
      where: { userId: userA, email },
    });
    expect(contacts.length).toBe(1);

    // Both jobs completed successfully (no automation setting → no email).
    const fresh1 = await db.jobQueue.findUnique({ where: { id: job1.row.id } });
    const fresh2 = await db.jobQueue.findUnique({ where: { id: job2.row.id } });
    expect(fresh1!.status).toBe("completed");
    expect(fresh2!.status).toBe("completed");
  });

  // ---- Automation: sections 10, 11, 12 ----------------------------------

  it("automation missing (no AutomationSetting) → job completes successfully, no email sent", async () => {
    // No AutomationSetting created for userA.
    const payload = buildPayload({ email: "noauto@example.com" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    expect(vi.mocked(sendTransactionalEmail)).not.toHaveBeenCalled();
    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("completed");
    expect(fresh!.completedAt).toBeInstanceOf(Date);
  });

  it("automation disabled (enabled=false) → job completes successfully, no email sent", async () => {
    const tmpl = await createCompatibleTemplate({ slug: "auto-disabled-tmpl" });
    await upsertAutomationSetting(userA, {
      enabled: false,
      templateId: tmpl.id,
    });

    const payload = buildPayload({ email: "disabled@example.com" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    expect(vi.mocked(sendTransactionalEmail)).not.toHaveBeenCalled();
    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("completed");
  });

  it("automation enabled + compatible template → sendTransactionalEmail called once with correct variables (email + empty name for a nameless contact)", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "compat-email-only",
      subject: "Welcome {{email}}",
      html: "<p>Hi {{email}}</p>",
    });
    await upsertAutomationSetting(userA, {
      enabled: true,
      templateId: tmpl.id,
    });

    vi.mocked(sendTransactionalEmail).mockResolvedValue(sentResult());

    const email = "welcome@example.com";
    // H9: the welcome is marketing-class mail — the send path requires the
    // contact to be positively opted in (the gate itself is covered by the
    // dedicated H9 tests below).
    const contactId = await subscribeContact(userA, email);
    const payload = buildPayload({ email, environment: "production" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    expect(vi.mocked(sendTransactionalEmail)).toHaveBeenCalledTimes(1);
    const call = vi.mocked(sendTransactionalEmail).mock.calls[0][0];
    expect(call.userId).toBe(userA);
    expect(call.to).toBe(email);
    expect(call.templateSlug).toBe(tmpl.slug);
    // CORRECTION (Re-audit A8b — value-based compatibility): the old
    // assertion `toEqual({ email })` pinned the DEFECT — the processor
    // omitted `name` for a nameless contact (variable-LIST-based
    // compatibility), so a {{name}} template permanently failed nameless
    // contacts with missing_template_variables. Compatibility is now
    // VALUE-based: `name` is ALWAYS provided (empty string when the contact
    // has none) and the renderer's key-presence check renders it as an empty
    // value instead of failing.
    expect(call.variables).toEqual({ email, name: "" });
    expect(call.source).toBe("api_v1");
    expect(call.environment).toBe("production");
    // H9 contract: per-CONTACT idempotency key (one welcome per contact),
    // marketing class, with a per-recipient unsubscribe mechanism.
    expect(call.idempotencyKey).toBe(
      `automation:welcome:contact:${contactId}`,
    );
    expect(call.mailClass).toBe("marketing");
    expect(call.marketingUnsubscribeUrl).toBeTruthy();
    expect(call.marketingUnsubscribeToken).toBeTruthy();

    // Job completed after a successful send.
    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("completed");
  });

  it("automation enabled + contact has name → variables include both email and name", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "compat-named",
      subject: "Hi {{name}}!",
      html: "<p>Welcome {{name}}</p>",
    });
    await upsertAutomationSetting(userA, {
      enabled: true,
      templateId: tmpl.id,
    });

    vi.mocked(sendTransactionalEmail).mockResolvedValue(sentResult());

    const email = "named@example.com";
    // Pre-create a Contact with a name (the processor should pick this up
    // and include it in the variables).
    await upsertContact(userA, { email, name: "Bob Builder" });
    // H9: the send path requires positive marketing consent.
    await subscribeContact(userA, email);

    const payload = buildPayload({ email });
    const { queuedJob } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    expect(vi.mocked(sendTransactionalEmail)).toHaveBeenCalledTimes(1);
    const call = vi.mocked(sendTransactionalEmail).mock.calls[0][0];
    expect(call.variables).toEqual({ email, name: "Bob Builder" });
  });

  it("automation enabled + incompatible template (requires {{order_id}}) → job FAILED, no email sent", async () => {
    // Template requires a variable NOT in built-in [email, name].
    const created = await createTemplate(userA, {
      name: "Incompatible",
      slug: "incompat-" + randomUUID().slice(0, 8),
      subject: "Order {{order_id}}",
      html: "<p>Order #{{order_id}}</p>",
    });
    await upsertAutomationSetting(userA, {
      enabled: true,
      templateId: created.template.id,
    });

    const payload = buildPayload({ email: "incompat@example.com" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    expect(vi.mocked(sendTransactionalEmail)).not.toHaveBeenCalled();
    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("failed");
    expect(fresh!.failedAt).toBeInstanceOf(Date);
    expect(fresh!.lastError).toContain("automation_incompatible");
    // The safe classification is "automation_incompatible" — specific variable
    // names are NOT persisted (they could leak template structure).
    expect(fresh!.lastError).toContain("automation_incompatible");
  });

  it("automation enabled + template deleted → job marked as failed", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "will-delete-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, {
      enabled: true,
      templateId: tmpl.id,
    });

    // Delete the template. The schema's onDelete:SetNull cascade will null
    // out AutomationSetting.templateId. The processor then sees
    // setting.templateId === null and fails the job with "no template
    // configured".
    await db.transactionalTemplate.delete({ where: { id: tmpl.id } });

    const payload = buildPayload({ email: "deleted@example.com" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    expect(vi.mocked(sendTransactionalEmail)).not.toHaveBeenCalled();
    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("failed");
    expect(fresh!.lastError).toContain("no template configured");
  });

  it("automation enabled + cross-tenant template → setting.resolveConfig finds template not owned → compatible=false → job fails", async () => {
    // Create a template owned by userB.
    const tmpl = await createCompatibleTemplate({
      userId: userB,
      slug: "b-private-" + randomUUID().slice(0, 8),
    });

    // Manually insert an AutomationSetting for userA pointing to userB's
    // template (bypass upsertAutomationSetting's tenant validation).
    await db.automationSetting.create({
      data: {
        userId: userA,
        type: AUTOMATION_TYPE_OTP_VERIFIED_WELCOME,
        enabled: true,
        templateId: tmpl.id,
      },
    });

    const payload = buildPayload({ email: "cross-tenant@example.com" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    // resolveConfig calls getTemplate(userA, userB's templateId) → null
    // (cross-tenant) → compatible=false → failJob.
    expect(vi.mocked(sendTransactionalEmail)).not.toHaveBeenCalled();
    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("failed");
  });

  it("automation enabled + no template configured (templateId=null) → job failed", async () => {
    // Enabled but templateId is null.
    await upsertAutomationSetting(userA, {
      enabled: true,
      templateId: null,
    });

    const payload = buildPayload({ email: "notmpl@example.com" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    expect(vi.mocked(sendTransactionalEmail)).not.toHaveBeenCalled();
    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("failed");
    expect(fresh!.lastError).toContain("no template configured");
  });

  // ---- Messaging idempotency on retry -----------------------------------

  it("same job retried after a successful send → replay=true → job completes, NO second send", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "replay-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, {
      enabled: true,
      templateId: tmpl.id,
    });

    const messageId = "msg-replay-" + randomUUID();
    // First call: real send. Second call: Phase 4 idempotency replay.
    vi.mocked(sendTransactionalEmail)
      .mockResolvedValueOnce({
        messageId,
        status: "sent",
        replay: false,
        created: true,
      })
      .mockResolvedValueOnce({
        messageId,
        status: "sent",
        replay: true,
        created: false,
      });

    const email = "replay@example.com";
    // H9: the welcome send path requires positive marketing consent.
    const contactId = await subscribeContact(userA, email);
    const payload = buildPayload({ email });
    const { queuedJob, row } = await makeProcessingJob(payload);

    // First processing — real send + complete.
    await processOtpVerifiedJob(queuedJob);
    const after1 = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(after1!.status).toBe("completed");

    // Simulate retry: reset job back to processing.
    await resetToProcessing(row.id);

    // Second processing — replay (no new send, no quota consumption). In
    // production the worker always processes the job it FRESHLY claimed
    // (claimJobs returns the current row incl. its new lockedBy) — so re-read
    // the job after the reset instead of reusing the stale pre-reset object.
    const freshJob = (await db.jobQueue.findUniqueOrThrow({
      where: { id: row.id },
    })) as unknown as QueuedJob;
    await processOtpVerifiedJob(freshJob);

    // Exactly 2 calls to sendTransactionalEmail — one per job invocation.
    expect(vi.mocked(sendTransactionalEmail)).toHaveBeenCalledTimes(2);

    // Both calls used the SAME deterministic idempotency key (derived from
    // otpCodeId) — that's how Phase 4 knows it's a replay.
    const key1 = vi.mocked(sendTransactionalEmail).mock.calls[0][0].idempotencyKey;
    const key2 = vi.mocked(sendTransactionalEmail).mock.calls[1][0].idempotencyKey;
    expect(key1).toBe(key2);
    // H9: the key is bound to the CONTACT (not the otpCodeId) — retries and
    // repeated purposes all resolve to the same per-contact welcome claim.
    expect(key1).toBe(`automation:welcome:contact:${contactId}`);

    // Job is completed after the replay.
    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("completed");
  });

  // ---- Messaging failure handling ---------------------------------------

  it("STRICT-RECHECK ITEM 21: ambiguous provider_error (mid-session failure) → job FAILED (the old retry was a fake)", async () => {
    // CORRECTED TEST (the assertion changed because the OLD contract was the
    // defect): provider_error is the AMBIGUOUS bucket (mid-session socket
    // death — the mail may have been delivered). The old code retried the
    // job, but the job retry hit the messaging idempotency row and REPLAYED
    // the failure without ever re-sending — a fake retry loop that burned
    // job attempts while silently dropping the welcome email. Now: the
    // messaging layer never re-sends an ambiguous failure, so the job fails
    // fast with the safe classification.
    const tmpl = await createCompatibleTemplate({
      slug: "provider-fail-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, {
      enabled: true,
      templateId: tmpl.id,
    });

    vi.mocked(sendTransactionalEmail).mockResolvedValue({
      messageId: "msg-fail-provider",
      status: "failed",
      replay: false,
      created: true,
      errorCode: "provider_error",
      errorMessage: "Email provider delivery failed.",
    });

    // H9: the send path requires positive marketing consent.
    await subscribeContact(userA, "providerfail@example.com");

    const payload = buildPayload({ email: "providerfail@example.com" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("failed"); // ambiguous — never auto re-sent
    expect(fresh!.lastError).toContain("provider_error");
  });

  it("STRICT-RECHECK ITEM 21: provably-not-sent provider_retryable → job RETRIED (and the messaging layer genuinely re-sends)", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "retryable-fail-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, {
      enabled: true,
      templateId: tmpl.id,
    });

    vi.mocked(sendTransactionalEmail).mockResolvedValue({
      messageId: "msg-fail-retryable",
      status: "failed",
      replay: false,
      created: true,
      errorCode: "provider_retryable",
      errorMessage: "Email provider delivery failed.",
    });

    // H9: the send path requires positive marketing consent.
    await subscribeContact(userA, "retryablefail@example.com");

    const payload = buildPayload({ email: "retryablefail@example.com" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("pending"); // retried with backoff
    expect(fresh!.availableAt.getTime()).toBeGreaterThan(Date.now()); // backoff applied
    expect(fresh!.lockedAt).toBeNull();
    expect(fresh!.lockedBy).toBeNull();
    expect(fresh!.lastError).toContain("provider_retryable");
    expect(fresh!.failedAt).toBeNull();
  });

  it("STRICT-RECHECK ITEM 21: a REPLAY of a FAILED outcome must NOT complete the job (the old code did — welcome silently lost)", async () => {
    // This is the core welcome-re-send defect: messaging returned
    // {status:"failed", replay:true} (e.g. attempts exhausted, or a concurrent
    // retryer won the re-claim) and the old processor treated ANY replay as
    // success → completeJob → the welcome email was silently dropped. Now a
    // failed outcome drives retry/fail regardless of the replay flag.
    const tmpl = await createCompatibleTemplate({
      slug: "replay-fail-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, {
      enabled: true,
      templateId: tmpl.id,
    });

    vi.mocked(sendTransactionalEmail).mockResolvedValue({
      messageId: "msg-replay-fail",
      status: "failed",
      replay: true,
      created: false,
      errorCode: "provider_retryable",
      errorMessage: "Email provider delivery failed.",
    });

    // H9: the send path requires positive marketing consent.
    await subscribeContact(userA, "replayfail@example.com");

    const payload = buildPayload({ email: "replayfail@example.com" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("pending"); // NOT completed — retry/fail path
    expect(fresh!.failedAt).toBeNull();
    // replay+pending (owned elsewhere) still completes — same file, new test:
  });

  it("STRICT-RECHECK ITEM 21: a REPLAY of a PENDING claim still completes the job (the row owns the outcome)", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "replay-pending-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, {
      enabled: true,
      templateId: tmpl.id,
    });

    vi.mocked(sendTransactionalEmail).mockResolvedValue({
      messageId: "msg-replay-pending",
      status: "pending",
      replay: true,
      created: false,
    } as any);

    // H9: the send path requires positive marketing consent.
    await subscribeContact(userA, "replaypending@example.com");

    const payload = buildPayload({ email: "replaypending@example.com" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("completed");
  });

  // ---- Re-audit M1: the 6c.1 pending short-circuit is STALENESS-GATED ----
  // A pending welcome claim is only "owned by an in-flight attempt" while it
  // is FRESH. A crash between the messaging claim and the provider call used
  // to wedge the welcome forever: every retry saw `pending`, completed
  // without a send, and the messaging layer's bounded stale-pending adoption
  // was unreachable (quota unit leaked, welcome permanently lost).

  it("re-audit M1: a FRESH pending welcome claim still completes the job WITHOUT a send (in-flight owner wins)", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "m1-fresh-pending-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, { enabled: true, templateId: tmpl.id });

    const email = "m1-fresh@example.com";
    const contactId = await subscribeContact(userA, email);
    const { hashIdempotencyKey } = await import("@/lib/messaging/idempotency");
    // The in-flight attempt's pending claim (fresh updatedAt).
    await db.emailMessage.create({
      data: {
        userId: userA,
        templateId: tmpl.id,
        toEmail: email,
        subject: "Hi!",
        status: "pending",
        attempts: 1,
        source: "api_v1",
        environment: "production",
        idempotencyKeyHash: hashIdempotencyKey(`automation:welcome:contact:${contactId}`),
      },
    });

    vi.mocked(sendTransactionalEmail).mockClear();
    const payload = buildPayload({ email });
    const { queuedJob, row } = await makeProcessingJob(payload);
    await processOtpVerifiedJob(queuedJob);

    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("completed"); // in-flight owner wins
    expect(vi.mocked(sendTransactionalEmail)).not.toHaveBeenCalled(); // no send
    expect(
      await db.emailMessage.count({
        where: { userId: userA, idempotencyKeyHash: hashIdempotencyKey(`automation:welcome:contact:${contactId}`) },
      }),
    ).toBe(1); // no duplicate claim
  });

  it("re-audit M1: a STALE pending welcome claim falls through → the messaging layer recovers the send (no more lost welcome)", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "m1-stale-pending-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, { enabled: true, templateId: tmpl.id });

    const email = "m1-stale@example.com";
    const contactId = await subscribeContact(userA, email);
    const { hashIdempotencyKey } = await import("@/lib/messaging/idempotency");
    const { PENDING_TAKEOVER_MS } = await import("@/lib/messaging/service");
    // A pending claim abandoned by a crashed worker (updatedAt beyond the
    // takeover window).
    await db.emailMessage.create({
      data: {
        userId: userA,
        templateId: tmpl.id,
        toEmail: email,
        subject: "Hi!",
        status: "pending",
        attempts: 1,
        source: "api_v1",
        environment: "production",
        idempotencyKeyHash: hashIdempotencyKey(`automation:welcome:contact:${contactId}`),
        updatedAt: new Date(Date.now() - PENDING_TAKEOVER_MS - 60_000),
      },
    });

    vi.mocked(sendTransactionalEmail).mockResolvedValue(sentResult("msg-m1-recovered"));
    const payload = buildPayload({ email });
    const { queuedJob, row } = await makeProcessingJob(payload);
    await processOtpVerifiedJob(queuedJob);

    // The processor handed the recovery to the messaging layer (same
    // per-contact key, marketing class) instead of silently completing.
    expect(vi.mocked(sendTransactionalEmail)).toHaveBeenCalledTimes(1);
    const call = vi.mocked(sendTransactionalEmail).mock.calls[0][0];
    expect(call.idempotencyKey).toBe(`automation:welcome:contact:${contactId}`);
    expect(call.mailClass).toBe("marketing");
    expect(call.to).toBe(email);

    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("completed");
    expect(
      await db.emailMessage.count({
        where: { userId: userA, idempotencyKeyHash: hashIdempotencyKey(`automation:welcome:contact:${contactId}`) },
      }),
    ).toBe(1); // adoption recovers the SAME row — never a duplicate claim
  });

  it("messaging failure (status=failed, errorCode=configuration_error) → job FAILED permanently", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "config-fail-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, {
      enabled: true,
      templateId: tmpl.id,
    });

    vi.mocked(sendTransactionalEmail).mockResolvedValue({
      messageId: "msg-fail-config",
      status: "failed",
      replay: false,
      created: true,
      errorCode: "configuration_error",
      errorMessage: "Email provider configuration error.",
    });

    // H9: the send path requires positive marketing consent.
    await subscribeContact(userA, "configfail@example.com");

    const payload = buildPayload({ email: "configfail@example.com" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("failed");
    expect(fresh!.failedAt).toBeInstanceOf(Date);
    expect(fresh!.lastError).toContain("configuration_error");
  });

  it("messaging failure (status=rejected, errorCode=quota_exhausted) → job RETRIED (transient)", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "quota-fail-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, {
      enabled: true,
      templateId: tmpl.id,
    });

    // The service returns status="rejected" + errorCode="quota_exhausted"
    // when the messaging service persists a quota-denied row. The processor
    // classifies quota_exhausted as transient → retryJob.
    vi.mocked(sendTransactionalEmail).mockResolvedValue({
      messageId: "msg-quota",
      status: "rejected",
      replay: false,
      created: true,
      errorCode: "quota_exhausted",
      errorMessage: "Quota exhausted.",
    });

    // H9: the send path requires positive marketing consent.
    await subscribeContact(userA, "quotafail@example.com");

    const payload = buildPayload({ email: "quotafail@example.com" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("pending"); // retried
    expect(fresh!.lastError).toContain("quota_exhausted");
  });

  it("messaging failure does NOT undo Contact sync or ContactEvent (they remain)", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "no-undo-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, {
      enabled: true,
      templateId: tmpl.id,
    });

    vi.mocked(sendTransactionalEmail).mockResolvedValue({
      messageId: "msg-fail-no-undo",
      status: "failed",
      replay: false,
      created: true,
      errorCode: "provider_error",
      errorMessage: "Email provider delivery failed.",
    });

    const email = "noundo@example.com";
    // H9: the send path requires positive marketing consent.
    await subscribeContact(userA, email);
    const payload = buildPayload({ email });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    // Contact still exists (was created BEFORE the messaging failure).
    const contact = await db.contact.findUnique({
      where: { userId_email: { userId: userA, email } },
    });
    expect(contact).not.toBeNull();
    expect(contact!.source).toBe("otp");

    // ContactEvent("otp.verified") still exists — not rolled back.
    const events = await db.contactEvent.findMany({
      where: { contactId: contact!.id, type: "otp.verified" },
    });
    expect(events.length).toBe(1);

    // Job is terminally FAILED — provider_error is the AMBIGUOUS bucket
    // (mid-session socket death: the mail MAY have been delivered), so it is
    // NEVER auto-retried (STRICT-RECHECK ITEM 21/22; the transient codes that
    // DO retry are covered by the sibling test below and by
    // processor-error.test.ts "send returns failed + provider_error →
    // failJob (ambiguous — the old retry was a fake)").
    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("failed");
    expect(fresh!.failedAt).not.toBeNull();
    expect(fresh!.completedAt).toBeNull();
  });

  it("TRANSIENT messaging failure (provider_retryable — provably not sent) → job RETRIED (pending)", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "transient-retry-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, {
      enabled: true,
      templateId: tmpl.id,
    });

    vi.mocked(sendTransactionalEmail).mockResolvedValue({
      messageId: "msg-transient-retry",
      status: "failed",
      replay: false,
      created: true,
      errorCode: "provider_retryable",
      errorMessage: "Email provider delivery failed.",
    });

    const email = "transient-retry@example.com";
    // H9: the send path requires positive marketing consent.
    await subscribeContact(userA, email);
    const payload = buildPayload({ email });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    // Same permanence contract: contact + event survive the failure.
    const contact = await db.contact.findUnique({
      where: { userId_email: { userId: userA, email } },
    });
    expect(contact).not.toBeNull();
    expect(
      await db.contactEvent.count({ where: { contactId: contact!.id, type: "otp.verified" } }),
    ).toBe(1);

    // Provably-not-sent → retried with backoff, NOT completed, NOT failed.
    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("pending");
    expect(fresh!.failedAt).toBeNull();
    expect(fresh!.completedAt).toBeNull();
  });

  it("messaging quota exhaustion (MessagingQuotaError thrown) → job RETRIED (transient — resets next period)", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "quota-thrown-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, {
      enabled: true,
      templateId: tmpl.id,
    });

    // The messaging service THROWS MessagingQuotaError (not returns) when
    // checkUsage denies. The processor catches it and routes to retryJob.
    vi.mocked(sendTransactionalEmail).mockRejectedValue(
      new MessagingQuotaError("quota_exhausted", "MESSAGING_EMAILS quota exhausted."),
    );

    // H9: the send path requires positive marketing consent.
    await subscribeContact(userA, "quota-thrown@example.com");

    const payload = buildPayload({ email: "quota-thrown@example.com" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("pending"); // retried
    expect(fresh!.lastError).toContain("quota_exhausted");
    expect(fresh!.lastError).toContain("quota_exhausted");
    expect(fresh!.failedAt).toBeNull();
  });

  // ---- Re-audit A8a — END-TO-END: quota-rejected welcome genuinely re-sends -

  it("A8a END-TO-END (real messaging pipeline): welcome rejected for quota → later retry re-claims the rejected row and the welcome SENDS (no permanent loss)", async () => {
    // FAIL-OLD: the old re-claim SQL re-claimed only status='failed' rows, and
    // replays carried no errorCode — a quota-rejected welcome replayed its
    // rejection forever and the processor misfiled it as provider_error →
    // failJob permanently. The welcome was lost even after quota recovered.
    const tmpl = await createCompatibleTemplate({
      slug: "a8a-quota-e2e-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, { enabled: true, templateId: tmpl.id });
    const email = "a8a-quota-e2e@example.com";
    await subscribeContact(userA, email);

    // Swap in the REAL messaging pipeline (this file normally mocks it) with
    // a provider that accepts every send.
    const realMessaging = await vi.importActual<typeof import("@/lib/messaging")>("@/lib/messaging");
    const e2eProvider = {
      name: "e2e-fake",
      capabilities: { providerMessageId: true, customHeaders: true, deliveryWebhooks: false, bounceEvents: false, complaintEvents: false },
      send: async () => ({
        provider: "e2e-fake",
        messageId: "e2e-a8a-1",
        accepted: true,
        responseClassification: "accepted" as const,
      }),
    };
    vi.mocked(getEmailProviderForService).mockReturnValue(e2eProvider as never);
    vi.mocked(sendTransactionalEmail).mockImplementation(
      realMessaging.sendTransactionalEmail as never,
    );

    // Marketing-class sends fail closed without a configured postal address.
    const postalBackup = process.env.MARKETING_POSTAL_ADDRESS;
    process.env.MARKETING_POSTAL_ADDRESS = "Nixify Test HQ, 123 Test St, Tehran, Iran";
    try {
      const { FEATURE_KEYS } = await import("@/lib/entitlements/config");
      const { FEATURE_LIMITS } = await import("@/lib/entitlements/config");
      const quota = FEATURE_LIMITS[FEATURE_KEYS.MESSAGING_EMAILS].PRO.quota as number;
      const now = new Date();
      const periodStart = new Date(now.getFullYear(), now.getMonth(), 1);
      // Exhaust the MESSAGING_EMAILS quota for this billing period.
      await db.usageTracking.upsert({
        where: {
          userId_featureKey_periodStart: { userId: userA, featureKey: FEATURE_KEYS.MESSAGING_EMAILS, periodStart },
        },
        create: {
          userId: userA,
          featureKey: FEATURE_KEYS.MESSAGING_EMAILS,
          periodStart,
          // periodEnd is NOT NULL in the schema (end of the billing month).
          periodEnd: new Date(now.getFullYear(), now.getMonth() + 1, 1),
          count: quota,
        },
        update: { count: quota },
      });

      const payload = buildPayload({ email });
      const { queuedJob, row } = await makeProcessingJob(payload);

      // Round 1: the real service marks the welcome row rejected/quota_exhausted
      // and throws MessagingQuotaError → the processor retries the job.
      await processOtpVerifiedJob(queuedJob);
      const afterRound1 = await db.jobQueue.findUniqueOrThrow({ where: { id: row.id } });
      expect(afterRound1.status).toBe("pending"); // retried — NOT failed
      const welcomeKeyHash = realMessaging.hashIdempotencyKey(
        `automation:welcome:contact:${(await db.contact.findFirstOrThrow({ where: { userId: userA, email } })).id}`,
      );
      const welcomeRow = await db.emailMessage.findFirstOrThrow({
        where: { userId: userA, idempotencyKeyHash: welcomeKeyHash },
      });
      expect(welcomeRow.status).toBe("rejected"); // the quota gate was truthful
      expect(welcomeRow.errorCode).toBe("quota_exhausted");

      // Quota "resets" (the billing window rolls / plan upgraded).
      await db.usageTracking.updateMany({
        where: { userId: userA, featureKey: FEATURE_KEYS.MESSAGING_EMAILS },
        data: { count: 0 },
      });

      // Round 2: the retried job re-processes — the real service RE-CLAIMS the
      // rejected row (A8a) and the welcome GENUINELY sends.
      await resetToProcessing(row.id);
      await processOtpVerifiedJob(queuedJob);

      const afterRound2 = await db.jobQueue.findUniqueOrThrow({ where: { id: row.id } });
      expect(afterRound2.status).toBe("completed"); // the welcome was NOT lost

      const finalRow = await db.emailMessage.findFirst({
        where: { userId: userA, idempotencyKeyHash: welcomeKeyHash },
      });
      expect(finalRow).not.toBeNull();
      expect(finalRow!.status).toBe("sent"); // genuinely delivered this time
      expect(finalRow!.errorCode).toBeNull();

      // No duplicate row: the SAME message identity was resumed.
      expect(await db.emailMessage.count({
        where: { userId: userA, idempotencyKeyHash: finalRow!.idempotencyKeyHash },
      })).toBe(1);
    } finally {
      process.env.MARKETING_POSTAL_ADDRESS = postalBackup;
      vi.mocked(sendTransactionalEmail).mockReset();
      vi.mocked(getEmailProviderForService).mockClear();
    }
  });

  // ---- Re-audit A8c — CAPPED STALE-PENDING WELCOME IS NOT A SILENT LOSS -----

  it("A8c: a capped stale-pending row replayed as `pending` does NOT complete the job (truthful failure, no silent welcome loss)", async () => {
    // FAIL-OLD: the old processor treated ANY replay+pending outcome as
    // completion — including the messaging layer's CAP-REFUSAL replay (stale
    // pending row, attempts exhausted, adoption CAS refused). The job
    // "completed" without a send and the welcome was lost forever.
    const tmpl = await createCompatibleTemplate({
      slug: "a8c-capped-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, { enabled: true, templateId: tmpl.id });
    const email = "a8c-capped@example.com";
    const contactId = await subscribeContact(userA, email);

    const idem = await import("@/lib/messaging/idempotency");
    const { PENDING_TAKEOVER_MS } = await import("@/lib/messaging/service");
    const welcomeKey = `automation:welcome:contact:${contactId}`;
    // A capped stale-pending welcome row (attempts exhausted — the adoption
    // CAS refuses; the messaging layer replays the pending state).
    await db.emailMessage.create({
      data: {
        userId: userA,
        templateId: tmpl.id,
        toEmail: email,
        subject: "s",
        status: "pending",
        attempts: 5, // MAX_SEND_ATTEMPTS — adoption cap exhausted
        source: "api_v1",
        environment: "production",
        idempotencyKeyHash: idem.hashIdempotencyKey(welcomeKey),
        requestFingerprint: idem.computeRequestFingerprint({
          to: email,
          templateSlug: tmpl.slug,
          variables: { email },
          environment: "production",
          mailClass: "marketing",
          source: "api_v1",
        }),
        updatedAt: new Date(Date.now() - PENDING_TAKEOVER_MS - 60 * 1000), // stale
      },
    });

    // The messaging layer (mocked at the boundary) returns the cap-refusal
    // replay EXACTLY as the real one does: the SAME row identity, still
    // pending, no send.
    const cappedRow = await db.emailMessage.findFirstOrThrow({
      where: { userId: userA, idempotencyKeyHash: idem.hashIdempotencyKey(welcomeKey) },
    });
    vi.mocked(sendTransactionalEmail).mockResolvedValue({
      messageId: cappedRow.messageId,
      status: "pending",
      replay: true,
      created: false,
    });

    const payload = buildPayload({ email });
    const { queuedJob, row } = await makeProcessingJob(payload);
    await processOtpVerifiedJob(queuedJob);

    const fresh = await db.jobQueue.findUniqueOrThrow({ where: { id: row.id } });
    // Truthful outcome: the job FAILS (operator intervention), never pretends
    // the welcome went out.
    expect(fresh.status).toBe("failed");
    expect(fresh.lastError).toContain("welcome_send_stalled");

    // The capped row itself is untouched (still pending — operator domain).
    const welcomeRow = await db.emailMessage.findFirstOrThrow({
      where: { userId: userA, idempotencyKeyHash: idem.hashIdempotencyKey(welcomeKey) },
    });
    expect(welcomeRow.status).toBe("pending");
  });

  // ---- Error classification --------------------------------------------

  it("unknown transient error (generic Error) → job RETRIED via isTransientError=true path", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "transient-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, {
      enabled: true,
      templateId: tmpl.id,
    });

    // A generic Error (not MessagingValidationError/QuotaError/Conflict)
    // whose message does NOT contain a permanent marker → isTransientError
    // returns true → retryJob.
    vi.mocked(sendTransactionalEmail).mockRejectedValue(
      new Error("DB connection lost"),
    );

    // H9: the send path requires positive marketing consent.
    await subscribeContact(userA, "transient@example.com");

    const payload = buildPayload({ email: "transient@example.com" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("pending"); // retried
    expect(fresh!.lastError).toContain("database_error");
  });

  it("permanent error (message contains 'template_not_found') → job FAILED via isTransientError=false path", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "perm-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, {
      enabled: true,
      templateId: tmpl.id,
    });

    // A generic Error whose message contains "template_not_found" —
    // isTransientError returns false → failJob.
    vi.mocked(sendTransactionalEmail).mockRejectedValue(
      new Error("template_not_found: bad slug"),
    );

    // H9: the send path requires positive marketing consent.
    await subscribeContact(userA, "perm@example.com");

    const payload = buildPayload({ email: "perm@example.com" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("failed");
    expect(fresh!.failedAt).toBeInstanceOf(Date);
  });

  it("MessagingValidationError thrown → job FAILED permanently (validation failures don't retry)", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "val-err-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, {
      enabled: true,
      templateId: tmpl.id,
    });

    vi.mocked(sendTransactionalEmail).mockRejectedValue(
      new MessagingValidationError(
        "missing_template_variables",
        "Template requires variable 'name' which was not provided.",
      ),
    );

    // H9: the send path requires positive marketing consent.
    await subscribeContact(userA, "valerr@example.com");

    const payload = buildPayload({ email: "valerr@example.com" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("failed");
    expect(fresh!.lastError).toContain("validation_error");
    expect(fresh!.lastError).toContain("missing_template_variables");
  });

  it("IdempotencyConflictError thrown → job FAILED permanently (automation config changed mid-flight)", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "idem-conflict-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, {
      enabled: true,
      templateId: tmpl.id,
    });

    vi.mocked(sendTransactionalEmail).mockRejectedValue(
      new IdempotencyConflictError(),
    );

    // H9: the send path requires positive marketing consent.
    await subscribeContact(userA, "idem-conflict@example.com");

    const payload = buildPayload({ email: "idem-conflict@example.com" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("failed");
    expect(fresh!.lastError).toContain("configuration_error");
  });

  // ---- Combined: Contact sync happens even when automation fails --------

  it("automation permanent failure still leaves Contact + ContactEvent in place", async () => {
    // Incompatible template → permanent failure. But the Contact sync +
    // ContactEvent from the earlier steps of processOtpVerifiedJob must
    // remain (they happen BEFORE the automation send).
    const created = await createTemplate(userA, {
      name: "Incompat Combined",
      slug: "incompat-combined-" + randomUUID().slice(0, 8),
      subject: "Order {{order_id}}",
      html: "<p>{{order_id}}</p>",
    });
    await upsertAutomationSetting(userA, {
      enabled: true,
      templateId: created.template.id,
    });

    const email = "combined@example.com";
    const payload = buildPayload({ email, environment: "production" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    // Job is failed (permanent config failure).
    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("failed");

    // But Contact was still created.
    const contact = await db.contact.findUnique({
      where: { userId_email: { userId: userA, email } },
    });
    expect(contact).not.toBeNull();
    expect(contact!.source).toBe("otp");

    // And ContactEvent("otp.verified") was still recorded.
    const events = await db.contactEvent.findMany({
      where: { contactId: contact!.id, type: "otp.verified" },
    });
    expect(events.length).toBe(1);

    // And sendTransactionalEmail was NEVER called (the failure was caught
    // before the send step).
    expect(vi.mocked(sendTransactionalEmail)).not.toHaveBeenCalled();
  });

  // ---- H9 (deep audit): marketing consent gate + per-contact welcome dedupe

  it("H9 CONSENT GATE: a default (marketingStatus=unknown) contact gets NO marketing welcome — job completes, contact sync survives", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "h9-unknown-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, { enabled: true, templateId: tmpl.id });

    const email = "h9-unknown@example.com";
    const payload = buildPayload({ email, purpose: "login" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    // The OLD code sent a marketing welcome for ANY verified OTP — even a
    // login code the recipient never opted in with — because contacts are
    // created with marketingStatus "unknown". Now: no send, and the gate
    // completes the job (verification must never fail because of marketing).
    expect(vi.mocked(sendTransactionalEmail)).not.toHaveBeenCalled();
    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("completed");

    // Contact sync + ContactEvent still happened (the gate only stops MAIL).
    const contact = await db.contact.findUnique({
      where: { userId_email: { userId: userA, email } },
    });
    expect(contact).not.toBeNull();
    expect(contact!.marketingStatus).toBe("unknown");
    expect(
      await db.contactEvent.count({ where: { contactId: contact!.id, type: "otp.verified" } }),
    ).toBe(1);
  });

  it("H9 CONSENT GATE: an explicitly unsubscribed contact gets NO marketing welcome", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "h9-unsub-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, { enabled: true, templateId: tmpl.id });

    const email = "h9-unsub@example.com";
    await upsertContact(userA, { email });
    await db.contact.update({
      where: { userId_email: { userId: userA, email } },
      data: { marketingStatus: "unsubscribed" },
    });

    const payload = buildPayload({ email, purpose: "signup" });
    const { queuedJob, row } = await makeProcessingJob(payload);

    await processOtpVerifiedJob(queuedJob);

    expect(vi.mocked(sendTransactionalEmail)).not.toHaveBeenCalled();
    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("completed");
  });

  it("H9 DEDUPE: repeated verified OTP purposes (login → signup, each verified) carry ONE per-contact idempotency key — the messaging claim dedupes the send", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "h9-dedupe-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, { enabled: true, templateId: tmpl.id });

    const email = "h9-dedupe@example.com";
    const contactId = await subscribeContact(userA, email);

    // Purpose 1: login OTP verified → welcome sent (fresh send).
    const p1 = buildPayload({ email, purpose: "login" });
    const j1 = await makeProcessingJob(p1);
    vi.mocked(sendTransactionalEmail).mockResolvedValueOnce(sentResult("msg-welcome-once"));
    await processOtpVerifiedJob(j1.queuedJob);

    // Purpose 2: signup OTP verified — a DIFFERENT otpCodeId → the OLD code
    // enqueued + sent a SECOND welcome (dedupe was per otpCodeId).
    const p2 = buildPayload({ email, purpose: "signup" });
    const j2 = await makeProcessingJob(p2);
    vi.mocked(sendTransactionalEmail).mockResolvedValueOnce({
      messageId: "msg-welcome-once",
      status: "sent",
      replay: true,
      created: false,
    });
    await processOtpVerifiedJob(j2.queuedJob);

    // Both invocations carried the SAME per-contact key — that is what makes
    // the second send a replay instead of a duplicate marketing email.
    expect(vi.mocked(sendTransactionalEmail)).toHaveBeenCalledTimes(2);
    const k1 = vi.mocked(sendTransactionalEmail).mock.calls[0][0].idempotencyKey;
    const k2 = vi.mocked(sendTransactionalEmail).mock.calls[1][0].idempotencyKey;
    expect(k1).toBe(`automation:welcome:contact:${contactId}`);
    expect(k2).toBe(k1);

    // Both jobs completed (a replay of a sent message is a success outcome).
    const r1 = await db.jobQueue.findUnique({ where: { id: j1.row.id } });
    const r2 = await db.jobQueue.findUnique({ where: { id: j2.row.id } });
    expect(r1!.status).toBe("completed");
    expect(r2!.status).toBe("completed");
  });

  it("H9 DEDUPE: different contacts get DIFFERENT welcome keys (one welcome per CONTACT)", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "h9-two-contacts-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, { enabled: true, templateId: tmpl.id });

    const emailA = "h9-contact-a@example.com";
    const emailB = "h9-contact-b@example.com";
    const contactA = await subscribeContact(userA, emailA);
    const contactB = await subscribeContact(userA, emailB);
    expect(contactA).not.toBe(contactB);

    const jA = await makeProcessingJob(buildPayload({ email: emailA, purpose: "login" }));
    vi.mocked(sendTransactionalEmail).mockResolvedValueOnce(sentResult());
    await processOtpVerifiedJob(jA.queuedJob);

    const jB = await makeProcessingJob(buildPayload({ email: emailB, purpose: "login" }));
    vi.mocked(sendTransactionalEmail).mockResolvedValueOnce(sentResult());
    await processOtpVerifiedJob(jB.queuedJob);

    const kA = vi.mocked(sendTransactionalEmail).mock.calls[0][0].idempotencyKey;
    const kB = vi.mocked(sendTransactionalEmail).mock.calls[1][0].idempotencyKey;
    expect(kA).toBe(`automation:welcome:contact:${contactA}`);
    expect(kB).toBe(`automation:welcome:contact:${contactB}`);
    expect(kA).not.toBe(kB);
  });

  it("H9 DEDUPE pre-check: an already-sent welcome short-circuits a second purpose WITHOUT a send attempt (variable drift cannot cause a conflict-failed job)", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "h9-precheck-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, { enabled: true, templateId: tmpl.id });

    const email = "h9-precheck@example.com";
    const contactId = await subscribeContact(userA, email);
    const welcomeKey = `automation:welcome:contact:${contactId}`;
    const { hashIdempotencyKey } = await import("@/lib/messaging/idempotency");

    // The EmailMessage row the messaging layer created for the FIRST welcome.
    await db.emailMessage.create({
      data: {
        userId: userA,
        toEmail: email,
        subject: "Welcome",
        status: "sent",
        source: "api_v1",
        environment: "production",
        idempotencyKeyHash: hashIdempotencyKey(welcomeKey),
        requestFingerprint: "fingerprint-of-first-send",
        attempts: 1,
      },
    });

    // The contact gains a name between purposes → the second attempt's
    // variables would differ ({email,name} vs {email}) → WITHOUT the
    // pre-check, the messaging layer's same-key-different-fingerprint
    // conflict would FAIL this job. The pre-check completes it instead.
    await db.contact.update({
      where: { userId_email: { userId: userA, email } },
      data: { name: "Late Name" },
    });

    const payload = buildPayload({ email, purpose: "reset" });
    const { queuedJob, row } = await makeProcessingJob(payload);
    await processOtpVerifiedJob(queuedJob);

    // No send attempt at all — and the job completes truthfully.
    expect(vi.mocked(sendTransactionalEmail)).not.toHaveBeenCalled();
    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("completed");
    expect(fresh!.lastError).toBeNull();
  });

  it("H9 DEDUPE: a FAILED welcome row does NOT short-circuit — the messaging re-claim machinery still gets its genuine re-send", async () => {
    const tmpl = await createCompatibleTemplate({
      slug: "h9-failed-row-" + randomUUID().slice(0, 8),
    });
    await upsertAutomationSetting(userA, { enabled: true, templateId: tmpl.id });

    const email = "h9-failed-row@example.com";
    const contactId = await subscribeContact(userA, email);
    const welcomeKey = `automation:welcome:contact:${contactId}`;
    const { hashIdempotencyKey } = await import("@/lib/messaging/idempotency");

    // A provably-not-sent FAILED row from the first attempt: skipping the
    // send here would silently lose the welcome (STRICT-RECHECK ITEM 21
    // class) — the processor must fall through to the re-claim path.
    await db.emailMessage.create({
      data: {
        userId: userA,
        toEmail: email,
        subject: "Welcome",
        status: "failed",
        source: "api_v1",
        environment: "production",
        idempotencyKeyHash: hashIdempotencyKey(welcomeKey),
        requestFingerprint: "fingerprint-of-first-send",
        attempts: 1,
        errorCode: "provider_retryable",
        failedAt: new Date(),
      },
    });

    const payload = buildPayload({ email, purpose: "signup" });
    const { queuedJob, row } = await makeProcessingJob(payload);
    vi.mocked(sendTransactionalEmail).mockResolvedValueOnce({
      messageId: "msg-reclaimed",
      status: "failed",
      replay: false,
      created: true,
      errorCode: "provider_retryable",
      errorMessage: "Email provider delivery failed.",
    });
    await processOtpVerifiedJob(queuedJob);

    // The send WAS attempted (re-claim path), and the retryable failure
    // drives the job back to pending exactly as before.
    expect(vi.mocked(sendTransactionalEmail)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendTransactionalEmail).mock.calls[0][0].idempotencyKey).toBe(welcomeKey);
    const fresh = await db.jobQueue.findUnique({ where: { id: row.id } });
    expect(fresh!.status).toBe("pending");
    expect(fresh!.failedAt).toBeNull();
  });
});
