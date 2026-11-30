package main

import (
	"context"
	"log"

	"github.com/hashicorp/terraform-plugin-framework/providerserver"
	"github.com/local/terraform-provider-aiostreams/internal/aiostreams"
)

var version = "dev"

func main() {
	if err := providerserver.Serve(context.Background(), aiostreams.New(version), providerserver.ServeOpts{
		Address: "registry.opentofu.org/local/aiostreams",
	}); err != nil {
		log.Fatal(err)
	}
}
