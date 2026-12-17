package ethclient

import (
	"encoding/hex"
	"strings"
	"testing"

	"gno.land/r/spectre/router"
)

// The realm behind the Router on the Sepolia capture (fixture_test.gno, committee 512).
// Verification itself is tested in gno.land/p/spectre/ethclient.

func unhex(t *testing.T, s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func assertAborts(t *testing.T, name, want string, f func()) {
	r := revive(f)
	if r == nil {
		t.Errorf("%s: accepted", name)
		return
	}
	msg := ""
	switch v := r.(type) {
	case string:
		msg = v
	case error:
		msg = v.Error()
	}
	if !strings.Contains(msg, want) {
		t.Errorf("%s: panic %v, want %q", name, r, want)
	}
}

func TestThroughRouter(cur realm, t *testing.T) {
	id := router.CreateClient(cross(cur), ClientType, unhex(t, spClientState), unhex(t, spConsensusState))
	if !strings.HasPrefix(id, "spectre-") || LatestSlot(id) != spCheckpointSlot || LatestCommitteePeriod(id) != spCheckpointPeriod+1 {
		t.Fatalf("created %s at %d", id, LatestSlot(id))
	}
	assertAborts(t, "step before the rotation", "trusted slot", func() {
		router.UpdateClient(cross(cur), id, unhex(t, spSteps[0]))
	})
	router.UpdateClient(cross(cur), id, unhex(t, spRotationHeader))
	if LatestSlot(id) != spUpdates[0].finalized || LatestCommitteePeriod(id) != spCheckpointPeriod+2 {
		t.Fatalf("after rotation: %d", LatestSlot(id))
	}
	for i, s := range spSteps {
		router.UpdateClient(cross(cur), id, unhex(t, s))
		if LatestSlot(id) != spUpdates[i+1].finalized {
			t.Fatalf("after step %d: %d", i, LatestSlot(id))
		}
	}
	assertAborts(t, "replayed step", "trusted slot", func() {
		router.UpdateClient(cross(cur), id, unhex(t, spSteps[len(spSteps)-1]))
	})
	assertAborts(t, "bad create", "committee keys proof", func() {
		con := unhex(t, spConsensusState)
		con[len(con)-1] ^= 1 // last byte of the next committee's committee-keys proof
		router.CreateClient(cross(cur), ClientType, unhex(t, spClientState), con)
	})

	lc := &LightClient{}
	path := [][]byte{unhex(t, spPath)}
	assertAborts(t, "direct membership", "caller is not the router", func() {
		lc.VerifyMembership(cross(cur), id, spProofSlot, unhex(t, spMembershipProof), path, unhex(t, spValue))
	})
	assertAborts(t, "direct update", "caller is not the router", func() {
		lc.UpdateState(cross(cur), id, unhex(t, spSteps[0]))
	})
	assertAborts(t, "direct create", "caller is not the router", func() {
		lc.Initialize(cross(cur), "spectre-99", unhex(t, spClientState), unhex(t, spConsensusState))
	})
}
