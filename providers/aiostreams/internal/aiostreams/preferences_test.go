package aiostreams

import (
	"context"
	"testing"

	"github.com/hashicorp/terraform-plugin-framework/types"
)

func TestStreamPreferencesPatch(t *testing.T) {
	ctx := context.Background()
	want := streamPreferencesState{
		PreferredLanguages:   types.ListValueMust(types.StringType, nil),
		PreferredResolutions: types.ListNull(types.StringType),
		RequiredResolutions:  types.ListNull(types.StringType),
		PreferredVisualTags:  types.ListNull(types.StringType),
		ExcludedVisualTags:   types.ListNull(types.StringType),
		PreferredAudioTags:   types.ListNull(types.StringType),
	}
	sort, diagnostics := types.ListValueFrom(ctx, sortCriterionType,
		[]streamSortCriterion{{Key: "language", Direction: "desc"}, {Key: "resolution", Direction: "desc"}})
	if diagnostics.HasError() {
		t.Fatal(diagnostics)
	}
	want.GlobalSort = sort
	config := object{
		"preferredLanguages": []any{"English"},
		"excludedVisualTags": []any{"DV"},
		"sortCriteria": object{
			"global": []any{object{"key": "resolution", "direction": "desc"}},
			"movie":  []any{object{"key": "cached", "direction": "desc"}},
		},
	}
	changed, diagnostics := want.patch(ctx, config)
	if !changed || diagnostics.HasError() {
		t.Fatalf("patch changed = %v, diagnostics = %v", changed, diagnostics)
	}
	if !contains(config, object{
		"preferredLanguages": []string{},
		"excludedVisualTags": []string{"DV"},
		"sortCriteria": object{
			"global": []streamSortCriterion{{Key: "language", Direction: "desc"}, {Key: "resolution", Direction: "desc"}},
			"movie":  []any{object{"key": "cached", "direction": "desc"}},
		},
	}) {
		t.Fatalf("unexpected patch: %#v", config)
	}

	equivalent := object{"sortCriteria": object{"global": []any{
		object{"key": "language", "direction": "desc"},
		object{"key": "resolution", "direction": "desc"},
	}}}
	changed, diagnostics = want.patch(ctx, equivalent)
	if changed || diagnostics.HasError() {
		t.Fatalf("matching settings trigger a write: changed = %v, diagnostics = %v", changed, diagnostics)
	}
}
