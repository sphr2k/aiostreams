terraform {
  required_version = ">= 1.11"
  required_providers {
    scaleway = {
      source  = "scaleway/scaleway"
      version = "~> 2.0"
    }
  }
}

provider "scaleway" {
  region = "nl-ams"
}

variable "project_id" {
  type = string
}

variable "bucket_name" {
  type = string
}

resource "scaleway_object_bucket" "state" {
  name       = var.bucket_name
  project_id = var.project_id
  region     = "nl-ams"

  lifecycle {
    prevent_destroy = true
  }
}

resource "scaleway_registry_namespace" "overlay" {
  name       = "aiostreams-overlay"
  project_id = var.project_id
  region     = "nl-ams"
  is_public  = false
}

resource "scaleway_iam_application" "storage" {
  name = "aiostreams-overlay-storage"
}

resource "scaleway_iam_policy" "storage" {
  name           = "aiostreams-overlay-storage"
  application_id = scaleway_iam_application.storage.id

  rule {
    project_ids          = [var.project_id]
    permission_set_names = ["ObjectStorageBucketsRead", "ObjectStorageObjectsRead", "ObjectStorageObjectsWrite", "ObjectStorageObjectsDelete"]
  }
}

resource "scaleway_iam_api_key" "storage" {
  application_id     = scaleway_iam_application.storage.id
  default_project_id = var.project_id
}

output "registry_endpoint" {
  value = scaleway_registry_namespace.overlay.endpoint
}

variable "image" {
  type = string
}

variable "secret_key" {
  type      = string
  sensitive = true
}

variable "aiostreams_auth" {
  type      = string
  sensitive = true
}

variable "maintenance" {
  type    = bool
  default = false
}

variable "revision" {
  type    = string
  default = "initial"
}

variable "min_scale" {
  type    = number
  default = 0
}

resource "scaleway_container" "aiostreams" {
  namespace_id                   = "nl-ams/758cc650-e2ca-49d3-a9a8-a083406549ec"
  name                           = "aiostreams"
  image                          = var.image
  region                         = "nl-ams"
  privacy                        = "public"
  sandbox                        = "v2"
  port                           = 3000
  cpu_limit                      = 500
  memory_limit_bytes             = 1000000000
  min_scale                      = var.min_scale
  max_scale                      = 1
  timeout                        = 60
  protocol                       = "http1"
  http_option                    = "redirected"
  enable_default_public_endpoint = true

  environment_variables = {
    BASE_URL                          = "https://aiostreamspoc758cc650-aiostreams.functions.fnc.nl-ams.scw.cloud"
    DATABASE_URI                      = "sqlite://./data/db.sqlite"
    MAINTENANCE                       = tostring(var.maintenance)
    DEPLOYMENT_REVISION               = var.revision
    STATE_BUCKET                      = scaleway_object_bucket.state.name
    S3_ENDPOINT                       = "https://s3.nl-ams.scw.cloud"
    S3_REGION                         = "nl-ams"
    BUILTIN_NZB_GRAB_DISK_CACHE_BYTES = "33554432"
    NZB_SYNC_SECONDS                  = "30"
    REQUEST_HEADER_OVERRIDES          = "file.treasure-maps.com:Mozilla/5.0"
  }

  secret_environment_variables = {
    AIOSTREAMS_AUTH       = var.aiostreams_auth
    SECRET_KEY            = var.secret_key
    AWS_ACCESS_KEY_ID     = scaleway_iam_api_key.storage.access_key
    AWS_SECRET_ACCESS_KEY = scaleway_iam_api_key.storage.secret_key
  }

  lifecycle {
    prevent_destroy = true
  }

  depends_on = [scaleway_iam_policy.storage]
}
