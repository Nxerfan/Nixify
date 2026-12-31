import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";
import { preflightZip, MAX_ZIP_ENTRIES } from "@/lib/imports/parsers";
import { deflateRawSync } from "zlib";
import { randomBytes } from "crypto";

/**
 * XLSX zip-bomb guard (audit fix + STRICT-RECHECK ITEM 7).
 *
 * `preflightZip` existed but was NEVER invoked — a <5 MiB XLSX with an
 * extremely compressible sheet XML passed straight into SheetJS (in-memory
 * decompression on the long-running Node server → memory exhaustion). It is
 * now called before XLSX.read in the import route.
 *
 * STRICT-RECHECK ITEM 7: the guard now walks the CENTRAL DIRECTORY (the
 * authoritative size source) instead of local file headers, so:
 *   - crafted LOCAL headers can no longer bypass the caps (local sizes are
 *     ignored; only CD values count);
 *   - data-descriptor entries (flag bit 3 — local sizes zeroed) are covered;
 *   - ZIP64 entries (>4 GiB) are covered via the 0x0001 extra field;
 *   - ANY structural inconsistency is REJECTED instead of silently passing
 *     (missing EOCD, count mismatch, out-of-bounds CD, local-header mismatch).
 *
 * The old tests built header-only frames (no central directory) — they
 * asserted the weak contract and are REWRITTEN here to build REAL archive
 * structures (local entries + central directory + EOCD), plus crafted-attack
 * variants. The old assertions were wrong because the old guard's "pass"
 * result for those buffers was exactly the bypass being fixed.
 *
 * Part 2 — structural: the import route invokes the guard BEFORE XLSX.read.
 */

/* ─── Real-structure ZIP builder ──────────────────────────────────────────── */

interface ZipEntrySpec {
  name: string;
  data: Buffer;
  /** Values written into the LOCAL header (defaults to the real sizes —
   *  attacks override them to lie). */
  localUncompressedSize?: number;
  localCompressedSize?: number;
  /** General-purpose flags written to the local header (bit 3 = data
   *  descriptor: sizes come after the data). */
  localFlags?: number;
  /** Values written into the CENTRAL DIRECTORY (authoritative). */
  cdUncompressedSize?: number;
  cdCompressedSize?: number;
  /** Local-header offset override in the CD (crafted pointer). */
  cdLocalOffset?: number;
  /** ZIP64: declare 0xFFFFFFFF sizes in the CD + real 64-bit values in the
   *  0x0001 extra field. */
  zip64?: { uncompressed: number; compressed: number };
}

function buildZip(
  entries: ZipEntrySpec[],
  opts: {
    /** EOCD total-entries override (crafted count mismatch). */
    eocdEntryCount?: number;
    /** EOCD cdOffset override (crafted out-of-bounds CD). */
    eocdCdOffset?: number;
    /** EOCD cdSize override. */
    eocdCdSize?: number;
    /** Omit the EOCD entirely (truncated archive). */
    omitEocd?: boolean;
  } = {},
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const name = Buffer.from(e.name, "utf-8");
    const localFlags = e.localFlags ?? 0;
    const lCompressed = e.localCompressedSize ?? e.data.length;
    const lUncompressed = e.localUncompressedSize ?? e.data.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(localFlags, 6);
    local.writeUInt16LE(8, 8); // method = deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14); // crc (not checked by the guard)
    local.writeUInt32LE(lCompressed, 18);
    local.writeUInt32LE(lUncompressed, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // local extra length
    locals.push(local, name, e.data);

    // ZIP64 extra field (only for zip64 entries).
    let extra = Buffer.alloc(0);
    if (e.zip64) {
      const body = Buffer.alloc(16);
      body.writeBigUInt64LE(BigInt(e.zip64.uncompressed), 0);
      body.writeBigUInt64LE(BigInt(e.zip64.compressed), 8);
      extra = Buffer.alloc(4 + body.length);
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(body.length, 2);
      body.copy(extra, 4);
    }

    const cdUncompressedSize =
      e.cdUncompressedSize ??
      (e.zip64 ? 0xffffffff : (e.localUncompressedSize ?? e.data.length));
    const cdCompressedSize =
      e.cdCompressedSize ??
      (e.zip64 ? 0xffffffff : (e.localCompressedSize ?? e.data.length));
    const localOffset = e.cdLocalOffset ?? offset;

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0, 8); // flags
    central.writeUInt16LE(8, 10); // method = deflate
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(0, 16); // crc
    central.writeUInt32LE(cdCompressedSize, 20);
    central.writeUInt32LE(cdUncompressedSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(extra.length, 30);
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk start
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(localOffset, 42);
    centrals.push(central, name, extra);

    offset += 30 + name.length + e.data.length;
  }

  const cdBuffer = Buffer.concat(centrals);
  const parts = [...locals, cdBuffer];
  if (!opts.omitEocd) {
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4); // disk
    eocd.writeUInt16LE(0, 6); // cd disk
    eocd.writeUInt16LE(opts.eocdEntryCount ?? entries.length, 8); // entries this disk
    eocd.writeUInt16LE(opts.eocdEntryCount ?? entries.length, 10); // total entries
    eocd.writeUInt32LE(opts.eocdCdSize ?? cdBuffer.length, 12);
    eocd.writeUInt32LE(opts.eocdCdOffset ?? offset, 16);
    eocd.writeUInt16LE(0, 20); // comment length
    parts.push(eocd);
  }
  return Buffer.concat(parts);
}

/* ─── Behavioral: benign archives pass ───────────────────────────────────── */

describe("preflightZip (behavioral) — benign real archives", () => {
  it("passes a normal single-entry archive (local == CD sizes)", () => {
    const payload = Buffer.from("<sheetData/>", "utf-8");
    expect(preflightZip(buildZip([{ name: "xl/sheet.xml", data: payload }]))).toBeNull();
  });

  it("passes a multi-entry archive (an xlsx has ~6+ entries)", () => {
    const entries = [
      "[Content_Types].xml",
      "_rels/.rels",
      "xl/workbook.xml",
      "xl/_rels/workbook.xml.rels",
      "xl/worksheets/sheet1.xml",
      "xl/sharedStrings.xml",
    ].map((name) => ({ name, data: Buffer.from("<x/>", "utf-8") }));
    expect(preflightZip(buildZip(entries))).toBeNull();
  });

  it("passes an entry with a DATA DESCRIPTOR (local sizes zeroed, flag bit 3)", () => {
    // Real streaming writers (incl. SheetJS) emit this shape: the local
    // header has zeroed sizes + flag bit 3; the CD holds the real values.
    // Payload is incompressible so the compression ratio stays honest.
    const payload = deflateRawSync(randomBytes(2048));
    const buf = buildZip(
      [
        {
          name: "xl/worksheets/sheet1.xml",
          data: payload,
          localFlags: 0x08,
          localCompressedSize: 0,
          localUncompressedSize: 0,
          // CD is truthful:
          cdCompressedSize: payload.length,
          cdUncompressedSize: 2048,
        },
      ],
    );
    expect(preflightZip(buf)).toBeNull();
  });

  it("rejects non-zip bytes up front (invalid signature)", () => {
    expect(preflightZip(Buffer.from("this is not a zip file at all"))).toBe("invalid_zip_signature");
    expect(preflightZip(Buffer.alloc(0))).toBe("invalid_zip_signature");
  });
});

/* ─── Behavioral: bombs are caught from the AUTHORITATIVE central directory ─ */

describe("preflightZip (behavioral) — bomb + crafted-header coverage", () => {
  it("rejects a decompression bomb declared in the central directory", () => {
    const compressed = deflateRawSync(Buffer.alloc(1024, 0)); // tiny
    const buf = buildZip([
      {
        name: "xl/worksheets/sheet1.xml",
        data: compressed,
        cdUncompressedSize: 60 * 1024 * 1024, // 60 MiB claimed in the CD
        cdCompressedSize: compressed.length,
      },
    ]);
    expect(preflightZip(buf)).toBe("zip_entry_too_large");
  });

  it("CRAFTED LOCAL HEADER BYPASS: local sizes lie, data descriptor set — the CD truth still trips the guard", () => {
    // The OLD guard walked local headers: this archive's local header claims
    // 0/0 sizes with flag bit 3, so the old walk saw nothing and PASSED a
    // bomb. The CD declares the real 60 MiB — the new guard rejects it.
    const compressed = deflateRawSync(Buffer.alloc(2048, 0));
    const buf = buildZip([
      {
        name: "xl/worksheets/sheet1.xml",
        data: compressed,
        localFlags: 0x08, // data descriptor: sizes follow the data
        localCompressedSize: 0,
        localUncompressedSize: 0,
        cdUncompressedSize: 60 * 1024 * 1024, // the REAL size
        cdCompressedSize: compressed.length,
      },
    ]);
    expect(preflightZip(buf)).toBe("zip_entry_too_large");
  });

  it("CRAFTED LOCAL HEADER BYPASS: local header claims tiny benign sizes while the CD declares a bomb", () => {
    const compressed = deflateRawSync(Buffer.alloc(2048, 0));
    const buf = buildZip([
      {
        name: "xl/worksheets/sheet1.xml",
        data: compressed,
        localUncompressedSize: 100, // the LIE the old guard trusted
        localCompressedSize: 100,
        cdUncompressedSize: 60 * 1024 * 1024, // the truth the new guard uses
        cdCompressedSize: compressed.length,
      },
    ]);
    expect(preflightZip(buf)).toBe("zip_entry_too_large");
  });

  it("rejects an aggregate bomb: many entries whose TOTAL exceeds the cap", () => {
    const entries: ZipEntrySpec[] = Array.from({ length: 6 }, (_, i) => {
      const compressed = randomBytes(150 * 1024); // incompressible, ratio ~1
      return {
        name: `e${i}`,
        data: compressed,
        cdUncompressedSize: 10 * 1024 * 1024,
        cdCompressedSize: compressed.length,
      } satisfies ZipEntrySpec;
    });
    expect(preflightZip(buildZip(entries))).toBe("zip_total_too_large");
  });

  it("rejects an extreme compression ratio even within size caps", () => {
    const compressed = deflateRawSync(Buffer.alloc(4096, 0)); // ~50 bytes
    const buf = buildZip([
      {
        name: "xl/sheet.xml",
        data: compressed,
        cdUncompressedSize: 1 * 1024 * 1024, // 1 MiB from ~50 bytes
        cdCompressedSize: compressed.length,
      },
    ]);
    expect(preflightZip(buf)).toBe("zip_compression_ratio_too_high");
  });

  it("rejects more than MAX_ZIP_ENTRIES central-directory entries", () => {
    const entries = Array.from({ length: MAX_ZIP_ENTRIES + 1 }, (_, i) => ({
      name: `e${i}`,
      data: Buffer.from("x"),
    }));
    expect(preflightZip(buildZip(entries))).toBe("too_many_zip_entries");
  });
});

/* ─── Behavioral: ZIP64 ───────────────────────────────────────────────────── */

describe("preflightZip (behavioral) — ZIP64", () => {
  it("rejects a ZIP64 entry whose 64-bit uncompressed size exceeds the cap", () => {
    const compressed = deflateRawSync(Buffer.alloc(1024, 0));
    const buf = buildZip([
      {
        name: "xl/worksheets/sheet1.xml",
        data: compressed,
        zip64: { uncompressed: 8 * 1024 * 1024 * 1024, compressed: compressed.length }, // 8 GiB!
      },
    ]);
    expect(preflightZip(buf)).toBe("zip_entry_too_large");
  });

  it("rejects a ZIP64 overflow value with NO 0x0001 extra field present", () => {
    // Build the archive then corrupt the CD's size field to 0xFFFFFFFF
    // without providing the ZIP64 extra — the guard must fail closed.
    const buf = buildZip([{ name: "xl/sheet.xml", data: Buffer.from("x") }]);
    // Locate the CD (right before the last 22 bytes) and set its
    // uncompressed-size field (offset cdStart + 24) to 0xFFFFFFFF.
    const cdStart = buf.length - 22 - 46 - Buffer.from("xl/sheet.xml").length;
    buf.writeUInt32LE(0xffffffff, cdStart + 24);
    expect(preflightZip(buf)).toBe("zip_zip64_extra_missing");
  });
});

/* ─── Behavioral: structural inconsistency → REJECT (no silent pass) ─────── */

describe("preflightZip (behavioral) — inconsistent structures rejected", () => {
  it("rejects a missing EOCD (truncated archive)", () => {
    const buf = buildZip([{ name: "xl/sheet.xml", data: Buffer.from("<x/>") }], {
      omitEocd: true,
    });
    expect(preflightZip(buf)).toBe("zip_no_eocd");
  });

  it("rejects an EOCD entry-count MISMATCH (claims more entries than exist)", () => {
    const buf = buildZip([{ name: "xl/sheet.xml", data: Buffer.from("<x/>") }], {
      eocdEntryCount: 3, // only 1 real entry
    });
    expect(preflightZip(buf)).toBe("zip_count_mismatch");
  });

  it("rejects an EOCD cdOffset pointing OUTSIDE the file", () => {
    const buf = buildZip([{ name: "xl/sheet.xml", data: Buffer.from("<x/>") }], {
      eocdCdOffset: 10 * 1024 * 1024,
    });
    expect(preflightZip(buf)).toBe("zip_central_directory_invalid");
  });

  it("rejects an EOCD cdSize that overruns the buffer", () => {
    const buf = buildZip([{ name: "xl/sheet.xml", data: Buffer.from("<x/>") }], {
      eocdCdSize: 9999,
    });
    expect(preflightZip(buf)).toBe("zip_central_directory_invalid");
  });

  it("rejects a CD entry whose local-header offset does NOT hold a local header (crafted pointer)", () => {
    // Point the CD's local-header offset at the CENTRAL DIRECTORY itself —
    // a classic crafted-header trick to dodge local-header validation.
    const inner = buildZip([{ name: "xl/sheet.xml", data: Buffer.from("<x/>") }]);
    // The CD starts at (total length - 22 EOCD - 46 CD header - name)
    const cdStart = inner.length - 22 - 46 - Buffer.from("xl/sheet.xml").length;
    const buf = buildZip([
      {
        name: "xl/sheet.xml",
        data: Buffer.from("<x/>"),
        cdLocalOffset: cdStart, // lies: points at the CD, not a local header
      },
    ]);
    expect(preflightZip(buf)).toBe("zip_local_header_mismatch");
  });

  it("rejects a CD entry whose declared data extends beyond the file", () => {
    const compressed = deflateRawSync(Buffer.alloc(512, 0));
    const buf = buildZip([
      {
        name: "xl/sheet.xml",
        data: compressed,
        cdCompressedSize: compressed.length + 4096, // data claims to overrun
        cdUncompressedSize: 2048,
      },
    ]);
    expect(preflightZip(buf)).toBe("zip_local_header_mismatch");
  });

  it("rejects a zero-entry central directory (an xlsx always has entries)", () => {
    // An empty builder output starts with the EOCD signature — not a local
    // file header — so the up-front signature check refuses it.
    const empty = buildZip([]);
    expect(preflightZip(empty)).toBe("invalid_zip_signature");
    // A REAL archive whose EOCD claims 0 entries is inconsistent (the file
    // contains a local header but the CD says nothing exists).
    const buf = buildZip([{ name: "xl/sheet.xml", data: Buffer.from("<x/>") }], {
      eocdEntryCount: 0,
    });
    expect(preflightZip(buf)).toBe("zip_central_directory_invalid");
  });
});

/* ─── Structural: import route wiring ─────────────────────────────────────── */

describe("import route wiring (structural)", () => {
  const route = readFileSync(
    resolve(__dirname, "../../../src/app/api/dashboard/contacts/imports/route.ts"),
    "utf-8",
  );

  it("invokes preflightZip BEFORE XLSX.read in parseXlsxBytes", () => {
    const guardIdx = route.indexOf("preflightZip(Buffer.from(bytes))");
    const readIdx = route.indexOf("XLSX.read(");
    expect(guardIdx).toBeGreaterThan(-1);
    expect(readIdx).toBeGreaterThan(-1);
    expect(guardIdx).toBeLessThan(readIdx);
  });

  it("the guard source parses the central directory (not local headers)", () => {
    const guard = readFileSync(
      resolve(__dirname, "../../../src/lib/imports/parsers.ts"),
      "utf-8",
    );
    // The new guard is central-directory-based with ZIP64 + inconsistency
    // rejection — the old silent `break` walk must be gone.
    expect(guard).toContain("findCentralDirectory");
    expect(guard).toContain("SIG_ZIP64_EOCD");
    expect(guard).toContain("zip_no_eocd");
    expect(guard).toContain("zip_count_mismatch");
    expect(guard).toContain("zip_local_header_mismatch");
  });
});
