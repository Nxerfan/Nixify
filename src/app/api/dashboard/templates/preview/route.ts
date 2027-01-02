import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { checkRetainedAccess, retainedAccessDeniedResponse } from "@/lib/entitlements/retained";
import { FEATURE_KEYS } from "@/lib/entitlements/config";
import {
  previewSchema,
  validateVariableValues,
  renderTransactionalTemplate,
  sanitizeTemplateHtml,
  extractVariables,
  getVersion,
  getTemplate,
  RenderedOutputTooLargeError,
} from "@/lib/transactional-templates";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/dashboard/templates/preview
 *
 * PREVIEW ONLY (section 29). Renders a template with supplied variables and
 * returns the sanitized output. Does NOT send email, does NOT call any mail
 * transport, does NOT consume MESSAGING_EMAILS quota.
 *
 * Two modes:
 *   1. { templateId, version?, variables } — render a stored version.
 *   2. { subject, html, text?, variables } — render ad-hoc content.
 *
 * Returns:
 *   200 { subject, html, text, variables } — rendered output
 *   400 { error: { code: "missing_template_variables", missing: [...] } }
 *   400 { error: { code: "validation_failed", ... } }
 */
export async function POST(req: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json(
      { error: { code: "unauthorized", message: "Login required." } },
      { status: 401 },
    );
  }

  let body;
  try {
    const json = await req.json();
    const result = previewSchema.safeParse(json);
    if (!result.success) {
      const msg = result.error.issues.map((i) => i.message).join("; ");
      return NextResponse.json(
        { error: { code: "validation_failed", message: msg } },
        { status: 400 },
      );
    }
    body = result.data;
  } catch {
    return NextResponse.json(
      { error: { code: "validation_failed", message: "Invalid JSON body." } },
      { status: 400 },
    );
  }

  // Resolve the content to render: stored version OR inline ad-hoc content.
  let subject: string;
  let html: string;
  let text: string | null;
  let variables: string[];

  if (body.templateId !== undefined) {
    // If a specific version is requested, fetch it; otherwise fetch the
    // template detail to resolve the current version's content.
    if (body.version !== undefined) {
      const v = await getVersion(user.id, body.templateId, body.version);
      if (!v) {
        return NextResponse.json(
          { error: { code: "version_not_found", message: "Template or version not found." } },
          { status: 404 },
        );
      }
      subject = v.subject;
      html = v.html;
      text = v.text;
      variables = v.variables;
    } else {
      const detail = await getTemplate(user.id, body.templateId);
      if (!detail) {
        return NextResponse.json(
          { error: { code: "template_not_found", message: "Template not found." } },
          { status: 404 },
        );
      }
      subject = detail.current.subject;
      html = detail.current.html;
      text = detail.current.text;
      variables = detail.current.variables;
    }
  } else {
    // Inline content — sanitize the HTML before extracting variables + rendering.
    subject = body.subject!;
    html = sanitizeTemplateHtml(body.html!);
    text = body.text ?? null;
    variables = extractVariables(subject, html, text);
  }

  // RE-AUDIT L3 (404 ownership BEFORE entitlement): the MESSAGING_EMAILS plan
  // gate moved below the stored-template resolution — a foreign/unknown
  // templateId/version answers the uniform 404 before any entitlement signal.
  // For inline (ad-hoc) content there is no resource to resolve, so the gate
  // still fires before any rendering work.
  const access = await checkRetainedAccess(user.id, FEATURE_KEYS.MESSAGING_EMAILS, "read");
  if (!access.allowed) {
    return retainedAccessDeniedResponse(access, "Transactional templates", "Transactional templates are not available on your current account.");
  }

  // Validate that all variable values are safe scalars (section 13).
  const valuesResult = validateVariableValues(body.variables);
  if (!valuesResult.valid) {
    return NextResponse.json(
      { error: { code: "validation_failed", message: valuesResult.error } },
      { status: 400 },
    );
  }

  // Render — this fails loudly on missing variables (section 12).
  // deep-audit M-TCI-2 — the renderer bounds its output (2 MB); an oversized
  // render is a 400 validation failure, never a 500 / unbounded response.
  let rendered;
  try {
    rendered = renderTransactionalTemplate({
      subject,
      html,
      text,
      variables,
      values: valuesResult.value,
    });
  } catch (err) {
    if (err instanceof RenderedOutputTooLargeError) {
      return NextResponse.json(
        { error: { code: "rendered_output_too_large", message: err.message } },
        { status: 400 },
      );
    }
    throw err;
  }

  if (!rendered.ok) {
    return NextResponse.json(
      { error: { code: "missing_template_variables", missing: rendered.missing } },
      { status: 400 },
    );
  }

  return NextResponse.json({
    subject: rendered.subject,
    // Re-audit TP-B2 — the PREVIEW response carries the SAME post-substitution
    // sanitize as the send path (messaging service step 6 / broadcast
    // renderer step 3). The stored/inline HTML is sanitized on the way in,
    // but a VARIABLE VALUE can inject a scheme AFTER substitution
    // (href="{{u}}" with u="javascript:..."): the send path re-sanitizes the
    // rendered HTML, the preview used to return it verbatim. The dashboard
    // renders previews inside a sandboxed iframe, but the API contract must
    // match the send path — no mail-class-relevant sink serves unsanitized
    // output.
    html: sanitizeTemplateHtml(rendered.html),
    text: rendered.text,
    variables,
  });
}
