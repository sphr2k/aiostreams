terraform {
  backend "s3" {
    bucket = "aiostreams-tofu-state"
    key    = "prd/terraform.tfstate"
    region = "auto"

    endpoints = {
      s3 = "https://456d2dfa5fb8925920dcfc42d77b3604.r2.cloudflarestorage.com"
    }

    use_lockfile                = true
    use_path_style              = true
    skip_credentials_validation = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    skip_metadata_api_check     = true
    skip_s3_checksum            = true
  }
}
