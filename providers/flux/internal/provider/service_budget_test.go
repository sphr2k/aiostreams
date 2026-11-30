package provider

import (
	"testing"

	"github.com/hashicorp/terraform-plugin-framework/types"
)

func TestOperationBudgetsRequireSeparateOptIn(t *testing.T) {
	state := serviceState{Budget: types.Float64Value(2)}
	if state.operationBudget("register") != 2 || state.operationBudget("update") != 0 {
		t.Fatal("registration budget must not authorize paid in-place updates")
	}
	state.UpdateBudget = types.Float64Value(1)
	if state.operationBudget("update") != 1 || state.operationBudget("expire") != 0 {
		t.Fatal("in-place update budget must not authorize a paid cancellation")
	}
}
