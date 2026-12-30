"""Test the provisioned PromQL and HTTP matchers without a Grafana account."""
import json
import os
import re
import subprocess
from tempfile import TemporaryDirectory
from pathlib import Path

from check_local import export


def main():
    checks, rules = export("checks"), export("rules")
    fixtures = {
        "storefront": '<meta name="luna-api" content="https://tanhchatbot.netlify.app/.netlify/functions">'
                      '<script type="module" src="/luna/luna-widget.js"></script>',
        "live": '{"status":"ok"}',
        "ready": '{"dependencies":{"database":"ok","chat_enabled":true},"status":"ready"}',
    }
    tests = []
    for name, check in checks.items():
        def matches(source):
            return all(re.search(pattern.replace("[[:space:]]", r"\s"), source)
                       for pattern in check["matches"])

        assert matches(fixtures[name])
        assert not matches("service unavailable")
        if name == "ready":
            assert not matches(fixtures[name].replace("true", "false"))
        selector = '{job="luna-' + name + '"}'
        down, missing = rules["down_" + name]["expr"], rules["missing_" + name]["expr"]
        tests.append({
            "interval": "5m",
            "input_series": [{"series": "probe_success" + selector, "values": "1 0 0 1 0 1 1"}],
            "promql_expr_test": [
                {"expr": down, "eval_time": "4m", "exp_samples": []},
                {"expr": down, "eval_time": "5m", "exp_samples": []},
                {"expr": down, "eval_time": "10m", "exp_samples": [{"labels": selector, "value": 1}]},
                {"expr": down, "eval_time": "15m", "exp_samples": []},
                {"expr": down, "eval_time": "20m", "exp_samples": []},
                {"expr": down, "eval_time": "25m", "exp_samples": []},
                {"expr": down, "eval_time": "30m", "exp_samples": [{"labels": selector, "value": 0}]},
                {"expr": missing, "eval_time": "15m", "exp_samples": [{"labels": "{}", "value": 0}]},
                {"expr": missing, "eval_time": "46m", "exp_samples": [{"labels": "{}", "value": 1}]},
            ],
        })
    with TemporaryDirectory() as temp:
        path = Path(temp) / "probes.yaml"
        path.write_text(json.dumps({"tests": tests}), encoding="utf-8")
        subprocess.run([os.getenv("PROMTOOL", "promtool"), "test", "rules", str(path)], check=True)


if __name__ == "__main__":
    main()
