"""Run the real LogQL against synthetic data in a disposable loopback Loki only."""
import json
import os
import subprocess
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import build_opener, ProxyHandler, HTTPRedirectHandler, Request

ROOT = Path(__file__).parent
LOKI = "http://127.0.0.1:13201/loki/api/v1/"
RUN = "test-" + uuid.uuid4().hex


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


local = build_opener(ProxyHandler({}), NoRedirect())


def export(key):
    env = dict(os.environ, TF_VAR_loki_uid="logs", TF_VAR_prometheus_uid="prom")
    out = subprocess.check_output(
        [os.getenv("TF_BIN", "terraform"), "console", "-no-color"],
        input=f"jsonencode(local.{key})\n".encode(), cwd=ROOT, env=env,
    )
    return json.loads(json.loads(out.decode()))


def query(expr, logs=False):
    q = expr.replace('service="luna-chatbot"', f'service="{RUN}"')
    path = "query_range" if logs else "query"
    with local.open(LOKI + path + "?" + urlencode({"query": q}), timeout=8) as resp:
        return json.load(resp)["data"]["result"]


def push(event, entries, endpoint="chat"):
    now = time.time_ns()
    payload = {"streams": [{
        "stream": {"service": RUN, "env": "production", "event": event, "endpoint": endpoint},
        "values": [[str(now - (len(entries) - i) * 1000000), json.dumps(row)]
                   for i, row in enumerate(entries)],
    }]}
    req = Request(LOKI + "push", data=json.dumps(payload).encode(), headers={"Content-Type": "application/json"})
    with local.open(req, timeout=5) as resp:
        assert resp.status == 204


def main():
    rules = export("rules")
    dashboard = export("dashboard")

    def evaluate(key, expected):
        rows = query(rules[key]["expr"])
        actual = [float(r["value"][1]) for r in rows]
        assert actual == expected, (key, expected, actual)

    evaluate("logs", [1])
    evaluate("chat", [])
    push("http_request", [{"status": 200}], "health-ready")
    push("http_request", [
        {"method": "POST", "status": 503 if i < 4 else 200, "failed": i < 4,
         "replayed": False, "synthetic": False, "duration_ms": 8300, "agent_started": i < 10,
         "agent_fallback": i < 3, "catalog_needed": i < 10,
         "catalog_result": "source_error" if i < 3 else "ok"}
        for i in range(20)
    ] + [{"method": "POST", "status": 200, "synthetic": True}] * 30)
    push("llm_attempt", [{"sent": True, "synthetic": False, "result": "timeout" if i < 3 else "ok",
                          "http_status": 401 if i == 0 else 200} for i in range(10)])
    day = datetime.now(timezone.utc).date().isoformat()
    push("quota_snapshot", [{"day": day, "request_pct": 80, "budget_pct": 95, "unreconciled_count": n}
                            for n in (0, 3)])
    push("release", [{"outcome": "degraded"}], "ci")
    for key, rule in rules.items():
        if rule["logs"]:
            evaluate(key, [0] if key in ("logs", "no_catalog", "request_pct_95") else [1])
    for panel in dashboard["panels"]:
        if panel["datasource"]["type"] == "loki":
            query(panel["targets"][0]["expr"], panel["type"] == "logs")
    push("http_request", [{"method": "POST", "status": 200, "failed": False,
                           "catalog_needed": True, "catalog_result": "ok", "agent_started": True,
                           "agent_fallback": False, "replayed": False, "synthetic": False}] * 50)
    for key in ("chat", "catalog", "fallback"):
        evaluate(key, [0])
    print("Local Loki: all log rules, dashboard queries, synthetic exclusion and recovery passed.")


if __name__ == "__main__":
    main()
