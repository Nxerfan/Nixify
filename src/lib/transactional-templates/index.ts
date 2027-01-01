/**
 * Transactional Templates public API (Phase 3, section 18).
 *
 * Pure-template service — does NOT send email. All rendering is preview-only.
 *
 * Two layers:
 *   - Service (service.ts): tenant-scoped persistence, immutable versioning.
 *   - Renderer (render.ts): deterministic substitution + escaping.
 *
 * Both are imported by /api/dashboard/templates/* routes.
 */
export {
  createTemplate,
  listTemplates,
  getTemplate,
  getVersion,
  listVersions,
  updateTemplate,
  deleteTemplate,
  TemplateValidationError,
  TemplateNotFoundError,
  TEMPLATE_VERSIONS_PAGE_SIZE,
  TEMPLATE_VERSIONS_MAX_PAGE,
  TEMPLATE_VERSION_RETENTION,
  type TemplateRow,
  type TemplateVersionRow,
  type TemplateDetail,
  type CreateResult,
  type UpdateResult,
  type ListVersionsResult,
} from "./service";

export {
  renderTransactionalTemplate,
  escapeHtml,
  scalarToText,
  MAX_RENDERED_OUTPUT_BYTES,
  RenderedOutputTooLargeError,
  type RenderInput,
  type RenderResult,
  type RenderSuccess,
  type MissingVariablesError,
} from "./render";

export {
  extractVariables,
  findMissingVariables,
} from "./variables";

export {
  sanitizeTemplateHtml,
  SANITIZER_ALLOWED_MODEL,
} from "./sanitize";

export {
  createTemplateSchema,
  patchTemplateSchema,
  previewSchema,
  slugSchema,
  nameSchema,
  descriptionSchema,
  subjectSchema,
  htmlSchema,
  textSchema,
  validateVariableValues,
  MAX_NAME_LENGTH,
  MAX_SLUG_LENGTH,
  MAX_DESCRIPTION_LENGTH,
  MAX_SUBJECT_LENGTH,
  MAX_HTML_BYTES,
  MAX_TEXT_BYTES,
  SLUG_RE,
  VARIABLE_NAME_RE,
  FORBIDDEN_VARIABLE_NAMES,
  isForbiddenVariableName,
  MAX_VARIABLE_KEYS,
  MAX_VARIABLE_VALUE_LENGTH,
  MAX_VARIABLES_TOTAL_BYTES,
  type CreateTemplateInput,
  type PatchTemplateInput,
  type PreviewInput,
} from "./validation";
