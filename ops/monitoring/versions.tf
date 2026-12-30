terraform {
  required_version = ">= 1.8"
  required_providers {
    grafana = {
      source  = "grafana/grafana"
      version = "5.3.0"
    }
  }
}
