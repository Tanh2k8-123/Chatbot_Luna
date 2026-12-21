"""Read-only G0 import. Never call the order POST or send customer reviews to AI."""

import argparse
import csv
import hashlib
import json
import os
import re
import unicodedata
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from dotenv import dotenv_values

BASE = Path(__file__).resolve().parent
SITE = "https://denhocluna.netlify.app/"
CATEGORIES = {"Đèn học": "study_lamp", "Đèn ngủ": "night_lamp", "Phụ kiện": "accessory"}


def settings():
    return {
        **dotenv_values(BASE / ".env.example"),
        **dotenv_values(BASE / ".env"),
        **os.environ,
    }


def version(obj):
    data = json.dumps(obj, sort_keys=True, ensure_ascii=False).encode()
    return hashlib.sha256(data).hexdigest()[:20]


def slug(label):
    text = unicodedata.normalize(
        "NFD", label.lower().replace("Đ", "d").replace("đ", "d")
    )
    text = "".join(c for c in text if not unicodedata.combining(c))
    return re.sub("[^a-z0-9]+", "-", text).strip("-")


def check(condition, message):
    if not condition:
        raise ValueError(message)


def extract_source(html):
    match = re.search(r"const SHEET_URL\s*=\s*'([^']+)'", html)
    check(
        match and "SHEET_URL + '?products=1'" in html, "Cần kiểm tra lại loadProducts"
    )
    url = match[1] + "?products=1"
    check(
        re.fullmatch(
            r"https://script\.google\.com/macros/s/[\w-]+/exec\?products=1", url
        ),
        "URL sản phẩm không hợp lệ",
    )
    check(
        url == settings()["CATALOG_SOURCE"],
        "Nguồn đã đổi. Đối chiếu website trước khi cập nhật cấu hình.",
    )
    return url


def fact(label, positive, negative):
    if re.search(negative, label):
        return False
    return True if re.search(positive, label) else None


def variant(pid, category, label, price):
    check(type(price) is int and price > 0, f"Giá không hợp lệ {pid}")
    key = slug(label) if label else "default"
    check(key, f"Nhãn lựa chọn không hợp lệ {pid}")
    # One listing sells a standalone charger alongside two lamps.
    if category != "accessory" and key == "cu-sac":
        category = "accessory"
    name = label.lower()
    features = {}
    if category != "accessory":
        features = {
            "remote": fact(
                name,
                r"\bremote\b|có (?:điều )?khiển",
                r"không (?:remote|(?:điều )?khiển)",
            ),
            "clock": fact(name, "đồng hồ", "không đồng hồ"),
        }
    cm = re.search(r"(\d+)\s*cm\b", name)
    mah = re.search(r"(\d+)\s*mah\b", name)
    if mah:
        features["battery_mah"] = int(mah[1])
    return {
        "variant_id": f"{pid}:{key}",
        "product_id": pid,
        "category": category,
        "label": label or "Mặc định",
        "source_option": label,
        "price_vnd": price,
        "stock_status": "unknown",
        "verified_features": features,
        "dimensions": {"length_cm": int(cm[1])} if cm else {},
        "included_accessories": None,
        "accessories_complete": False,
        "evidence": "options[].name + options[].price" if label else "product.price",
    }


def catalog(payload, url, retrieved_at):
    rows = payload.get("products")
    check(
        payload.get("ok") is True and isinstance(rows, list) and rows,
        "Không có catalog hợp lệ",
    )
    products, variants = [], []
    ids, keys = set(), set()
    for row in rows:
        pid = str(row["id"])
        check(pid.isdigit() and pid not in ids, "Trùng hoặc sai product_id")
        ids.add(pid)
        cat = CATEGORIES[row["cat"]]
        check(
            row["name"].strip() and type(row["price"]) is int and row["price"] > 0,
            f"Sai dữ liệu {pid}",
        )
        check(isinstance(row["options"], list), f"Thiếu options {pid}")
        options = row["options"] or [{"name": "", "price": row["price"]}]
        for opt in options:
            check(
                isinstance(opt["name"], str)
                and (not row["options"] or opt["name"].strip()),
                f"Thiếu nhãn {pid}",
            )
            v = variant(pid, cat, opt["name"], opt["price"])
            check(v["variant_id"] not in keys, "Trùng mã biến thể " + v["variant_id"])
            keys.add(v["variant_id"])
            variants.append(v)
        img = row.get("img", "")
        products.append(
            {
                "product_id": pid,
                "name": row["name"],
                "category": cat,
                "active": True,
                "product_url": SITE + "#sp/" + pid,
                "image_url": img if urlsplit(img).scheme == "https" else None,
                "listing_price_vnd": row["price"],
            }
        )
    data = {"products": products, "variants": variants}
    return {
        "source_id": url,
        "source_updated_at": None,
        "retrieved_at": retrieved_at,
        "catalog_version": version(data),
        "currency": "VND",
        **data,
    }


def policies(html, rows, retrieved_at):
    m = re.search(r"const SHIP_FEE\s*=\s*(\d+),\s*FREE_SHIP\s*=\s*(\d+)", html)
    check(
        m and "sub === 0 || sub >= FREE_SHIP ? 0 : SHIP_FEE" in html,
        "Kiểm tra lại công thức phí",
    )
    fee, threshold = map(int, m.groups())
    documents = []

    def draft(topic, title, value, source):
        documents.append(
            {
                "document_id": "web-" + topic,
                "kind": "policy",
                "title": title,
                "sales_channel": "web",
                "source_url": SITE,
                "source_ref": source,
                "applicable_product_ids": [],
                "applicable_variant_ids": [],
                "status": "pending_shop_review",
                "approved_at": None,
                "revoked_at": None,
                "effective_from": None,
                "effective_to": None,
                "supersedes_id": None,
                "version": version([topic, value]),
                "clauses": [{"clause_id": topic, "value": value}],
            }
        )

    check(
        "Giao toàn quốc" in html
        and 'id="pay-cod"' in html
        and 'id="pay-bank"' in html
        and "Kiểm tra đèn rồi mới trả tiền" in html
        and "Shop gửi số tài khoản khi gọi xác nhận" in html
        and "để xác nhận trước khi giao" in html,
        "Thông tin tại checkout đã thay đổi",
    )
    draft(
        "shipping",
        "Giao hàng",
        {
            "coverage": "VN",
            "fee_vnd": fee,
            "free_from_subtotal_vnd": threshold,
            "operator": "gte",
            "eta": None,
        },
        "totals(), .perks",
    )
    draft(
        "payment",
        "Thanh toán",
        {
            "methods": ["COD", "bank_transfer"],
            "bank_details": "Shop gửi khi gọi xác nhận",
        },
        "#pay-cod, #pay-bank",
    )
    draft("inspection", "Kiểm hàng", {"cod_check_before_payment": True}, "#pay-cod")
    draft(
        "confirmation",
        "Xác nhận đơn",
        {"phone_confirmation_before_delivery": True},
        "order success",
    )
    evidence, notes = [], []
    for row in rows:
        pid = str(row["id"])
        for line in row.get("desc", "").splitlines():
            line = line.strip()
            if not line:
                continue
            if re.search(
                "đổi trả|bảo hành|từ chối nhận|hoàn tiền", line, re.IGNORECASE
            ) and not line.lower().rstrip(" :").endswith(("bảo hành", "cam kết")):
                channel = (
                    "shopee"
                    if "shopee" in line.lower()
                    else "marketplace"
                    if "chính sách sàn" in line.lower()
                    else "unspecified"
                )
                evidence.append(
                    {
                        "product_id": pid,
                        "channel": channel,
                        "source": "desc",
                        "text": line,
                    }
                )
            if re.search(
                r"không (?:bao gồm|kèm) củ sạc|dây (?:nguồn|sạc)|tặng kèm|kích thước.*\d|loại \d:.*cm|hướng dẫn lắp",
                line,
                re.IGNORECASE,
            ):
                notes.append({"product_id": pid, "source": "desc", "text": line})
        for k, val in row.get("specs", []):
            if "bảo hành" in k.lower():
                evidence.append(
                    {
                        "product_id": pid,
                        "channel": "unspecified",
                        "source": "specs",
                        "text": f"{k}: {val}",
                    }
                )
    return {
        "retrieved_at": retrieved_at,
        "approved_documents": [],
        "drafts": documents,
        "unconfirmed_web_topics": [
            "returns",
            "refunds",
            "warranty",
            "delivery_eta",
            "cancellation",
        ],
        "excluded_product_claims": evidence,
    }, notes


def export(output, cat, docs, notes):
    output.mkdir(exist_ok=True, parents=True)
    by_id = {p["product_id"]: p for p in cat["products"]}
    for file, obj in [
        ("catalog.json", cat),
        ("policies.review.json", docs),
        ("product_notes.review.json", notes),
    ]:
        (output / file).write_text(
            json.dumps(obj, ensure_ascii=False, indent=2) + "\n", encoding="utf8"
        )
    with (output / "variants.csv").open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(
            [
                "Mã sản phẩm",
                "Tên niêm yết",
                "Mã phiên bản",
                "Phân loại",
                "Nhóm bán",
                "Giá VND",
                "Remote",
                "Đồng hồ",
                "Dài (cm)",
                "Pin (mAh)",
                "Tồn kho",
                "Trang",
            ]
        )
        for v in cat["variants"]:
            p = by_id[v["product_id"]]
            features = v["verified_features"]

            def status(key, features=features):
                if key not in features:
                    return "Không áp dụng"
                return {True: "Có", False: "Không", None: "Chưa rõ"}[features[key]]

            values = [
                p["product_id"],
                p["name"],
                v["variant_id"],
                v["label"],
                v["category"],
                v["price_vnd"],
                status("remote"),
                status("clock"),
                v["dimensions"].get("length_cm"),
                features.get("battery_mah"),
                "Chưa rõ",
                p["product_url"],
            ]
            writer.writerow(
                [
                    "'" + x
                    if isinstance(x, str)
                    and x.lstrip().startswith(("=", "+", "-", "@"))
                    else x
                    for x in values
                ]
            )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, default=BASE / "data" / "review")
    args = parser.parse_args()
    with httpx.Client(timeout=20, follow_redirects=True) as client:
        html = client.get(SITE).raise_for_status().text
        url = extract_source(html)
        payload = client.get(url).raise_for_status().json()
    now = datetime.now(UTC).isoformat()
    cat = catalog(payload, url, now)
    docs, notes = policies(html, payload["products"], now)
    export(args.output, cat, docs, notes)
    print(
        cat["catalog_version"],
        len(cat["products"]),
        "products,",
        len(cat["variants"]),
        "variants",
    )


if __name__ == "__main__":
    main()
