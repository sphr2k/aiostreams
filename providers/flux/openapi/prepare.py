"""Verify the upstream input and project the public read operation for generation."""

import hashlib
import json
import sys

import yaml

SOURCE_SHA256 = "32cff2f6a6ebefae5c2de3e485f439d8e4c8b3612eaccd5f565d57b807b60b6a"
PATH = "/apps/appspecifications/{appname}"

with open(sys.argv[1], "rb") as source:
    content = source.read()
if hashlib.sha256(content).hexdigest() != SOURCE_SHA256:
    sys.exit("Unexpected FluxOS OpenAPI SHA-256")

source = yaml.safe_load(content)
operation = source["paths"][PATH]["get"]
operation["parameters"] = [
    parameter for parameter in operation["parameters"] if parameter["in"] == "path"
]
operation["description"] = "Read public metadata for a published Flux application."
response = operation["responses"]["200"]["content"]["application/json"]
response.pop("example", None)
response["schema"]["properties"] = {
    "status": source["components"]["schemas"]["status"],
    "data": {
        "type": "object",
        "description": "Published application metadata.",
        "properties": {
            "name": {"type": "string"},
            "owner": {"type": "string"},
            "height": {"type": "integer", "format": "int64"},
            "expire": {"type": "integer", "format": "int64"},
            "hash": {"type": "string"},
        },
    },
}
result = {
    "openapi": source["openapi"],
    "info": {key: source["info"][key] for key in ("title", "version", "license")},
    "servers": [{"url": "https://api.runonflux.io"}],
    "paths": {PATH: {"get": operation}},
}
print(json.dumps(result, indent=2))
