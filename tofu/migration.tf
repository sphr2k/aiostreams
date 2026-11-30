import {
  to = flux_service.stream
  id = "aiostreams14"
}

removed {
  from = flux_app.stream
  lifecycle {
    destroy = false
  }
}

removed {
  from = terraform_data.trakt_profile
  lifecycle {
    destroy = false
  }
}

removed {
  from = terraform_data.newznab_profile
  lifecycle {
    destroy = false
  }
}
