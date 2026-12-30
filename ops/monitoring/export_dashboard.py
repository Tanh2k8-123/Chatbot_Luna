"""Generate an importable dashboard without reading credentials or connecting to Grafana."""
import json
import sys

from check_local import ROOT, export


def main():
    dashboard = export("dashboard")
    dashboard["__inputs"] = []
    for ds, label in [("loki", "Loki"), ("prometheus", "Prometheus")]:
        key = "DS_" + ds.upper()
        dashboard["__inputs"].append({
            "name": key, "label": label, "type": "datasource", "pluginId": ds, "pluginName": label
        })
        for panel in dashboard["panels"]:
            if panel["datasource"]["type"] == ds:
                panel["datasource"]["uid"] = "${" + key + "}"
    output = ROOT / "dashboard.import.json"
    content = json.dumps(dashboard, indent=2, ensure_ascii=False) + "\n"
    if "--check" in sys.argv:
        if output.read_text(encoding="utf-8") != content:
            raise SystemExit("Regenerate dashboard.import.json")
    else:
        output.write_text(content, encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
