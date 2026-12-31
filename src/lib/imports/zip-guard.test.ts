import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";
import { preflightZip } from "@/lib/imports/parsers";
import { deflateRawSync } from "zlib";
import { randomBytes } from "crypto";

/**
 * XLSX zip-bomb guard (audit fix).
 *
 * `preflightZip` existed but was NEVER invoked — a <5 MiB XLSX with an
 * extremely compressible sheet XML passed straight into SheetJS (in-memory
 * decompression on the long-running Node server → memory exhaustion).
 * It is now called before XLSX.read in the import route.
 *
 * Part 1 — behavioral: the guard itself rejects bombs and passes benign zips.
 * Part 2 — structural: the import route invokes the guard BEFORE XLSX.read
 * (the repo's established source-scan pattern; parseXlsxBytes is not
 * exported).
 */

/** Build a minimal ZIP local-file-header frame like preflightZip parses. */
function zipFrame(entryName: string, uncompressedSize: number, compressed: Buffer): Buffer {
  const name = Buffer.from(entryName, "utf-8");
  const head = Buffer.alloc(30);
  head.writeUInt32LE(0x04034b50, 0); // local file header signature
  head.writeUInt16LE(20, 4); // version needed
  head.writeUInt16LE(0, 6); // flags
  head.writeUInt16LE(8, 8); // method = deflate
  head.writeUInt16LE(0, 10); // mod time
  head.writeUInt16LE(0, 12); // mod date
  head.writeUInt32LE(0, 14); // crc32 (unchecked by the guard)
  head.writeUInt32LE(compressed.length, 18); // compressed size
  head.writeUInt32LE(uncompressedSize, 22); // uncompressed size
  head.writeUInt16LE(name.length, 26);
  head.writeUInt16LE(0, 28); // extra length
  return Buffer.concat([head, name, compressed]);
}

describe("preflightZip (behavioral)", () => {
  it("rejects a decompression bomb: huge uncompressed size in a tiny frame", () => {
    const compressed = deflateRawSync(Buffer.alloc(1024, 0)); // 1KB of zeros → tiny
    const frame = zipFrame("xl/worksheets/sheet1.xml", 60 * 1024 * 1024, compressed); // claims 60 MiB
    const buf = frame;
    expect(preflightZip(buf)).toBe("zip_entry_too_large");
  });

  it("rejects an aggregate bomb: many entries whose total exceeds the cap", () => {
    // Incompressible ~150 KiB payloads keep each entry's ratio under the
    // per-entry limit so the AGGREGATE total is what trips the guard.
    const compressed = randomBytes(150 * 1024);
    const buf = Buffer.concat(
      Array.from({ length: 6 }, (_, i) =>
        zipFrame(`e${i}`, 10 * 1024 * 1024, compressed)), // 6 × 10 MiB = 60 MiB total > 50 MiB cap
    );
    expect(preflightZip(buf)).toBe("zip_total_too_large");
  });

  it("rejects an extreme compression ratio even within size caps", () => {
    const compressed = deflateRawSync(Buffer.alloc(4096, 0)); // 4KB → ~50 bytes
    // 1 MiB uncompressed from ~50 compressed bytes: ratio > 100
    const buf = zipFrame("xl/sheet.xml", 1 * 1024 * 1024, compressed);
    expect(preflightZip(buf)).toBe("zip_compression_ratio_too_high");
  });

  it("passes a benign small entry", () => {
    const payload = Buffer.from("<sheet/>", "utf-8");
    const buf = zipFrame("xl/sheet.xml", payload.length, payload);
    expect(preflightZip(buf)).toBeNull();
  });

  it("rejects non-zip bytes up front (invalid signature)", () => {
    expect(preflightZip(Buffer.from("this is not a zip file at all"))).toBe("invalid_zip_signature");
    expect(preflightZip(Buffer.alloc(0))).toBe("invalid_zip_signature");
  });
});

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
});
