import test from "node:test";
import assert from "node:assert/strict";
import { savedExportName } from "../src/names.js";
import { createZip } from "../src/zip.js";

const STAMP = "2026-12-11_151327";

test("1. Named collection produces matching ZIP and folder base", () => {
  assert.equal(savedExportName("179001", "Mog", STAMP), `Mog_${STAMP}`);
  assert.equal(savedExportName("179002", "Tech", STAMP), `Tech_${STAMP}`);
});

test("2. All saved posts uses All_Saved_Posts and every collection uses Collections", () => {
  assert.equal(savedExportName("all", "All saved posts", STAMP), `All_Saved_Posts_${STAMP}`);
  assert.equal(savedExportName("every", "", STAMP), `Collections_${STAMP}`);
});

test("3. Spaces, punctuation, and non-English names are sanitized safely", () => {
  assert.equal(savedExportName("1", "Semi x Gym", STAMP), `Semi_x_Gym_${STAMP}`);
  assert.equal(savedExportName("2", "AI / Tech & Tools!", STAMP), `AI_Tech_Tools_${STAMP}`);
  assert.equal(savedExportName("3", "বাংলা টিপস", STAMP), `বাংলা_টিপস_${STAMP}`);
});

test("4. Missing or empty collection name falls back to Unknown_Collection", () => {
  assert.equal(savedExportName("9", "", STAMP), `Unknown_Collection_${STAMP}`);
  assert.equal(savedExportName("9", "   ", STAMP), `Unknown_Collection_${STAMP}`);
  assert.equal(savedExportName("9", "🔥", STAMP), `Unknown_Collection_${STAMP}`);
});

test("5. ZIP internal top-level folder matches ZIP filename and preserves index.json", () => {
  const base = savedExportName("179001", "Mog", STAMP);
  const indexPayload = JSON.stringify({ type: "saved", collections: ["Mog"], count: 1, posts: [] });
  const zipBytes = createZip([
    { path: `${base}/001_2026-12-11_ABC/01.mp4`, bytes: new Uint8Array([1, 2, 3]) },
    { path: `${base}/index.json`, bytes: new TextEncoder().encode(indexPayload) },
  ]);
  const text = new TextDecoder("latin1").decode(zipBytes);
  assert.ok(text.includes(`${base}/001_2026-12-11_ABC/01.mp4`));
  assert.ok(text.includes(`${base}/index.json`));
});
