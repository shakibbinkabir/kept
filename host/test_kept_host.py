import hashlib
import tempfile
import unittest
import zipfile
from pathlib import Path

from kept_host import KeptArchiveHost


class TestKeptArchiveHost(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.host = KeptArchiveHost(archive_root=self.root)

    def tearDown(self):
        self.host.close()
        self.tmp.cleanup()

    def test_two_accounts_simultaneous_and_immediate_disk_availability(self):
        r1 = self.host.register_job({
            "job_id": "job_a1",
            "account_id": "Account_1",
            "items": [
                {"shortcode": "Dfnc7pnh7yx", "archive_id": "IG-A1-R-007082", "media_type": "video", "expected_size": 1000},
                {"shortcode": "Dfnc7pnh7yx", "archive_id": "IG-A1-R-007082", "media_type": "image", "file_role": "thumb", "ext": "jpg", "expected_size": 200},
            ],
        })
        r2 = self.host.register_job({
            "job_id": "job_a2",
            "account_id": "Account_2",
            "items": [
                {"shortcode": "Dc3p3WBRqhe", "archive_id": "IG-A2-R-001968", "media_type": "video", "expected_size": 2000},
            ],
        })
        self.assertEqual(r1["pending_count"], 2)
        self.assertEqual(r2["pending_count"], 1)

        data1 = b"FAKE_MP4_DATA_A1" * 20
        sha1 = hashlib.sha256(data1).hexdigest()
        res = self.host.write_verified_file("Account_1:Dfnc7pnh7yx:primary:1", data1, expected_sha256=sha1)
        self.assertEqual(res["status"], "completed")
        self.assertTrue(Path(res["dest_path"]).is_file())
        self.assertIn("Account_1", res["dest_path"])

        dash = self.host.get_dashboard()
        self.assertEqual(dash["accounts"]["Account_1"]["completed_files"], 1)
        self.assertEqual(dash["accounts"]["Account_1"]["pending_files"], 1)
        self.assertEqual(dash["accounts"]["Account_2"]["pending_files"], 1)
        self.assertEqual(dash["combined"]["total_expected_files"], 3)

    def test_chunked_range_resume_and_corrupt_rejection(self):
        self.host.register_job({
            "job_id": "job_range",
            "account_id": "Account_1",
            "items": [{"shortcode": "ABC123", "archive_id": "IG-A1-R-000001", "media_type": "video"}],
        })
        key = "Account_1:ABC123:primary:1"
        part1 = b"PART1_" * 10
        part2 = b"PART2_" * 10
        r_mid = self.host.write_verified_file(key, part1, offset=0, final=False)
        self.assertEqual(r_mid["status"], "downloading")

        # Reject bad SHA-256
        with self.assertRaises(ValueError):
            self.host.write_verified_file(key, part2, expected_sha256="0" * 64, offset=len(part1), final=True)

        # Retry cleanly
        full = part1 + part2
        r_ok = self.host.write_verified_file(key, full, expected_sha256=hashlib.sha256(full).hexdigest(), offset=0, final=True)
        self.assertEqual(r_ok["status"], "completed")
        self.assertEqual(Path(r_ok["dest_path"]).read_bytes(), full)

    def test_startup_reconciliation_after_restart_and_optional_zip(self):
        self.host.register_job({
            "job_id": "job_restart",
            "account_id": "Account_1",
            "items": [
                {"shortcode": "DONE1", "archive_id": "IG-A1-R-000010", "media_type": "video"},
                {"shortcode": "PART1", "archive_id": "IG-A1-R-000011", "media_type": "video"},
            ],
        })
        self.host.write_verified_file("Account_1:DONE1:primary:1", b"GOOD_VIDEO_BYTES")
        self.host.write_verified_file("Account_1:PART1:primary:1", b"HALF_BYTES", offset=0, final=False)
        self.host.close()

        # Simulate Chrome/Windows restart by opening a fresh KeptArchiveHost on same DB
        host2 = KeptArchiveHost(archive_root=self.root)
        try:
            reg2 = host2.register_job({
                "job_id": "job_restart_2",
                "account_id": "Account_1",
                "items": [
                    {"shortcode": "DONE1", "archive_id": "IG-A1-R-000010", "media_type": "video"},
                    {"shortcode": "PART1", "archive_id": "IG-A1-R-000011", "media_type": "video"},
                ],
            })
            self.assertEqual(reg2["skipped_completed"], 1)
            self.assertEqual(reg2["pending_count"], 1)
            self.assertEqual(reg2["pending_keys"], ["Account_1:PART1:primary:1"])

            ledger = host2.get_ledger(account_id="Account_1")
            self.assertEqual(ledger["total"], 2)
            self.assertEqual(ledger["last_completed"]["shortcode"], "DONE1")
            self.assertEqual(ledger["next_pending"]["shortcode"], "PART1")

            est = host2.estimate_selection({
                "account_id": "Account_1",
                "items": [
                    {"shortcode": "DONE1", "expected_size": 1000},
                    {"shortcode": "PART1", "expected_size": 2000},
                ],
            })
            self.assertEqual(est["items_to_download"], 1)
            self.assertEqual(est["skipped_completed"], 1)
            self.assertEqual(est["estimated_bytes"], 2000)
            self.assertGreater(est["disk_free_gb"], 0)

            zres = host2.export_optional_zip("Test_Optional", account_id="Account_1")
            self.assertTrue(zres["ok"])
            self.assertEqual(zres["files_included"], 1)
            with zipfile.ZipFile(zres["zip_path"], "r") as zf:
                self.assertEqual(len(zf.namelist()), 1)

            # Force redownload includes completed item without accidental overwrite unless requested
            reg_force = host2.register_job({
                "job_id": "job_force",
                "account_id": "Account_1",
                "force_redownload": True,
                "items": [{"shortcode": "DONE1", "archive_id": "IG-A1-R-000010", "media_type": "video"}],
            })
            self.assertEqual(reg_force["skipped_completed"], 0)
            self.assertEqual(reg_force["pending_count"], 1)
        finally:
            host2.close()

    def test_concurrent_same_and_distinct_item_writes(self):
        import concurrent.futures
        items = [{"shortcode": f"CONC_{i}", "archive_id": f"IG-A1-R-{i:06d}", "media_type": "video"} for i in range(8)]
        self.host.register_job({"job_id": "job_conc", "account_id": "Account_1", "items": items})

        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
            futs = [ex.submit(self.host.write_verified_file, f"Account_1:CONC_{i}:primary:1", f"DATA_{i}".encode() * 100) for i in range(8)]
            futs.append(ex.submit(self.host.write_verified_file, "Account_1:CONC_0:primary:1", b"DATA_0" * 100))
            for f in futs:
                res = f.result()
                self.assertEqual(res["status"], "completed")

        dash = self.host.get_dashboard()
        self.assertEqual(dash["combined"]["completed_files"], 8)

    def test_resume_reverify_corrupt_missing_and_recovered_folder_dedup(self):
        # 1. Register job with 3 items: GOOD, CORRUPT, MISSING
        self.host.register_job({
            "job_id": "job_res",
            "account_id": "Account_2",
            "items": [
                {"shortcode": "GOOD1111", "archive_id": "IG-A2-R-000001", "media_type": "video"},
                {"shortcode": "CORR2222", "archive_id": "IG-A2-R-000002", "media_type": "video"},
                {"shortcode": "MISS3333", "archive_id": "IG-A2-R-000003", "media_type": "video"},
            ],
        })
        r_good = self.host.write_verified_file("Account_2:GOOD1111:primary:1", b"VALID_VIDEO_DATA")
        r_corr = self.host.write_verified_file("Account_2:CORR2222:primary:1", b"ORIGINAL_DATA")
        r_miss = self.host.write_verified_file("Account_2:MISS3333:primary:1", b"TO_BE_DELETED")

        # Corrupt CORR2222 with same byte length (tests SHA-256 check!) and delete MISS3333
        Path(r_corr["dest_path"]).write_bytes(b"TAMPERED_DATA")
        Path(r_miss["dest_path"]).unlink()

        res = self.host.resume_job("job_res", verify_checksums=True)
        self.assertEqual(res["skipped_completed"], 1)
        self.assertEqual(res["requeued_count"], 2)
        self.assertIn("Account_2:CORR2222:primary:1", res["requeued_keys"])
        self.assertIn("Account_2:MISS3333:primary:1", res["requeued_keys"])

        # 2. Test reconcile_recovered_folder duplicate prevention
        rec_dir = self.root / "URL_List_Recovered" / "001_2026-12-12_REC525AA"
        rec_dir.mkdir(parents=True, exist_ok=True)
        (rec_dir / "01.mp4").write_bytes(b"RECOVERED_MP4_525")
        imp = self.host.reconcile_recovered_folder(self.root / "URL_List_Recovered", "Account_2")
        self.assertEqual(imp["imported"], 1)

        reg_after = self.host.register_job({
            "job_id": "job_after_rec",
            "account_id": "Account_2",
            "items": [{"shortcode": "REC525AA", "media_type": "video"}],
        })
        self.assertEqual(reg_after["skipped_completed"], 1)
        self.assertEqual(reg_after["pending_count"], 0)


    def test_selective_reconcile_excludes_ambiguous_and_unmatched(self):
        import sqlite3
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            archive_db = root / "archive.db"
            conn = sqlite3.connect(str(archive_db))
            conn.execute("CREATE TABLE media_items (instagram_shortcode TEXT, account_id TEXT)")
            conn.executemany(
                "INSERT INTO media_items(instagram_shortcode, account_id) VALUES(?, ?)",
                [
                    ("EXCLA2MED1", "Account_2"),
                    ("EXCLA2CAP2", "Account_2"),
                    ("AMBIGBOTH1", "Account_1"),
                    ("AMBIGBOTH1", "Account_2"),
                ],
            )
            conn.commit()
            conn.close()

            rec = root / "URL_List_Test"
            (rec / "001_u_EXCLA2MED1").mkdir(parents=True)
            (rec / "001_u_EXCLA2MED1" / "v.mp4").write_bytes(b"mp4data")
            (rec / "002_u_EXCLA2CAP2").mkdir(parents=True)
            (rec / "002_u_EXCLA2CAP2" / "caption.txt").write_text("only caption", encoding="utf-8")
            (rec / "003_u_AMBIGBOTH1").mkdir(parents=True)
            (rec / "003_u_AMBIGBOTH1" / "v.mp4").write_bytes(b"ambigdata")
            (rec / "004_u_UNMATCHED1").mkdir(parents=True)
            (rec / "004_u_UNMATCHED1" / "v.mp4").write_bytes(b"unmatched")

            host = KeptArchiveHost(root / "Archive", root / "kept_jobs.db")
            res = host.reconcile_recovered_folder(rec, "Account_2", archive_db_path=archive_db)
            self.assertEqual(res["registered"], 1)
            self.assertEqual(res["skipped_caption_only"], ["EXCLA2CAP2"])
            self.assertEqual(res["skipped_ambiguous"], ["AMBIGBOTH1"])
            self.assertEqual(res["skipped_unmatched"], ["UNMATCHED1"])
            rows = host.conn.execute("SELECT shortcode FROM job_items").fetchall()
            self.assertEqual([r["shortcode"] for r in rows], ["EXCLA2MED1"])
            host.close()

    def test_persistent_pause_cancel_and_restart_recovery(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            host = KeptArchiveHost(root / "Archive", root / "kept_jobs.db")
            host.register_job({
                "job_id": "job_pause",
                "account_id": "Account_2",
                "items": [{"shortcode": "P1", "media_type": "video"}],
            })
            host.register_job({
                "job_id": "job_cancel",
                "account_id": "Account_2",
                "items": [{"shortcode": "C1", "media_type": "video"}],
            })
            self.assertEqual(host.pause_job("job_pause")["status"], "paused")
            self.assertEqual(host.cancel_job("job_cancel")["status"], "cancelled")
            host.close()

            # Simulate host + browser restart
            host2 = KeptArchiveHost(root / "Archive", root / "kept_jobs.db")
            host2.reconcile_on_startup()
            p_status = host2.conn.execute("SELECT status FROM jobs WHERE job_id = 'job_pause'").fetchone()["status"]
            c_status = host2.conn.execute("SELECT status FROM jobs WHERE job_id = 'job_cancel'").fetchone()["status"]
            self.assertEqual(p_status, "paused")
            self.assertEqual(c_status, "cancelled")
            self.assertFalse(host2.resume_job("job_cancel")["ok"])
            self.assertTrue(host2.resume_job("job_pause")["ok"])
            host2.close()

    def test_command_bridge_validation_approval_dedup_and_restart_recovery(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            host = KeptArchiveHost(root / "Archive", root / "kept_jobs.db")

            # Reject invalid URL and account
            with self.assertRaises(ValueError):
                host.enqueue_command({"account_id": "Account_2", "urls": ["https://evil.example.com/reel/ABCDEF/"]})
            with self.assertRaises(ValueError):
                host.enqueue_command({"account_id": "BadAcct", "urls": ["https://www.instagram.com/reel/DdhBFW7S118/"]})

            # Enqueue defaults to awaiting_approval (cannot be dispatched until approved)
            enq = host.enqueue_command({"account_id": "Account_2", "urls": ["https://www.instagram.com/reel/DdhBFW7S118/"]})
            self.assertEqual(enq["status"], "awaiting_approval")
            self.assertIsNone(host.next_command()["command"])

            # Duplicate enqueue is prevented
            dup = host.enqueue_command({"account_id": "Account_2", "urls": ["https://www.instagram.com/reel/DdhBFW7S118/"]})
            self.assertTrue(dup["duplicate"])
            self.assertEqual(dup["command_id"], enq["command_id"])

            # Approve -> next_command claims once atomically -> second next_command returns None
            self.assertEqual(host.approve_command(enq["command_id"])["status"], "pending")
            claimed = host.next_command()["command"]
            self.assertEqual(claimed["command_id"], enq["command_id"])
            self.assertEqual(claimed["status"], "dispatched")
            self.assertIsNone(host.next_command()["command"])

            # Restart recovery marks in-flight dispatched command as interrupted (never re-dispatched twice)
            host.close()
            host2 = KeptArchiveHost(root / "Archive", root / "kept_jobs.db")
            self.assertIsNone(host2.next_command()["command"])
            row = host2.conn.execute("SELECT status FROM bridge_commands WHERE command_id = ?", (enq["command_id"],)).fetchone()
            self.assertEqual(row["status"], "interrupted")

            # Ack completed works cleanly
            self.assertEqual(host2.ack_command(enq["command_id"], "completed", "verified")["status"], "completed")
            host2.close()


if __name__ == "__main__":
    unittest.main()
