locals {
  http    = "{service=\"luna-chatbot\",env=\"production\",event=\"http_request\",endpoint=\"chat\"} | json | method=\"POST\" | synthetic=\"false\""
  turns   = "${local.http} | replayed=\"false\""
  llm     = "{service=\"luna-chatbot\",env=\"production\",event=\"llm_attempt\"} | json | synthetic=\"false\" | sent=\"true\""
  quota   = "{service=\"luna-chatbot\",env=\"production\",event=\"quota_snapshot\"} | json"
  today   = "${local.quota} | label_format is_today=`{{if eq .day (date \"2006-01-02\" now)}}yes{{else}}no{{end}}` | is_today=\"yes\""
  catalog = "${local.turns} | catalog_needed=\"true\""
  m2      = "${local.turns} | agent_started=\"true\""

  # Every numerator and denominator uses the same window and population.
  counts = {
    chat10    = "${local.http} [10m]"
    failed10  = "${local.http} | failed=\"true\" [10m]"
    chat15    = "${local.http} [15m]"
    failed15  = "${local.http} | failed=\"true\" [15m]"
    turns15   = "${local.turns} [15m]"
    lookup    = "${local.catalog} [15m]"
    missed    = "${local.catalog} | catalog_result!=\"ok\" [15m]"
    agent     = "${local.m2} [30m]"
    fallback  = "${local.m2} | agent_fallback=\"true\" [30m]"
    calls     = "${local.llm} [15m]"
    llm_bad   = "${local.llm} | result!=\"ok\" [15m]"
    llm_auth  = "${local.llm} | http_status=~\"401|403\" [15m]"
    heartbeat = "{service=\"luna-chatbot\",env=\"production\",endpoint=\"health-ready\",event=\"http_request\"} [20m]"
    release   = "{service=\"luna-chatbot\",env=\"production\",event=\"release\"} | json | outcome=~\"failed|degraded\" [30m]"
  }
  n   = { for name, selector in local.counts : name => "(sum(count_over_time(${selector})) or vector(0))" }
  p95 = "quantile_over_time(0.95, ${local.turns} | unwrap duration_ms | __error__=\"\" [15m]) by (service)"
  # UTC day isolates the reset. Display the last reported value, never sum snapshots.
  latest = { for key in ["request_pct", "budget_pct", "actual_requests", "reserved_requests", "actual_input_tokens", "actual_output_tokens", "reserved_cost_usd", "actual_cost_usd", "unreconciled_count"] :
    key => "last_over_time(${local.quota} | ${key}!=\"\" | unwrap ${key} | __error__=\"\" [24h]) by (day)"
  }
  log_rules = {
    chat = ["P1", "Lỗi chat hàng loạt",
    "((${local.n.failed10} / (${local.n.chat10} >= 20)) >= bool 0.20) or ((${local.n.failed15} == bool ${local.n.chat15}) and (${local.n.chat15} >= 5))", "0s"]
    no_catalog = ["P1", "Mọi lượt cần catalog đều lỗi trong 15 phút",
    "(${local.n.missed} == bool ${local.n.lookup}) and (${local.n.lookup} >= 5)", "0s"]
    catalog = ["P2", "Catalog chập chờn",
    "((${local.n.missed} / (${local.n.lookup} >= 10)) >= bool 0.20) * (${local.n.missed} >= bool 3) * (${local.n.missed} < bool ${local.n.lookup})", "0s"]
    latency = ["P2", "p95 chat vượt 8 giây",
    "(max(${local.p95}) > bool 8000) and (${local.n.turns15} >= 20)", "5m"]
    fallback = ["P2", "M2 chuyển về M1 thường xuyên",
    "(${local.n.fallback} / (${local.n.agent} >= 10)) >= bool 0.30", "0s"]
    fpt = ["P2", "Tỷ lệ lỗi FPT cao",
    "((${local.n.llm_bad} / (${local.n.calls} >= 10)) >= bool 0.20) * (${local.n.llm_bad} >= bool 3)", "0s"]
    auth    = ["P2", "FPT từ chối xác thực", "${local.n.llm_auth} >= bool 1", "0s"]
    logs    = ["P2", "Không có log health-ready trong 20 phút", "${local.n.heartbeat} == bool 0", "0s"]
    release = ["P2", "CI/CD lỗi hoặc catalog suy giảm sau phát hành", "${local.n.release} >= bool 1", "0s"]
    usage = ["P2", "Tăng ít nhất 3 lần thiếu usage trong 30 phút",
    "(max_over_time(${local.quota} | unwrap unreconciled_count | __error__=\"\" [30m]) by (day) - min_over_time(${local.quota} | unwrap unreconciled_count | __error__=\"\" [30m]) by (day)) >= bool 3", "0s"]
  }
  limits = { for pair in setproduct(["budget_pct", "request_pct"], [80, 95]) :
    "${pair[0]}_${pair[1]}" => ["P2", "Hạn mức ${pair[0]} đạt ${pair[1]}%", "max(last_over_time(${local.today} | ${pair[0]}!=\"\" | unwrap ${pair[0]} | __error__=\"\" [24h]) by (day)) >= bool ${pair[1]}", "0s"]
  }

  # Probe period is five minutes. Mixed or insufficient samples emit no data,
  # so KeepLast cannot declare a recovery after a single good sample.
  probe_window = { for name in keys(local.checks) :
    name => "probe_success{job=\"luna-${name}\"}[10m]"
  }
  uptime = { for name, samples in local.probe_window : "down_${name}" => [
    "P1", "Kiểm tra ${name} không đạt",
    "(max_over_time(${samples}) == bool 0) and (count_over_time(${samples}) >= 2) and (changes(${samples}) == 0)", "0s"
  ] }
  missing = { for name, check in local.checks : "missing_${name}" => [
    "P2", "Mất probe ${name} trong 15 phút",
    "sum(absent_over_time(probe_success{job=\"luna-${name}\"}[15m])) or vector(0)", "0s"
  ] }
  rules = { for key, definition in merge(local.uptime, local.missing, local.log_rules, local.limits) : key => {
    level = definition[0], title = definition[1], expr = definition[2], pending = definition[3]
    logs  = contains(keys(merge(local.log_rules, local.limits)), key)
  } }
}
