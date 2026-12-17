package ethclient

import (
	"encoding/hex"
	"strings"
	"testing"

	"gno.land/r/spectre/router"
)

// The realm behind the Router: ticket 09's devnet capture (fixture_test.gno)
// through CreateClient and UpdateClient. Membership verification itself is
// tested in gno.land/p/spectre/ethclient: the captured packet names its gno
// client "t09-gno-0", which no router-assigned id can match.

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
	id := router.CreateClient(cross(cur), ClientType, unhex(t, fxClientState), unhex(t, fxConsensusState))
	if !strings.HasPrefix(id, "spectre-") || LatestSlot(id) != 512 || LatestCommitteePeriod(id) != 9 {
		t.Fatalf("created %s at %d", id, LatestSlot(id))
	}
	// Rejected update: the step header does not build on the checkpoint.
	assertAborts(t, "update not on the latest slot", "trusted slot", func() {
		router.UpdateClient(cross(cur), id, unhex(t, fxStepHeader))
	})
	router.UpdateClient(cross(cur), id, unhex(t, fxRotationHeader))
	if LatestSlot(id) != 576 || LatestCommitteePeriod(id) != 10 {
		t.Fatalf("after rotation: %d", LatestSlot(id))
	}
	router.UpdateClient(cross(cur), id, unhex(t, fxStepHeader))
	if LatestSlot(id) != 592 {
		t.Fatalf("after step: %d", LatestSlot(id))
	}
	assertAborts(t, "replayed step", "trusted slot", func() {
		router.UpdateClient(cross(cur), id, unhex(t, fxStepHeader))
	})
	assertAborts(t, "bad create", "committee keys proof", func() {
		con := unhex(t, fxConsensusState)
		con[len(con)-1] ^= 1 // last byte of the next committee's committee-keys proof
		router.CreateClient(cross(cur), ClientType, unhex(t, fxClientState), con)
	})

	if LatestSlot("spectre-99") != 0 || LatestCommitteePeriod("spectre-99") != 0 {
		t.Errorf("unknown client id: want 0")
	}

	// Only the router may call the light client.
	lc := &LightClient{}
	path := [][]byte{unhex(t, fxPath)}
	assertAborts(t, "direct membership", "caller is not the router", func() {
		lc.VerifyMembership(cross(cur), id, 592, unhex(t, fxMembershipProof), path, unhex(t, fxCommitment))
	})
	assertAborts(t, "direct non-membership", "caller is not the router", func() {
		lc.VerifyNonMembership(cross(cur), id, 592, unhex(t, fxMembershipProof), path)
	})
	assertAborts(t, "direct update", "caller is not the router", func() {
		lc.UpdateState(cross(cur), id, unhex(t, fxStepHeader))
	})
	assertAborts(t, "direct create", "caller is not the router", func() {
		lc.Initialize(cross(cur), "spectre-99", unhex(t, fxClientState), unhex(t, fxConsensusState))
	})
}
