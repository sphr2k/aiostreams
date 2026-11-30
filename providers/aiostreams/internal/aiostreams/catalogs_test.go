package aiostreams

import (
	"reflect"
	"testing"
)

func TestCatalogOverridesUseTypeAndPreserveOtherFields(t *testing.T) {
	existing := []any{
		object{"id": "meta.top", "type": "movie", "shuffle": true},
		object{"id": "meta.top", "type": "series", "name": "Old"},
		object{"id": "meta.other", "type": "series", "enabled": true},
	}
	desired := map[string]object{
		"movie/meta.top":   {"name": "Beliebte Filme"},
		"series/meta.top":  {"name": "Beliebte Serien"},
		"series/meta.year": {"enabled": false},
	}
	got := reconcileCatalogEntries(existing, nil, desired)
	want := []any{
		object{"id": "meta.top", "type": "movie", "shuffle": true, "name": "Beliebte Filme"},
		object{"id": "meta.top", "type": "series", "name": "Beliebte Serien"},
		existing[2],
		object{"id": "meta.year", "type": "series", "enabled": false},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %#v, want %#v", got, want)
	}
	got = reconcileCatalogEntries(got, desired, nil)
	want = []any{existing[0], existing[2]}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("after removal: got %#v, want %#v", got, want)
	}
}
