import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkHostHealth,
  estimateMediaBytes,
  estimateSelectionOnHost,
  fetchDashboard,
  fetchLedger,
  filterManualSelection,
  registerJobWithHost,
  requestOptionalZip,
  writeFileToHost,
} from "../src/host_client.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const KEPT_ROOT = resolve(__dirname, "..");

test("1. estimateMediaBytes computes bytes from bitrate+duration without downloading", () => {
  const bytes = estimateMediaBytes({ bandwidth: 3050270, audioBandwidth: 51278 }, 55.494);
  // (3,101,548 * 55.494) / 8 = 21,514,663
  assert.ok(bytes > 21_000_000 && bytes < 22_000_000);
  assert.equal(estimateMediaBytes({ expected_size: 12345 }, 10), 12345);
  assert.equal(estimateMediaBytes(null, 10), 0);
});

test("2. host_client handles health, register, write, dashboard, and optional zip", async () => {
  const fakeFetch = async (url, opts) => {
    if (url.endsWith("/health")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    if (url.endsWith("/jobs/register")) return new Response(JSON.stringify({ ok: true, pending_keys: ["k1"] }), { status: 200 });
    if (url.endsWith("/write")) {
      assert.equal(opts.headers["X-Item-Key"], encodeURIComponent("Account_1:ABC:primary:1"));
      return new Response(JSON.stringify({ ok: true, status: "completed" }), { status: 200 });
    }
    if (url.endsWith("/dashboard")) return new Response(JSON.stringify({ combined: { completed_files: 1 } }), { status: 200 });
    if (url.endsWith("/zip")) return new Response(JSON.stringify({ ok: true, files_included: 1 }), { status: 200 });
    return new Response("not found", { status: 404 });
  };

  assert.equal((await checkHostHealth("http://127.0.0.1:8765", fakeFetch)).ok, true);
  assert.equal((await registerJobWithHost({ job_id: "j1", items: [] }, "http://127.0.0.1:8765", fakeFetch)).ok, true);
  assert.equal((await writeFileToHost("Account_1:ABC:primary:1", new Uint8Array([1, 2]), { fetchFn: fakeFetch })).status, "completed");
  assert.equal((await fetchDashboard("http://127.0.0.1:8765", fakeFetch)).combined.completed_files, 1);
  assert.equal((await requestOptionalZip({ zip_name: "Test" }, "http://127.0.0.1:8765", fakeFetch)).files_included, 1);
});

test("3. offscreen.js and popup wire Direct-to-Disk sink and dashboard", () => {
  const offscreen = readFileSync(resolve(KEPT_ROOT, "offscreen.js"), "utf8");
  const popupHtml = readFileSync(resolve(KEPT_ROOT, "popup.html"), "utf8");
  const popupJs = readFileSync(resolve(KEPT_ROOT, "popup.js"), "utf8");

  assert.match(offscreen, /function makeDirectDiskSink/);
  assert.match(offscreen, /registerJobWithHost/);
  assert.match(popupHtml, /id="optDirectToDisk"/);
  assert.match(popupHtml, /id="hostDashboardCard"/);
  assert.match(popupHtml, /id="startSeqInput"/);
  assert.match(popupHtml, /id="ledgerBody"/);
  assert.match(popupJs, /optDirectToDisk/);
  assert.match(popupJs, /refreshHostDashboard/);
  assert.match(popupJs, /refreshLedger/);
});

test("4. filterManualSelection supports arbitrary startSeq, range 500-800, specific shortcodes, and retryFailedOnly", () => {
  const entries = Array.from({ length: 1000 }, (_, i) => ({ shortcode: `SC_${i + 1}`, url: `https://instagram.com/reel/SC_${i + 1}/` }));
  const range = filterManualSelection(entries, { startSeq: 500, endSeq: 800 });
  assert.equal(range.length, 301);
  assert.equal(range[0].seq_num, 500);
  assert.equal(range[0].shortcode, "SC_500");
  assert.equal(range[300].seq_num, 800);

  const specific = filterManualSelection(entries, { selectedShortcodes: "SC_12, SC_999" });
  assert.deepEqual(specific.map((e) => e.shortcode), ["SC_12", "SC_999"]);

  const statusMap = new Map([["SC_1", "completed"], ["SC_2", "interrupted"], ["SC_3", "failed"]]);
  const retried = filterManualSelection(entries.slice(0, 5), { retryFailedOnly: true, statusMap });
  assert.deepEqual(retried.map((e) => e.shortcode), ["SC_2", "SC_3"]);
  assert.equal(typeof fetchLedger, "function");
  assert.equal(typeof estimateSelectionOnHost, "function");
});
