import json
import unittest
from collections import Counter

import httpx
from check_deepseek import FPT, MODEL, probe
from sync_luna import BASE, catalog, settings, variant

DATA = BASE / "data/review"


class Contracts(unittest.TestCase):
    def test_snapshot(self):
        cat = json.loads((DATA / "catalog.json").read_text(encoding="utf8"))
        self.assertEqual(cat["source_id"], settings()["CATALOG_SOURCE"])
        ids = {p["product_id"] for p in cat["products"]}
        rows = cat["variants"]
        self.assertEqual(len(ids), 13)
        self.assertEqual(len(rows), 42)
        self.assertEqual(len({r["variant_id"] for r in rows}), len(rows))
        self.assertEqual({r["product_id"] for r in rows}, ids)
        self.assertEqual(
            Counter(v["category"] for v in rows),
            {"accessory": 6, "study_lamp": 34, "night_lamp": 2},
        )
        for r in rows:
            self.assertEqual(r["stock_status"], "unknown")
            self.assertFalse(r["accessories_complete"])
        self.assertNotIn("reviews", str(cat))
        self.assertNotIn("hotline", str(cat))

    def test_variant_price(self):
        cat = json.loads((DATA / "catalog.json").read_text(encoding="utf8"))
        rows = {v["variant_id"]: v for v in cat["variants"]}
        self.assertEqual(rows["43159104220:dong-ho-remote"]["price_vnd"], 152150)
        self.assertEqual(rows["26294477380:cu-sac"]["category"], "accessory")
        self.assertEqual(
            min(
                v["price_vnd"]
                for v in rows.values()
                if v["product_id"] == "26294477380" and v["category"] == "study_lamp"
            ),
            144500,
        )

    def test_features(self):
        for label, remote, clock in [
            ("Không đồng hồ + Remote", True, False),
            ("Đồng hồ không remote", False, True),
            ("Dây sạc 32cm", None, None),
        ]:
            r = variant("1", "study_lamp", label, 1000)
            self.assertEqual(r["verified_features"], {"remote": remote, "clock": clock})

    def test_fail_closed(self):
        p = {
            "id": "1",
            "name": "Đèn",
            "cat": "Đèn học",
            "price": 1,
            "options": [{"name": "Mẫu 1", "price": 1}, {"name": "Mau 1", "price": 2}],
        }
        with self.assertRaises(ValueError):
            catalog({"ok": True, "products": [p]}, "test", None)
        with self.assertRaises(ValueError):
            catalog({"ok": False, "products": []}, "test", None)

    def test_policy_quarantine(self):
        d = json.loads((DATA / "policies.review.json").read_text(encoding="utf8"))
        self.assertEqual(d["approved_documents"], [])
        self.assertTrue(all(not x["approved_at"] for x in d["drafts"]))
        self.assertTrue(
            any(x["channel"] == "shopee" for x in d["excluded_product_claims"])
        )
        s = next(x for x in d["drafts"] if x["document_id"] == "web-shipping")[
            "clauses"
        ][0]["value"]
        self.assertEqual(
            (s["fee_vnd"], s["free_from_subtotal_vnd"], s["operator"]),
            (30000, 500000, "gte"),
        )

    def test_fpt_mock(self):
        def serve(req):
            self.assertEqual(str(req.url), FPT + "/chat/completions")
            self.assertEqual(req.headers["Authorization"], "Bearer test")
            data = json.loads(req.content)
            self.assertEqual(data["model"], MODEL)
            self.assertFalse(data["chat_template_kwargs"]["thinking"])
            self.assertEqual(data["response_format"]["type"], "json_schema")
            return httpx.Response(
                200,
                json={
                    "choices": [
                        {
                            "finish_reason": "stop",
                            "message": {"content": json.dumps({"intent": "compare"})},
                        }
                    ],
                    "usage": {"total_tokens": 66},
                },
            )

        with httpx.Client(transport=httpx.MockTransport(serve)) as client:
            conf = dict(settings(), LLM_ENABLED="true", LLM_API_KEY="test")
            self.assertIn("OK", probe(client, conf))
            for change in [
                {"LLM_ENABLED": "false"},
                {"LLM_API_KEY": ""},
                {"LLM_BASE_URL": "https://example.invalid"},
            ]:
                with self.assertRaises(ValueError):
                    probe(client, conf | change)


if __name__ == "__main__":
    unittest.main()
