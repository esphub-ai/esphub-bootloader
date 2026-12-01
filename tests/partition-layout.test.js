import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const previous = {
  4: { appSize: 0x1e0000 },
  8: { appSize: 0x400000, dataOffset: 0x620000, dataSize: 0x1e0000 },
  16: { appSize: 0x800000, dataOffset: 0xa20000, dataSize: 0x5e0000 },
  32: { appSize: 0x580000, dataOffset: 0x7a0000, dataSize: 0x1860000 },
};

for (const [capacity, old] of Object.entries(previous)) {
  test(`${capacity} MB factory layout recovers 128 KiB without moving NVS or data`, () => {
    const rows = readFileSync(new URL(`../partitions/${capacity}mb.csv`, import.meta.url), "utf8")
      .split("\n")
      .filter((line) => line.trim() && !line.trim().startsWith("#"))
      .map((line) => {
        const [name, type, subtype, offset, size] = line.split(",").map((part) => part.trim());
        return { name, type, subtype, offset: Number(offset), size: Number(size) };
      });
    const parts = Object.fromEntries(rows.map((row) => [row.name, row]));
    assert.deepEqual([parts.nvs.offset, parts.nvs.size], [0x9000, 0x6000]);
    assert.deepEqual([parts.otadata.offset, parts.otadata.size], [0xf000, 0x2000]);
    assert.deepEqual([parts.phy_init.offset, parts.phy_init.size], [0x11000, 0x1000]);
    assert.deepEqual([parts.launcher_a.offset, parts.launcher_a.size], [0x20000, 0xf0000]);
    assert.deepEqual([parts.launcher_b.offset, parts.launcher_b.size], [0x110000, 0xf0000]);
    assert.deepEqual([parts.app.offset, parts.app.size], [0x200000, old.appSize + 0x20000]);
    assert.equal(parts.launcher_a.subtype, "ota_0");
    assert.equal(parts.launcher_b.subtype, "ota_1");
    assert.equal(parts.app.subtype, "ota_2");
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      assert.equal(row.offset % 4096, 0);
      assert.equal(row.size % 4096, 0);
      if (row.type === "app") {
        assert.equal(row.offset % 65536, 0);
        assert.equal(row.size % 65536, 0);
      }
      if (i) assert.ok(rows[i - 1].offset + rows[i - 1].size <= row.offset);
    }
    assert.equal(parts.launcher_a.offset + parts.launcher_a.size, parts.launcher_b.offset);
    assert.equal(parts.launcher_b.offset + parts.launcher_b.size, parts.app.offset);
    if (old.dataOffset) {
      assert.deepEqual([parts.data.offset, parts.data.size], [old.dataOffset, old.dataSize]);
      assert.equal(parts.app.offset + parts.app.size, parts.data.offset);
    } else {
      assert.equal(parts.data, undefined);
    }
    const last = rows.at(-1);
    assert.equal(last.offset + last.size, Number(capacity) * 1024 * 1024);
  });
}
