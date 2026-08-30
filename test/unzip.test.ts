import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readZip, unzipTo } from "../src/unzip";

type Entry = { name: string; body: string; deflate: boolean };

/**
 * Build a ZIP in memory. Bun can create tarballs but not ZIPs, so the fixture is
 * assembled by hand — which also pins the exact byte layout the reader parses.
 */
async function zip(files: Entry[]): Promise<ArrayBuffer> {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const name = enc.encode(file.name);
    const raw = enc.encode(file.body);
    const data = file.deflate ? Bun.deflateSync(raw, { windowBits: -15 }) : raw;
    const method = file.deflate ? 8 : 0;

    const local = new Uint8Array(30 + name.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(8, method, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    local.set(data, 30 + name.length);
    locals.push(local);

    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(10, method, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    centrals.push(central);

    offset += local.length;
  }

  const centralSize = centrals.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  return await new Blob([...locals, ...centrals, eocd]).arrayBuffer();
}

test("reads stored and deflated entries", async () => {
  const long = "WordPress ".repeat(200); // compressible enough to exercise inflate
  const buf = await zip([
    { name: "a.txt", body: "stored", deflate: false },
    { name: "dir/b.txt", body: long, deflate: true },
  ]);

  const entries = readZip(buf);
  expect(entries.map(e => e.name)).toEqual(["a.txt", "dir/b.txt"]);
  expect(new TextDecoder().decode(entries[0]!.data())).toBe("stored");
  expect(new TextDecoder().decode(entries[1]!.data())).toBe(long);
});

test("extracts to disk and strips a prefix", async () => {
  const dir = mkdtempSync(join(tmpdir(), "unzip-"));
  try {
    const buf = await zip([
      { name: "wordpress/index.php", body: "<?php // front", deflate: true },
      { name: "wordpress/wp-includes/v.php", body: "<?php $v=1;", deflate: false },
      { name: "other/ignored.txt", body: "nope", deflate: false },
    ]);

    const count = await unzipTo(buf, dir, "wordpress/");
    expect(count).toBe(2);
    expect(await Bun.file(join(dir, "index.php")).text()).toBe("<?php // front");
    expect(await Bun.file(join(dir, "wp-includes/v.php")).text()).toBe("<?php $v=1;");
    expect(await Bun.file(join(dir, "other/ignored.txt")).exists()).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refuses to escape the destination directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "unzip-"));
  try {
    const buf = await zip([{ name: "../escaped.txt", body: "bad", deflate: false }]);
    expect(unzipTo(buf, dir)).rejects.toThrow(/outside the destination/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects a non-ZIP buffer", () => {
  expect(() => readZip(new TextEncoder().encode("not a zip at all").buffer as ArrayBuffer))
    .toThrow(/Not a ZIP archive/);
});
