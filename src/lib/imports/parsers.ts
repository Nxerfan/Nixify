import { MAX_ROWS, MAX_COLUMNS, MAX_CELL_LENGTH, MAX_ATTRIBUTES, MAX_ATTRIBUTE_DEPTH, MAX_NAME_LENGTH, DANGEROUS_KEYS } from "./limits";
import { normalizeEmail, isValidEmail } from "@/lib/contacts";

export interface ParsedRow {
  rowNumber: number;
  email: string;
  name: string | null;
  attributes: Record<string, unknown> | null;
  status: "valid" | "invalid" | "duplicate_file";
  errorCode?: string;
}

export interface ParseResult {
  format: string;
  rows: ParsedRow[];
  totalRows: number;
  validRows: number;
  invalidRows: number;
  duplicateRows: number;
  error?: string;
}

export function parseTxt(content: string): ParseResult {
  const lines = content.split(/\r?\n/);
  const rows: ParsedRow[] = [];
  const seenEmails = new Set<string>();
  let totalRows = 0, validRows = 0, invalidRows = 0, duplicateRows = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    totalRows++;
    if (totalRows > MAX_ROWS) return { format: "txt", rows: [], totalRows, validRows, invalidRows, duplicateRows, error: "too_many_rows" };
    if (trimmed.length > MAX_CELL_LENGTH) { rows.push({ rowNumber: totalRows, email: trimmed.slice(0, 50), name: null, attributes: null, status: "invalid", errorCode: "cell_too_long" }); invalidRows++; continue; }
    const email = normalizeEmail(trimmed);
    if (!isValidEmail(email)) { rows.push({ rowNumber: totalRows, email: trimmed.slice(0, 100), name: null, attributes: null, status: "invalid", errorCode: "invalid_email" }); invalidRows++; continue; }
    if (seenEmails.has(email)) { rows.push({ rowNumber: totalRows, email, name: null, attributes: null, status: "duplicate_file", errorCode: "duplicate_file" }); duplicateRows++; continue; }
    seenEmails.add(email);
    rows.push({ rowNumber: totalRows, email, name: null, attributes: null, status: "valid" });
    validRows++;
  }
  return { format: "txt", rows, totalRows, validRows, invalidRows, duplicateRows };
}

export function parseJson(content: string): ParseResult {
  let parsed: unknown;
  try { parsed = JSON.parse(content); } catch { return { format: "json", rows: [], totalRows: 0, validRows: 0, invalidRows: 0, duplicateRows: 0, error: "invalid_json" }; }
  let contacts: unknown[];
  if (Array.isArray(parsed)) contacts = parsed;
  else if (typeof parsed === "object" && parsed !== null && Array.isArray((parsed as any).contacts)) contacts = (parsed as any).contacts;
  else return { format: "json", rows: [], totalRows: 0, validRows: 0, invalidRows: 0, duplicateRows: 0, error: "invalid_json" };
  if (contacts.length > MAX_ROWS) return { format: "json", rows: [], totalRows: contacts.length, validRows: 0, invalidRows: 0, duplicateRows: 0, error: "too_many_rows" };

  const rows: ParsedRow[] = [];
  const seenEmails = new Set<string>();
  let validRows = 0, invalidRows = 0, duplicateRows = 0;

  for (let i = 0; i < contacts.length; i++) {
    const rowNumber = i + 1;
    const entry = contacts[i];
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) { rows.push({ rowNumber, email: "", name: null, attributes: null, status: "invalid", errorCode: "invalid_row_shape" }); invalidRows++; continue; }
    const obj = entry as Record<string, unknown>;
    const rawEmail = typeof obj.email === "string" ? obj.email : "";
    if (rawEmail.length > MAX_CELL_LENGTH) { rows.push({ rowNumber, email: rawEmail.slice(0, 50), name: null, attributes: null, status: "invalid", errorCode: "cell_too_long" }); invalidRows++; continue; }
    const email = normalizeEmail(rawEmail);
    if (!isValidEmail(email)) { rows.push({ rowNumber, email: rawEmail.slice(0, 100), name: null, attributes: null, status: "invalid", errorCode: "invalid_email" }); invalidRows++; continue; }
    if (seenEmails.has(email)) { rows.push({ rowNumber, email, name: null, attributes: null, status: "duplicate_file", errorCode: "duplicate_file" }); duplicateRows++; continue; }
    const name = typeof obj.name === "string" ? obj.name.slice(0, MAX_NAME_LENGTH) : null;
    let attributes: Record<string, unknown> | null = null;
    if (obj.attributes !== undefined && obj.attributes !== null) {
      if (typeof obj.attributes !== "object" || Array.isArray(obj.attributes)) { rows.push({ rowNumber, email, name, attributes: null, status: "invalid", errorCode: "invalid_attributes" }); invalidRows++; continue; }
      const attrResult = validateAttributes(obj.attributes as Record<string, unknown>, 0);
      if (attrResult.error) { rows.push({ rowNumber, email, name, attributes: null, status: "invalid", errorCode: attrResult.error }); invalidRows++; continue; }
      attributes = attrResult.value;
    }
    seenEmails.add(email);
    rows.push({ rowNumber, email, name, attributes, status: "valid" });
    validRows++;
  }
  return { format: "json", rows, totalRows: contacts.length, validRows, invalidRows, duplicateRows };
}

export function parseXlsx(rows: unknown[][], options?: { isFormulaCell?: (cell: unknown) => boolean }): ParseResult {
  if (rows.length === 0) return { format: "xlsx", rows: [], totalRows: 0, validRows: 0, invalidRows: 0, duplicateRows: 0 };
  const totalDataRows = rows.length - 1;
  if (totalDataRows > MAX_ROWS) return { format: "xlsx", rows: [], totalRows: totalDataRows, validRows: 0, invalidRows: 0, duplicateRows: 0, error: "too_many_rows" };
  if (rows[0].length > MAX_COLUMNS) return { format: "xlsx", rows: [], totalRows: totalDataRows, validRows: 0, invalidRows: 0, duplicateRows: 0, error: "too_many_columns" };
  const headers = rows[0].map((h) => String(h ?? "").trim().toLowerCase());
  const emailCol = headers.indexOf("email");
  if (emailCol === -1) return { format: "xlsx", rows: [], totalRows: totalDataRows, validRows: 0, invalidRows: 0, duplicateRows: 0, error: "missing_email_header" };
  const nameCol = headers.indexOf("name");
  const attrCols = headers.map((h, idx) => ({ header: h, idx })).filter((c) => c.idx !== emailCol && c.idx !== nameCol && c.header.length > 0);
  const parsedRows: ParsedRow[] = [];
  const seenEmails = new Set<string>();
  let validRows = 0, invalidRows = 0, duplicateRows = 0;
  const dataRows = rows.slice(1);

  for (let i = 0; i < dataRows.length; i++) {
    const rowNumber = i + 1;
    const row = dataRows[i];
    if (options?.isFormulaCell) {
      let hasFormula = false;
      for (const cell of row) { if (options.isFormulaCell(cell)) { hasFormula = true; break; } }
      if (hasFormula) { parsedRows.push({ rowNumber, email: "", name: null, attributes: null, status: "invalid", errorCode: "formula_cell" }); invalidRows++; continue; }
    }
    const rawEmail = String(row[emailCol] ?? "").trim();
    if (rawEmail.length > MAX_CELL_LENGTH) { parsedRows.push({ rowNumber, email: rawEmail.slice(0, 50), name: null, attributes: null, status: "invalid", errorCode: "cell_too_long" }); invalidRows++; continue; }
    const email = normalizeEmail(rawEmail);
    if (!isValidEmail(email)) { parsedRows.push({ rowNumber, email: rawEmail.slice(0, 100), name: null, attributes: null, status: "invalid", errorCode: "invalid_email" }); invalidRows++; continue; }
    if (seenEmails.has(email)) { parsedRows.push({ rowNumber, email, name: null, attributes: null, status: "duplicate_file", errorCode: "duplicate_file" }); duplicateRows++; continue; }
    const rawName = nameCol >= 0 ? String(row[nameCol] ?? "").trim() : null;
    const name = rawName && rawName.length > 0 ? rawName.slice(0, MAX_NAME_LENGTH) : null;
    let attributes: Record<string, unknown> | null = null;
    if (attrCols.length > 0) {
      attributes = {};
      for (const col of attrCols) { const val = row[col.idx]; if (val !== undefined && val !== null && String(val).trim().length > 0) attributes[col.header] = String(val).slice(0, MAX_CELL_LENGTH); }
      if (Object.keys(attributes).length === 0) attributes = null;
    }
    seenEmails.add(email);
    parsedRows.push({ rowNumber, email, name, attributes, status: "valid" });
    validRows++;
  }
  return { format: "xlsx", rows: parsedRows, totalRows: dataRows.length, validRows, invalidRows, duplicateRows };
}

export const MAX_ZIP_ENTRIES = 100;
export const MAX_ZIP_TOTAL_UNCOMPRESSED = 50 * 1024 * 1024;
export const MAX_ZIP_SINGLE_ENTRY = 20 * 1024 * 1024;
export const MAX_ZIP_COMPRESSION_RATIO = 100;

/* ──────────────────────────────────────────────────────────────────────────
 * XLSX/ZIP decompression guard (strict recheck item 7).
 *
 * The guard walks the CENTRAL DIRECTORY — the authoritative source of entry
 * sizes — NOT the local file headers:
 *   - Local headers can LIE (crafted sizes, zeroed with a data-descriptor
 *     flag, ZIP64 placeholders) while the real archive still inflates to
 *     gigabytes.
 *   - ZIP64 entries (>4 GiB or offset 0xFFFFFFFF) carry their true sizes in
 *     the central-directory extra field 0x0001.
 *   - Data descriptors (general-purpose flag bit 3) zero the local sizes and
 *     put the real values AFTER the data — only the central directory knows
 *     them up front.
 *
 * Every inconsistency is REJECTED (no silent `break` pass): missing EOCD,
 * count mismatch, central-directory out of bounds, an entry whose declared
 * local-header offset does not hold a local header, or data that extends
 * beyond the buffer.
 * ────────────────────────────────────────────────────────────────────────── */

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const EOCD_MIN_SIZE = 22;
const CDH_FIXED_SIZE = 46;
const LFH_FIXED_SIZE = 30;
/** Max scan window for the EOCD (65535-byte comment + 22-byte EOCD). */
const EOCD_SCAN_WINDOW = 65535 + EOCD_MIN_SIZE;
/** Max central-directory extra-field bytes to walk per entry (sanity bound). */
const MAX_EXTRA_FIELD_WALK = 1024 * 1024;

/** Parse the ZIP64 extra field (id 0x0001) for overflowed 32-bit values. */
function parseZip64Extra(
  extra: Buffer,
  need: { uncompressed: boolean; compressed: boolean; offset: boolean },
): { uncompressedSize?: number; compressedSize?: number; localHeaderOffset?: number } {
  const out: { uncompressedSize?: number; compressedSize?: number; localHeaderOffset?: number } = {};
  let pos = 0;
  while (pos + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(pos);
    const dataSize = extra.readUInt16LE(pos + 2);
    const body = extra.subarray(pos + 4, pos + 4 + dataSize);
    if (headerId === 0x0001) {
      let p = 0;
      // Field order is fixed; a field is present only when the corresponding
      // 32-bit central-directory value was 0xFFFFFFFF (per ZIP64 spec, APPNOTE
      // 4.5.3). The order below matches the spec.
      if (need.uncompressed && p + 8 <= body.length) {
        out.uncompressedSize = Number(body.readBigUInt64LE(p));
        p += 8;
      }
      if (need.compressed && p + 8 <= body.length) {
        out.compressedSize = Number(body.readBigUInt64LE(p));
        p += 8;
      }
      if (need.offset && p + 8 <= body.length) {
        out.localHeaderOffset = Number(body.readBigUInt64LE(p));
        p += 8;
      }
      return out;
    }
    if (dataSize > MAX_EXTRA_FIELD_WALK) break; // pathological extra field
    pos += 4 + dataSize;
  }
  return out;
}

/**
 * Find + validate the End Of Central Directory record, following a ZIP64
 * EOCD locator when present. Returns the authoritative entry count and the
 * central-directory [offset, size] window.
 */
function findCentralDirectory(
  buffer: Buffer,
): { ok: true; entries: number; cdOffset: number; cdSize: number }
  | { ok: false; code: string } {
  // Scan backwards for the EOCD signature.
  const scanStart = Math.max(0, buffer.length - EOCD_SCAN_WINDOW);
  let eocdPos = -1;
  for (let i = buffer.length - EOCD_MIN_SIZE; i >= scanStart; i--) {
    if (buffer.readUInt32LE(i) === SIG_EOCD) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) return { ok: false, code: "zip_no_eocd" };

  if (eocdPos + EOCD_MIN_SIZE > buffer.length) {
    return { ok: false, code: "zip_eocd_truncated" };
  }
  let diskNo = buffer.readUInt16LE(eocdPos + 4);
  let cdDisk = buffer.readUInt16LE(eocdPos + 6);
  let entriesThisDisk = buffer.readUInt16LE(eocdPos + 8);
  let totalEntries = buffer.readUInt16LE(eocdPos + 10);
  let cdSize = buffer.readUInt32LE(eocdPos + 12);
  let cdOffset = buffer.readUInt32LE(eocdPos + 16);
  const commentLen = buffer.readUInt16LE(eocdPos + 20);

  if (eocdPos + EOCD_MIN_SIZE + commentLen > buffer.length) {
    return { ok: false, code: "zip_eocd_truncated" };
  }

  // ZIP64: any 0xFFFFFFFF placeholder (or a 0xFFFF entry count) means the
  // real values live in the ZIP64 EOCD, located via the 20-byte locator that
  // must sit immediately before the classic EOCD.
  const needsZip64 =
    cdOffset === 0xffffffff ||
    cdSize === 0xffffffff ||
    totalEntries === 0xffff ||
    entriesThisDisk === 0xffff;
  if (needsZip64) {
    const locatorPos = eocdPos - 20;
    if (locatorPos < 0 || buffer.readUInt32LE(locatorPos) !== SIG_ZIP64_LOCATOR) {
      return { ok: false, code: "zip_zip64_locator_missing" };
    }
    const zip64EocdOffset = Number(buffer.readBigUInt64LE(locatorPos + 8));
    if (
      zip64EocdOffset < 0 ||
      zip64EocdOffset + 56 > buffer.length ||
      buffer.readUInt32LE(zip64EocdOffset) !== SIG_ZIP64_EOCD
    ) {
      return { ok: false, code: "zip_zip64_eocd_invalid" };
    }
    diskNo = Number(buffer.readBigUInt64LE(zip64EocdOffset + 16));
    cdDisk = Number(buffer.readBigUInt64LE(zip64EocdOffset + 20));
    entriesThisDisk = Number(buffer.readBigUInt64LE(zip64EocdOffset + 24));
    totalEntries = Number(buffer.readBigUInt64LE(zip64EocdOffset + 32));
    cdSize = Number(buffer.readBigUInt64LE(zip64EocdOffset + 40));
    cdOffset = Number(buffer.readBigUInt64LE(zip64EocdOffset + 48));
  }

  if (diskNo !== 0 || cdDisk !== 0 || entriesThisDisk !== totalEntries) {
    return { ok: false, code: "zip_multi_disk_unsupported" };
  }
  if (totalEntries < 0 || cdOffset < 0 || cdSize < 0) {
    return { ok: false, code: "zip_central_directory_invalid" };
  }
  if (cdOffset + cdSize > eocdPos) {
    // The central directory must fit INSIDE the buffer, before the EOCD.
    return { ok: false, code: "zip_central_directory_invalid" };
  }
  return { ok: true, entries: totalEntries, cdOffset, cdSize };
}

/**
 * Pre-flight decompression guard for XLSX uploads. Reads the authoritative
 * central directory (incl. ZIP64 sizes and data-descriptor entries) and
 * rejects on ANY structural inconsistency. Returns null when the archive is
 * safe to hand to SheetJS, or a stable error code.
 */
export function preflightZip(buffer: Buffer): string | null {
  if (buffer.length < EOCD_MIN_SIZE) return "invalid_zip_signature";
  if (buffer[0] !== 0x50 || buffer[1] !== 0x4b || buffer[2] !== 0x03 || buffer[3] !== 0x04) {
    // The archive must START with a local file header (an xlsx is a zip).
    return "invalid_zip_signature";
  }

  const cd = findCentralDirectory(buffer);
  if (!cd.ok) return cd.code;

  if (cd.entries > MAX_ZIP_ENTRIES) return "too_many_zip_entries";
  if (cd.entries === 0) return "zip_central_directory_invalid"; // an xlsx has entries

  // Walk the central directory entries.
  let offset = cd.cdOffset;
  let totalUncompressed = 0;
  let seen = 0;
  for (let i = 0; i < cd.entries; i++) {
    if (offset + CDH_FIXED_SIZE > cd.cdOffset + cd.cdSize) {
      return "zip_count_mismatch"; // fewer real entries than the EOCD claims
    }
    if (buffer.readUInt32LE(offset) !== SIG_CENTRAL) {
      return "zip_central_directory_invalid";
    }
    const cSize32 = buffer.readUInt32LE(offset + 20);
    const uSize32 = buffer.readUInt32LE(offset + 24);
    const fileNameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset32 = buffer.readUInt32LE(offset + 42);

    const entryEnd =
      offset + CDH_FIXED_SIZE + fileNameLength + extraLength + commentLength;
    if (entryEnd > cd.cdOffset + cd.cdSize) {
      return "zip_central_directory_invalid"; // entry overflows the CD window
    }

    // ZIP64 overflow placeholders → real values in extra field 0x0001.
    let uncompressedSize = uSize32;
    let compressedSize = cSize32;
    let localHeaderOffset = localHeaderOffset32;
    if (
      uSize32 === 0xffffffff ||
      cSize32 === 0xffffffff ||
      localHeaderOffset32 === 0xffffffff
    ) {
      const extra = buffer.subarray(offset + CDH_FIXED_SIZE + fileNameLength, entryEnd - commentLength);
      const zip64 = parseZip64Extra(extra, {
        uncompressed: uSize32 === 0xffffffff,
        compressed: cSize32 === 0xffffffff,
        offset: localHeaderOffset32 === 0xffffffff,
      });
      if (uSize32 === 0xffffffff && zip64.uncompressedSize === undefined) {
        return "zip_zip64_extra_missing";
      }
      if (cSize32 === 0xffffffff && zip64.compressedSize === undefined) {
        return "zip_zip64_extra_missing";
      }
      if (localHeaderOffset32 === 0xffffffff && zip64.localHeaderOffset === undefined) {
        return "zip_zip64_extra_missing";
      }
      if (zip64.uncompressedSize !== undefined) uncompressedSize = zip64.uncompressedSize;
      if (zip64.compressedSize !== undefined) compressedSize = zip64.compressedSize;
      if (zip64.localHeaderOffset !== undefined) localHeaderOffset = zip64.localHeaderOffset;
    }

    // ── Size caps (from the AUTHORITATIVE central directory values). ──
    if (!(uncompressedSize >= 0) || uncompressedSize > MAX_ZIP_SINGLE_ENTRY) {
      return "zip_entry_too_large";
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_ZIP_TOTAL_UNCOMPRESSED) {
      return "zip_total_too_large";
    }
    if (
      compressedSize > 0 &&
      uncompressedSize / compressedSize > MAX_ZIP_COMPRESSION_RATIO
    ) {
      return "zip_compression_ratio_too_high";
    }

    // ── Local-header cross-check: the declared offset must actually hold a
    //    local file header, and the entry data must fit inside the buffer.
    //    This ties the CD's claims to the physical file (crafted-header
    //    bypass: a CD that points wherever an attacker wants is refused). ──
    if (localHeaderOffset < 0 || localHeaderOffset + LFH_FIXED_SIZE > buffer.length) {
      return "zip_local_header_mismatch";
    }
    if (buffer.readUInt32LE(localHeaderOffset) !== SIG_LOCAL) {
      return "zip_local_header_mismatch";
    }
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + LFH_FIXED_SIZE + localNameLen + localExtraLen;
    if (dataStart + compressedSize > buffer.length) {
      return "zip_local_header_mismatch"; // entry data extends beyond the file
    }
    // Data-descriptor entries (flag bit 3) legitimately zero the LOCAL sizes;
    // the CD values we validated above are the real ones — nothing else to do.

    seen++;
    offset = entryEnd;
  }
  if (seen !== cd.entries) return "zip_count_mismatch";
  return null;
}

function validateAttributes(attrs: Record<string, unknown>, depth: number): { value: Record<string, unknown> | null; error?: string } {
  if (depth > MAX_ATTRIBUTE_DEPTH) return { value: null, error: "attribute_depth_exceeded" };
  const keys = Object.keys(attrs);
  if (keys.length > MAX_ATTRIBUTES) return { value: null, error: "too_many_attributes" };
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    if (DANGEROUS_KEYS.has(key)) return { value: null, error: "dangerous_key" };
    const val = attrs[key];
    if (typeof val === "string") { if (val.length > MAX_CELL_LENGTH) return { value: null, error: "cell_too_long" }; result[key] = val; }
    else if (typeof val === "number") result[key] = val;
    else if (typeof val === "boolean") result[key] = val;
    else if (val === null) result[key] = null;
    else if (typeof val === "object" && val !== null && !Array.isArray(val)) { const nested = validateAttributes(val as Record<string, unknown>, depth + 1); if (nested.error) return { value: null, error: nested.error }; result[key] = nested.value; }
    else return { value: null, error: "unsupported_attribute_type" };
  }
  return { value: result };
}
