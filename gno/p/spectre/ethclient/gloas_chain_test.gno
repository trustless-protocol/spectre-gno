package ethclient

import (
	"testing"

	"gno.land/p/spectre/ethgroth16"
	"gno.land/p/spectre/ibc"
)

// The Gloas devnet capture (fixture_gloas_test.gno): the client as the relayer created it and
// every update it sent, across the Gloas fork. Expected state roots and timestamps are the
// execution node's (eth_getBlockByHash/Number), not this package's.

func gcReplay(t *testing.T, n int) *Client {
	c, err := Initialize(ethgroth16.Verifier{}, unhex(t, gcClientState), unhex(t, gcConsensusState))
	if err != nil {
		t.Fatal(err)
	}
	for i, u := range gcUpdates[:n] {
		if err := c.Update(unhex(t, u.header)); err != nil {
			t.Fatalf("update %d (attested %d, finalized %d): %v", i, u.attested, u.finalized, err)
		}
	}
	return c
}

func TestGloasDevnetChain(t *testing.T) {
	c := gcReplay(t, 0)
	if c.State.Forks[forkGloas].Epoch*c.State.SlotsPerEpoch != gloasForkSlot {
		t.Fatalf("client state schedules Gloas at epoch %d", c.State.Forks[forkGloas].Epoch)
	}
	var gloasRotation, gloasStep, crossFork bool
	for i, u := range gcUpdates {
		before := c.LatestSlot
		if err := c.Update(unhex(t, u.header)); err != nil {
			t.Fatalf("update %d (attested %d, finalized %d): %v", i, u.attested, u.finalized, err)
		}
		if u.finalized > before {
			con := c.Consensus[u.finalized]
			if c.LatestSlot != u.finalized || con.StateRoot != b32(t, u.stateRoot) || con.Timestamp != u.timestamp {
				t.Errorf("update %d: latest %d, stored %x at %d, want block %d %s at %d", i, c.LatestSlot, con.StateRoot, con.Timestamp, u.block, u.stateRoot, u.timestamp)
			}
		}
		if u.attested >= gloasForkSlot {
			gloasRotation = gloasRotation || u.rotation
			gloasStep = gloasStep || (!u.rotation && u.finalized >= gloasForkSlot)
			crossFork = crossFork || u.finalized < gloasForkSlot
		}
		if u.gloasFormat != (u.attested >= gloasForkSlot) {
			t.Errorf("update %d: Gloas format %v for attested slot %d", i, u.gloasFormat, u.attested)
		}
	}
	if !gloasRotation || !gloasStep {
		t.Errorf("capture lacks a Gloas rotation (%v) or step (%v)", gloasRotation, gloasStep)
	}
	t.Logf("cross-fork update (Gloas attested, pre-Gloas finalized): %v", crossFork)

	gloasRecvs := 0
	for i, r := range gcRecvs {
		p, err := ibc.UnmarshalPacket(unhex(t, r.packet))
		if err != nil {
			t.Fatal(err)
		}
		path := [][]byte{ibc.PacketCommitmentKey(p.SourceClient, p.Sequence)}
		if err := c.VerifyMembership(r.proofHeight, unhex(t, r.proof), path, ibc.CommitPacket(p)); err != nil {
			t.Errorf("recv %d at slot %d: %v", i, r.proofHeight, err)
		}
		if r.proofHeight >= gloasForkSlot {
			gloasRecvs++
			p.Sequence++ // another packet's commitment under the same proof
			if err := c.VerifyMembership(r.proofHeight, unhex(t, r.proof), [][]byte{ibc.PacketCommitmentKey(p.SourceClient, p.Sequence)}, ibc.CommitPacket(p)); err == nil {
				t.Errorf("recv %d: proof accepted for another sequence", i)
			}
		}
	}
	if gloasRecvs == 0 {
		t.Error("capture has no packet proven at a Gloas slot")
	}
}

// gcLast returns the index of the last update matching f.
func gcLast(t *testing.T, f func(i int) bool) int {
	for i := len(gcUpdates) - 1; i >= 0; i-- {
		if f(i) {
			return i
		}
	}
	t.Fatal("no such update in the capture")
	return -1
}

func TestGloasDevnetRejections(t *testing.T) {
	step := gcLast(t, func(i int) bool { return !gcUpdates[i].rotation && gcUpdates[i].finalized >= gloasForkSlot })
	rot := gcLast(t, func(i int) bool { return gcUpdates[i].rotation && gcUpdates[i].attested >= gloasForkSlot })
	sh, rh := unhex(t, gcUpdates[step].header), unhex(t, gcUpdates[rot].header)
	finalized := get(t, sh, 3)[0]
	fin, eb := get(t, sh, 4), get(t, finalized, 3)
	otherRLP := unhex(t, devnetRawHeader)
	otherHash := b32(t, devnetHeaderHash)

	cases := []struct {
		name   string
		at     int // updates applied first
		msg    []byte
		expect string
	}{
		{"Electra-depth finality branch", step, set(t, sh, 4, fin[2:]...), "finality branch: ethclient: branch has the wrong depth"},
		{"tampered finality node", step, set(t, sh, 4, append([][]byte{fin[0], edit0(fin[1])}, fin[2:]...)...), "finality branch"},
		{"tampered execution branch node", step, set(t, sh, 3, set(t, finalized, 3, append([][]byte{eb[0], eb[1], edit0(eb[2])}, eb[3:]...)...)), "execution branch"},
		{"deneb-depth execution branch", step, set(t, sh, 3, set(t, finalized, 3, eb[2:]...)), "wrong depth"},
		{"no rlp header", step, set(t, sh, 9), "does not hash"},
		{"rlp of another block", step, set(t, sh, 9, otherRLP), "does not hash"},
		{"another block hash with its rlp", step, set(t, set(t, sh, 3, set(t, finalized, 4, otherHash[:])), 9, otherRLP), "execution branch"},
		{"rlp with a changed state root", step, set(t, sh, 9, edit0(get(t, sh, 9)[0])), "does not hash"},
		{"payload header beside the block hash", step, set(t, sh, 3, set(t, finalized, 2, []byte{})), "exactly one of execution"},
		{"no execution commitment", step, set(t, sh, 3, set(t, finalized, 4)), "exactly one of execution"},
		{"rotation: Electra-depth committee branch", rot, set(t, rh, 8, get(t, rh, 8)[5:]...), "next sync committee branch: ethclient: branch has the wrong depth"},
		{"rotation: tampered committee branch", rot, set(t, rh, 8, append([][]byte{edit0(get(t, rh, 8)[0])}, get(t, rh, 8)[1:]...)...), "next sync committee branch"},
		{"step proof of another update", step, set(t, sh, 6, get(t, rh, 6)[0]), "invalid step proof"},
	}
	for _, tc := range cases {
		c := gcReplay(t, tc.at)
		latest, n := c.LatestSlot, len(c.Consensus)
		expectErr(t, tc.name, c.Update(tc.msg), tc.expect)
		if c.LatestSlot != latest || len(c.Consensus) != n {
			t.Errorf("%s: state changed", tc.name)
		}
	}
}
