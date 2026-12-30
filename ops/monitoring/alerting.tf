resource "grafana_rule_group" "luna" {
  name             = "Luna production"
  folder_uid       = grafana_folder.luna.uid
  interval_seconds = 60

  lifecycle {
    precondition {
      condition     = !(var.enable_alerts || var.enable_log_alerts) || var.email != ""
      error_message = "Set a confirmed email before enabling notifications."
    }
    precondition {
      condition     = !var.enable_alerts || var.enable_checks
      error_message = "Enable probes before uptime alerts."
    }
  }

  dynamic "rule" {
    for_each = local.rules
    content {
      name           = "Luna · ${rule.value.title}"
      uid            = "luna-${rule.key}"
      condition      = "B"
      for            = rule.value.pending
      is_paused      = !(rule.value.logs ? var.enable_log_alerts : var.enable_alerts)
      no_data_state  = "KeepLast"
      exec_err_state = "Error"
      keep_firing_for = contains(keys(local.uptime), rule.key) ? "5m" : (
        contains(["auth", "release", "logs", "usage"], rule.key) || contains(keys(local.limits), rule.key) ? "0s" : "10m"
      )
      labels = { service = "luna-chatbot", env = "production", severity = rule.value.level, incident = rule.key }
      annotations = {
        summary     = "${rule.value.level} · Luna · ${rule.value.title}"
        runbook_url = "https://github.com/Tanh2k8-123/Chatbot_Luna/blob/main/ops/monitoring/README.md"
      }
      data {
        ref_id         = "A"
        datasource_uid = rule.value.logs ? var.loki_uid : var.prometheus_uid
        relative_time_range {
          from = 1800
          to   = 0
        }
        model = jsonencode({
          refId      = "A", expr = rule.value.expr, instant = true, range = false, queryType = "instant",
          intervalMs = 60000, maxDataPoints = 43200,
          datasource = { type = rule.value.logs ? "loki" : "prometheus", uid = rule.value.logs ? var.loki_uid : var.prometheus_uid }
        })
      }
      data {
        ref_id         = "B"
        datasource_uid = "__expr__"
        relative_time_range {
          from = 0
          to   = 0
        }
        model = jsonencode({
          refId      = "B", type = "threshold", expression = "A",
          datasource = { type = "__expr__", uid = "__expr__" }
          conditions = [{
            evaluator = { type = "gt", params = [0] }
            operator  = { type = "and" }, query = { params = ["B"] }
            reducer   = { type = "last", params = [] }, type = "query"
          }]
        })
      }
      dynamic "notification_settings" {
        for_each = grafana_apps_notifications_receiver_v1beta1.owner
        content {
          contact_point   = notification_settings.value.spec.title
          group_by        = ["service", "env", "severity"]
          group_wait      = "30s"
          group_interval  = "5m"
          repeat_interval = contains(keys(local.limits), rule.key) ? "24h" : rule.value.level == "P1" ? "30m" : "4h"
        }
      }
    }
  }
}
