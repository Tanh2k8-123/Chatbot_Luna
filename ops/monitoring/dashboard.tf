locals {
  panels = [
    ["Kiểm tra ngoài hệ thống · 1 = đạt", "probe_success{job=~\"luna-(live|ready|storefront)\"}", "short", "prometheus"],
    ["POST chat và lỗi · 15 phút", "sum by (status) (count_over_time(${local.http} [15m]))", "short", "loki"],
    ["p50 theo tuyến", "quantile_over_time(0.50, ${local.turns} | unwrap duration_ms | __error__=\"\" [15m]) by (route)", "ms", "loki"],
    ["p95 theo tuyến", "quantile_over_time(0.95, ${local.turns} | unwrap duration_ms | __error__=\"\" [15m]) by (route)", "ms", "loki"],
    ["Lượt cần catalog theo kết quả", "sum by (catalog_result) (count_over_time(${local.catalog} [15m]))", "short", "loki"],
    ["GET thực tế theo kết quả", "sum by (result) (count_over_time({service=\"luna-chatbot\",env=\"production\",event=\"catalog_fetch\"} | json | synthetic=\"false\" [15m]))", "short", "loki"],
    ["p95 GET catalog", "quantile_over_time(0.95, {service=\"luna-chatbot\",env=\"production\",event=\"catalog_fetch\"} | json | unwrap duration_ms | __error__=\"\" [15m]) by (result)", "ms", "loki"],
    ["Lỗi catalog trên số lượt cần tra", "100 * ${local.n.missed} / (${local.n.lookup} > 0)", "percent", "loki"],
    ["M2 theo nhóm fallback và lỗi", "sum by (fallback_group,failed) (count_over_time(${local.m2} [30m]))", "short", "loki"],
    ["M2 quay về M1", "100 * ${local.n.fallback} / (${local.n.agent} > 0)", "percent", "loki"],
    ["FPT · lần gửi theo kết quả", "sum by (result,http_status) (count_over_time(${local.llm} [15m]))", "short", "loki"],
    ["p95 lần gọi FPT gồm xử lý nội bộ", "quantile_over_time(0.95, ${local.llm} | unwrap duration_ms | __error__=\"\" [15m]) by (stage)", "ms", "loki"],
    ["Lần gọi lại model", "sum(sum_over_time(${local.turns} | unwrap model_retries | __error__=\"\" [15m]))", "short", "loki"],
    ["Hạn mức số lượt · UTC", local.latest.request_pct, "percent", "loki"],
    ["Hạn mức USD · UTC", local.latest.budget_pct, "percent", "loki"],
    ["Chưa đối soát · UTC", local.latest.unreconciled_count, "short", "loki"],
    ["USD tính vào hạn mức · UTC", local.latest.reserved_cost_usd, "currencyUSD", "loki"],
    ["USD ước tính từ usage · UTC", local.latest.actual_cost_usd, "currencyUSD", "loki"],
    ["Token đầu vào · UTC", local.latest.actual_input_tokens, "short", "loki"],
    ["Token đầu ra · UTC", local.latest.actual_output_tokens, "short", "loki"],
    ["Lần phát hành và kết quả CI/CD", "{service=\"luna-chatbot\",env=\"production\",event=\"release\"}", "short", "logs"]
  ]
  dashboard = {
    uid           = "luna-production-overview", title = "Luna · Production", timezone = "Asia/Ho_Chi_Minh"
    schemaVersion = 39, refresh = "5m", time = { from = "now-24h", to = "now" }
    links = [
      { type = "link", title = "GitHub Actions", url = "https://github.com/Tanh2k8-123/Chatbot_Luna/actions" },
      { type = "link", title = "Netlify", url = "https://app.netlify.com/projects/tanhchatbot/deploys" }
    ]
    panels = [for i, p in local.panels : {
      id          = i + 1, title = p[0], type = p[3] == "logs" ? "logs" : "timeseries"
      gridPos     = { x = 12 * (i % 2), y = 8 * floor(i / 2), h = 8, w = p[3] == "logs" ? 24 : 12 }
      fieldConfig = { defaults = { unit = p[2] }, overrides = [] }
      datasource  = p[3] == "prometheus" ? { type = "prometheus", uid = var.prometheus_uid } : { type = "loki", uid = var.loki_uid }
      targets     = [{ refId = "A", expr = p[1], queryType = "range", range = true }]
    }]
  }
}
resource "grafana_dashboard" "luna" {
  folder      = grafana_folder.luna.uid
  config_json = jsonencode(local.dashboard)
}
