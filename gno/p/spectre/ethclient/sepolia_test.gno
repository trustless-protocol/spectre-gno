package ethclient

import (
	"testing"

	"gno.land/p/spectre/ethgroth16"
	ethgroth16v2 "gno.land/p/spectre/ethgroth16/v2"
)

// The Sepolia capture (fixture_sepolia_test.gno): Gloas, 512-member committees, proofs
// from the committee-512 setup (gno.land/p/spectre/ethgroth16/v2). Expected state roots
// and timestamps are the execution node's (eth_getBlockByHash), fingerprints and
// KeysHash the prover's public inputs, the ENS record the registry's storage.

// spOwner is the ENS registry's records[namehash("eth")].owner on Sepolia (the .eth
// registrar), as eth_getStorageAt answered it: the value the membership proof proves.
const spOwner = "00000000000000000000000057f1887a8bf19b14fc0df6fd9b2acc9af147ea85"

func spReplay(t *testing.T, steps int) *Client {
	c, err := Initialize(ethgroth16v2.Verifier{}, unhex(t, spClientState), unhex(t, spConsensusState))
	if err != nil {
		t.Fatal(err)
	}
	if steps < 0 {
		return c
	}
	if err := c.Update(unhex(t, spRotationHeader)); err != nil {
		t.Fatalf("rotation: %v", err)
	}
	for i := 0; i < steps; i++ {
		if err := c.Update(unhex(t, spSteps[i])); err != nil {
			t.Fatalf("step %d: %v", i, err)
		}
	}
	return c
}

func TestSepoliaChain(t *testing.T) {
	c := spReplay(t, -1)
	if c.State.SyncCommitteeSize != 512 || c.LatestSlot != spCheckpointSlot || c.period(spCheckpointSlot) != spCheckpointPeriod {
		t.Fatalf("created: size %d, latest %d", c.State.SyncCommitteeSize, c.LatestSlot)
	}
	if c.Committees[spCheckpointPeriod].Fingerprint != b32(t, spFingerprintCur) || c.Committees[spCheckpointPeriod+1].Fingerprint != b32(t, spFingerprintNext) {
		t.Error("created committees are not the proven ones")
	}
	if !c.isGloas(spCheckpointSlot) {
		t.Error("the checkpoint is not at Gloas")
	}
	msgs := append([]string{spRotationHeader}, spSteps...)
	for i, m := range msgs {
		if err := c.Update(unhex(t, m)); err != nil {
			t.Fatalf("update %d: %v", i, err)
		}
		u := spUpdates[i]
		con := c.Consensus[u.finalized]
		if c.LatestSlot != u.finalized || con.StateRoot != b32(t, u.stateRoot) || con.Timestamp != u.timestamp {
			t.Errorf("update %d: latest %d, stored %x at %d; node block %d has %s at %d", i, c.LatestSlot, con.StateRoot, con.Timestamp, u.block, u.stateRoot, u.timestamp)
		}
	}
	if len(c.Committees) != 3 || c.Committees[spCheckpointPeriod+2].Fingerprint != b32(t, spFingerprintRotated) {
		t.Error("the rotation did not register the proven committee of the next period")
	}
	if c.LatestSlot != spProofSlot {
		t.Fatalf("latest %d, membership proven at %d", c.LatestSlot, spProofSlot)
	}
	if err := c.VerifyMembership(spProofSlot, unhex(t, spMembershipProof), [][]byte{unhex(t, spPath)}, unhex(t, spOwner)); err != nil {
		t.Errorf("ENS record: %v", err)
	}
}

// KeysHash of the checkpoint committee, computed here from its 512 keys, is the one the
// committee-keys proof was made over.
func TestSepoliaKeysHash(t *testing.T) {
	sc := get(t, get(t, unhex(t, spConsensusState), 4)[0], 1)
	if len(sc) != 512 {
		t.Fatalf("%d keys", len(sc))
	}
	agg := get(t, get(t, unhex(t, spConsensusState), 4)[0], 2)[0]
	if _, kh := CommitteeRootAndKeysHash(sc, agg); kh != b32(t, spKeysHashCur) {
		t.Errorf("KeysHash %x", kh)
	}
	if CommitmentStorageKey(unhex(t, spPath), [32]byte{}) != b32(t, spStorageKey) {
		t.Error("storage key of the ENS record")
	}
}

func TestSepoliaCreateRejections(t *testing.T) {
	cs, con := unhex(t, spClientState), unhex(t, spConsensusState)
	current, next := get(t, con, 4)[0], get(t, con, 5)[0]
	keys := get(t, current, 1)
	forged := append([][]byte{}, keys...)
	forged[300] = edit0(forged[300])
	cases := []struct {
		name   string
		v      Verifier
		cs     []byte
		con    []byte
		expect string
	}{
		{"devnet (size 4) verifier", ethgroth16.Verifier{}, cs, con, "not the verifier's"},
		{"devnet client state under the 512 verifier", ethgroth16v2.Verifier{}, unhex(t, fxClientState), unhex(t, fxConsensusState), "not the verifier's"},
		{"forged key 300", ethgroth16v2.Verifier{}, cs, set(t, con, 4, set(t, current, 1, forged...)), "committee keys proof"},
		{"511 keys", ethgroth16v2.Verifier{}, cs, set(t, con, 4, set(t, current, 1, keys[:511]...)), "wrong size"},
		{"fingerprint of the next committee", ethgroth16v2.Verifier{}, cs, set(t, con, 4, set(t, current, 3, get(t, next, 3)[0])), "committee keys proof"},
		{"proof of the next committee", ethgroth16v2.Verifier{}, cs, set(t, con, 4, set(t, current, 4, get(t, next, 4)[0])), "committee keys proof"},
		{"next committee's aggregate key", ethgroth16v2.Verifier{}, cs, set(t, con, 5, set(t, next, 2, get(t, current, 2)[0])), "committee keys proof"},
	}
	for _, tc := range cases {
		_, err := Initialize(tc.v, tc.cs, tc.con)
		expectErr(t, tc.name, err, tc.expect)
	}
}

func TestSepoliaUpdateRejections(t *testing.T) {
	rot, step := unhex(t, spRotationHeader), unhex(t, spSteps[0])
	next := get(t, rot, 7)[0]
	keys := get(t, next, 1)
	forged := append([][]byte{}, keys...)
	forged[0] = edit0(forged[0])
	nb := get(t, rot, 8)
	fin := get(t, step, 4)
	finalized := get(t, step, 3)[0]
	eb := get(t, finalized, 3)
	current := get(t, unhex(t, spConsensusState), 4)[0] // a valid committee with its own valid proof
	slotsPerPeriod := uint64(8192)

	cases := []struct {
		name   string
		steps  int // -1: on the created client; n: after the rotation and n steps
		msg    []byte
		expect string
	}{
		{"rotation: forged next key", -1, set(t, rot, 7, set(t, next, 1, forged...)), "committee keys proof"},
		{"rotation: another committee with its valid proof", -1, set(t, rot, 7, current), "next sync committee branch"},
		{"rotation: tampered committee branch", -1, set(t, rot, 8, append([][]byte{edit0(nb[0])}, nb[1:]...)...), "next sync committee branch"},
		{"rotation: Electra-depth committee branch", -1, set(t, rot, 8, nb[5:]...), "branch has the wrong depth"},
		{"rotation: step proof of the step update", -1, set(t, rot, 6, get(t, step, 6)[0]), "invalid step proof"},
		{"rotation: committee already registered", 0, setU(t, rot, 1, spUpdates[0].finalized), "already registered"},
		{"step before the rotation", -1, step, "trusted slot"},
		{"step: tampered finality node", 0, set(t, step, 4, append([][]byte{fin[0], edit0(fin[1])}, fin[2:]...)...), "finality branch"},
		{"step: Electra-depth finality branch", 0, set(t, step, 4, fin[2:]...), "wrong depth"},
		{"step: tampered execution branch", 0, set(t, step, 3, set(t, finalized, 3, append([][]byte{edit0(eb[0])}, eb[1:]...)...)), "execution branch"},
		{"step: no rlp header", 0, set(t, step, 9), "does not hash"},
		{"step: rlp of the rotation's block", 0, set(t, step, 9, get(t, rot, 9)[0]), "does not hash"},
		{"step: rlp with a changed byte", 0, set(t, step, 9, edit0(get(t, step, 9)[0])), "does not hash"},
		{"step: step proof of the rotation", 0, set(t, step, 6, get(t, rot, 6)[0]), "invalid step proof"},
		{"step: attested proposer changed", 0, set(t, step, 2, setU(t, get(t, step, 2)[0], 2, 1)), "invalid step proof"},
		{"step: signed in an unregistered period", 0, setU(t, step, 5, spUpdates[1].finalized+3*slotsPerPeriod), "no committee registered"},
		{"step: tampered step proof", 0, edit(t, step, 6, flip(100)), "invalid step proof"},
		{"step replayed", 1, step, "trusted slot"},
	}
	for _, tc := range cases {
		c := spReplay(t, tc.steps)
		latest, n, k := c.LatestSlot, len(c.Consensus), len(c.Committees)
		expectErr(t, tc.name, c.Update(tc.msg), tc.expect)
		if c.LatestSlot != latest || len(c.Consensus) != n || len(c.Committees) != k {
			t.Errorf("%s: state changed", tc.name)
		}
	}
}

func TestSepoliaMembershipRejections(t *testing.T) {
	c := spReplay(t, len(spSteps))
	proof, path, owner := unhex(t, spMembershipProof), [][]byte{unhex(t, spPath)}, unhex(t, spOwner)
	acct, storage := get(t, proof, 1)[0], get(t, proof, 2)[0]
	sp := get(t, storage, 3)
	ap := get(t, acct, 2)
	other := append([]byte{}, unhex(t, spPath)...)
	other[63] ^= 1
	cases := []struct {
		name string
		err  error
		want string
	}{
		{"another owner", c.VerifyMembership(spProofSlot, proof, path, edit0(owner)), "does not match"},
		{"another name", c.VerifyMembership(spProofSlot, proof, [][]byte{other}, owner), "storage key"},
		{"tampered storage node", c.VerifyMembership(spProofSlot, set(t, proof, 2, set(t, storage, 3, append([][]byte{edit0(sp[0])}, sp[1:]...)...)), path, owner), ""},
		{"tampered account node", c.VerifyMembership(spProofSlot, set(t, proof, 1, set(t, acct, 2, append([][]byte{edit0(ap[0])}, ap[1:]...)...)), path, owner), ""},
		{"wrong storage root", c.VerifyMembership(spProofSlot, set(t, proof, 1, set(t, acct, 1, make([]byte, 32))), path, owner), "storage root"},
		{"at the rotation's slot", c.VerifyMembership(spUpdates[0].finalized, proof, path, owner), ""},
		{"unknown slot", c.VerifyMembership(spProofSlot+1, proof, path, owner), "consensus state not found"},
		{"non-membership of the record", c.VerifyNonMembership(spProofSlot, proof, path), "must be zero"},
	}
	for _, tc := range cases {
		expectErr(t, tc.name, tc.err, tc.want)
	}
}
