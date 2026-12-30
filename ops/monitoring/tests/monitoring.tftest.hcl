mock_provider "grafana" {
  mock_data "grafana_synthetic_monitoring_probe" {
    defaults = { id = "42", public = true }
  }
}

variables {
  loki_uid       = "logs"
  prometheus_uid = "prom"
}

run "safe_defaults" {
  command = plan
  assert {
    condition = length(grafana_synthetic_monitoring_check.http) == 3 && alltrue([
      for check in grafana_synthetic_monitoring_check.http : !check.enabled && check.frequency == 300000
    ])
    error_message = "No paid checks should start on default config."
  }
  assert {
    condition     = length(grafana_rule_group.luna.rule) == 20 && alltrue([for r in grafana_rule_group.luna.rule : r.is_paused])
    error_message = "Rules must start paused."
  }
  assert {
    condition     = length(grafana_apps_notifications_receiver_v1beta1.owner) == 0 && length(local.dashboard.panels) == 21
    error_message = "Expected no recipients and all panels."
  }
}

run "probe_checks" {
  command = plan
  variables {
    enable_checks = true
    email         = "ops@example.invalid"
    enable_alerts = true
  }
  assert {
    condition     = length([for rule in grafana_rule_group.luna.rule : rule.name if !rule.is_paused]) == 6
    error_message = "Only the 3 uptime and 3 probe freshness rules should be active."
  }
  assert {
    condition     = alltrue([for pattern in local.checks.ready.matches : can(regex(pattern, "{\"status\":\"ready\",\"dependencies\":{\"database\":\"ok\",\"chat_enabled\":true}}"))]) && !alltrue([for pattern in local.checks.ready.matches : can(regex(pattern, "{\"status\":\"ready\",\"dependencies\":{\"database\":\"ok\",\"chat_enabled\":false}}"))])
    error_message = "HTTP 200 with disabled chat is not ready."
  }
}

run "reject_missing_email" {
  command = plan
  variables { enable_log_alerts = true }
  expect_failures = [grafana_rule_group.luna]
}
run "all_enabled" {
  command = plan
  variables {
    enable_checks     = true
    email             = "ops@example.invalid"
    enable_alerts     = true
    enable_log_alerts = true
  }
  assert {
    condition     = alltrue([for rule in grafana_rule_group.luna.rule : !rule.is_paused && length(rule.notification_settings) == 1])
    error_message = "Each active rule needs an explicit destination."
  }
}

run "reject_list_of_recipients" {
  command = plan
  variables { email = "one@example.invalid;two@example.invalid" }
  expect_failures = [var.email]
}

run "reject_alerts_without_probes" {
  command = plan
  variables {
    enable_alerts = true
    email         = "operator@example.invalid"
  }
  expect_failures = [grafana_rule_group.luna]
}
