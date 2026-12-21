"""One opt-in contract probe using a synthetic prompt, never a customer message."""

import argparse
import json
import sys

import httpx
from sync_luna import check, settings

FPT = "https://token-api.fpt.ai/v1"
MODEL = "DeepSeek-V4.1-Flash-1214"


def payload(config):
    check(
        config["LLM_PROVIDER"] == "fpt" and config["LLM_BASE_URL"] == FPT,
        "Sai endpoint FPT",
    )
    check(config["LLM_MODEL"] == MODEL, "Sai snapshot DeepSeek")
    check(
        config["LLM_OUTPUT_MODE"] == "json_schema"
        and config["LLM_THINKING"] == "false",
        "Phép thử dùng JSON Schema, thinking=false",
    )
    return {
        "model": MODEL,
        "messages": [
            {
                "role": "system",
                "content": "Phân loại ý định hỏi giá (price), so sánh (compare) hoặc khác (other). Trả về JSON.",
            },
            {"role": "user", "content": "So sánh đèn A và đèn B giúp mình."},
        ],
        "max_tokens": min(64, int(config["MAX_MODEL_OUTPUT_TOKENS"])),
        "stream": False,
        "chat_template_kwargs": {"thinking": False},
        "response_format": {
            "type": "json_schema",
            "json_schema": {
                "name": "luna_probe",
                "strict": True,
                "schema": {
                    "type": "object",
                    "required": ["intent"],
                    "additionalProperties": False,
                    "properties": {
                        "intent": {
                            "type": "string",
                            "enum": ["price", "compare", "other"],
                        }
                    },
                },
            },
        },
    }


def probe(client, config):
    body = payload(config)
    key = config.get("LLM_API_KEY", "").strip()
    check(
        config["LLM_ENABLED"].lower() == "true" and key,
        "Chưa bật LLM hoặc thiếu khóa máy chủ",
    )
    r = client.post(
        FPT + "/chat/completions",
        json=body,
        headers={"Authorization": "Bearer " + key},
        timeout=float(config["MODEL_TIMEOUT_SECONDS"]),
        follow_redirects=False,
    )
    check(
        r.status_code == 200,
        f"FPT HTTP {r.status_code}. Kiểm tra quyền, schema và hạn mức.",
    )
    data = r.json()
    result = data["choices"][0]
    check(result["finish_reason"] == "stop", "Phản hồi chưa hoàn chỉnh")
    check(
        json.loads(result["message"]["content"]) == {"intent": "compare"},
        "Không đạt kiểm tra phân loại",
    )
    return "OK. Có usage." if data.get("usage") else "OK. Cần kiểm tra usage."


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--live", action="store_true", help="Gọi đúng 1 lần tới FPT, có thể tính phí"
    )
    args = parser.parse_args()
    conf = settings()
    try:
        payload(conf)
        print("Cấu hình đúng endpoint, model và chế độ đầu ra.")
        if args.live:
            with httpx.Client() as client:
                print(probe(client, conf))
        else:
            print("Kiểm tra ngoại tuyến. Chưa gọi FPT.")
    except (KeyError, IndexError, TypeError, ValueError, httpx.HTTPError) as err:
        print(
            str(err)
            if type(err) is ValueError
            else f"Lỗi {type(err).__name__} khi kiểm tra FPT",
            file=sys.stderr,
        )
        sys.exit(1)
