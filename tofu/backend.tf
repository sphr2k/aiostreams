terraform {
  backend "s3" {
    bucket       = "aiostreams-tofu-state-758cc650"
    key          = "deployment/terraform.tfstate"
    region       = "nl-ams"
    use_lockfile = true

    endpoints = {
      s3 = "https://s3.nl-ams.scw.cloud"
    }

    skip_credentials_validation = true
    skip_requesting_account_id  = true
    skip_region_validation      = true
    skip_metadata_api_check     = true
    skip_s3_checksum            = true
  }
}
