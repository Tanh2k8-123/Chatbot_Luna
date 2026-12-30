variable "probe" {
  type    = string
  default = "Singapore"
}
variable "loki_uid" { type = string }
variable "prometheus_uid" { type = string }
variable "email" {
  type      = string
  sensitive = true
  default   = ""
  validation {
    condition     = var.email == "" || can(regex("^[^@,;[:space:]]+@[^@,;[:space:]]+[.][^@,;[:space:]]+$", var.email))
    error_message = "Use one verified recipient or leave blank for a paused setup."
  }
}
variable "enable_alerts" {
  type    = bool
  default = false
}
variable "enable_log_alerts" {
  type    = bool
  default = false
}
variable "enable_checks" {
  type    = bool
  default = false
}

locals {
  checks = {
    storefront = {
      url = "https://denhocluna.netlify.app/"
      matches = [
        "name=[\"']luna-api[\"'][[:space:]]+content=[\"']https://tanhchatbot[.]netlify[.]app/[.]netlify/functions[\"']",
        "src=[\"']/luna/luna-widget[.]js[\"']"
      ]
    }
    live = {
      url     = "https://tanhchatbot.netlify.app/health/live"
      matches = ["\"status\"[[:space:]]*:[[:space:]]*\"ok\""]
    }
    ready = {
      url = "https://tanhchatbot.netlify.app/health/ready"
      matches = [
        "\"status\"[[:space:]]*:[[:space:]]*\"ready\"",
        "\"database\"[[:space:]]*:[[:space:]]*\"ok\"",
        "\"chat_enabled\"[[:space:]]*:[[:space:]]*true"
      ]
    }
  }
}

resource "grafana_folder" "luna" {
  title = "Luna · Production"
  uid   = "luna-production"
}

data "grafana_synthetic_monitoring_probe" "location" {
  name = var.probe
}

resource "grafana_synthetic_monitoring_check" "http" {
  for_each           = local.checks
  job                = "luna-${each.key}"
  target             = each.value.url
  enabled            = var.enable_checks
  frequency          = 300000
  timeout            = 10000
  probes             = [tonumber(data.grafana_synthetic_monitoring_probe.location.id)]
  alert_sensitivity  = "none"
  basic_metrics_only = true
  settings {
    http {
      method                          = "GET"
      ip_version                      = "V4"
      valid_status_codes              = [200]
      fail_if_not_ssl                 = true
      no_follow_redirects             = true
      fail_if_body_not_matches_regexp = each.value.matches
    }
  }
}

resource "grafana_apps_notifications_receiver_v1beta1" "owner" {
  count = nonsensitive(var.email != "") ? 1 : 0
  metadata {
    uid = "luna-production-email"
  }
  spec {
    title = "luna-production-email"
    email_v1 {
      uid                     = "luna-operator-email"
      addresses               = [var.email]
      disable_resolve_message = false
    }
  }
}
