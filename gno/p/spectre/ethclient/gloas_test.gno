package ethclient

import (
	"crypto/keccak256"
	"testing"
)

// Gloas light client header rules, ported from Spectre-on-AtomOne's
// gloas_test.go (atomone-hub/atomone modules/spectre, 2e32da7a, Apache-2.0):
// synthetic Merkle branches folded up to a body root, and a real execution
// block header for the RLP. The Gloas update fixture (fixture_gloas_test.gno)
// covers the state-root gindices with a captured devnet chain.

// devnetRawHeader is debug_getRawHeader of block 1156 (0x484) of the Spectre on
// gno Ethereum devnet (geth v1.17.7, Osaka); eth_getBlockByNumber gave the hash,
// state root and timestamp below.
const (
	devnetRawHeader       = "f90276a0b9853a144b6de5f556f57c0c7115368b288a6eb1a011310d537eec2bded7ab23a01dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347948943545177806ed17b9f23f0a21ee5948ecaa776a0f4b7bd03c3b8c2fb69d0c0d733c76daf6a32403ea69856afe6f8d7b306a59672a056e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421a056e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421b901000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000080820484840393870080846b1f933299d883011107846765746888676f312e32372e31856c696e7578a0fd855c1c96fbc472921015477acd077de7e0d159ffcb2b094d6c0d9976c1536d88000000000000000007a056e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b4218080a03c6a7851d5a9fc49e73501d33e07d93bcf6dcafd8c5a6f5688bc1df00092219da0e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
	devnetHeaderHash      = "3a3281f92f0b9b7373e4052aaf385c81a465b26e7961f8468be284ce3983b80d"
	devnetHeaderStateRoot = "f4b7bd03c3b8c2fb69d0c0d733c76daf6a32403ea69856afe6f8d7b306a59672"
	devnetHeaderTimestamp = 0x6b1f9332
)

const (
	tElectraEpoch = 10
	tGloasEpoch   = 20
	tSlotsPerEp   = 32
	tPreGloasSlot = (tElectraEpoch + 1) * tSlotsPerEp
	tGloasSlot    = tGloasEpoch * tSlotsPerEp
)

func gloasClient() *Client {
	forks := make([]Fork, 8)
	for i := range forks {
		forks[i].Version = [4]byte{byte(i), 0, 0, 0}
	}
	forks[5].Epoch, forks[6].Epoch, forks[7].Epoch = tElectraEpoch, tElectraEpoch, tGloasEpoch
	return &Client{State: ClientState{SlotsPerEpoch: tSlotsPerEp, EpochsPerSyncCommitteePeriod: 8, Forks: forks}}
}

func testBranch(n int, seed byte) [][32]byte {
	out := make([][32]byte, n)
	for i := range out {
		out[i] = sha256Pair([32]byte{byte(i), seed}, [32]byte{seed})
	}
	return out
}

// foldBranch is the root leaf and branch prove at gindex (independent of
// verifyBranch: it walks the gindex bits from the top).
func foldBranch(leaf [32]byte, branch [][32]byte, gindex uint64) [32]byte {
	v := leaf
	for i, node := range branch {
		if gindex&(1<<uint(i)) != 0 {
			v = sha256Pair(node, v)
		} else {
			v = sha256Pair(v, node)
		}
	}
	return v
}

// gloasFormat is a Gloas-format finalized header at slot whose block hash is
// the devnet header's, proven at the gindex of the slot's fork and padded to
// 11 nodes, with the header's RLP.
func gloasFormat(t *testing.T, c *Client, slot uint64) headerMsg {
	hash := b32(t, devnetHeaderHash)
	gindex, depth := uint64(executionBlockHashGindexDeneb), 9
	if c.isGloas(slot) {
		gindex, depth = executionBlockHashGindexGloas, 11
	}
	real := testBranch(depth, 2)
	branch := append(make([][32]byte, 11-depth), real...)
	return headerMsg{
		Finalized:          BeaconBlockHeader{Slot: slot, BodyRoot: foldBranch(hash, real, gindex)},
		ExecutionBlockHash: hash[:],
		ExecutionBranch:    branch,
		ExecutionHeaderRLP: unhex(t, devnetRawHeader),
	}
}

func preGloasFormat(slot uint64) headerMsg {
	e := &ExecutionPayloadHeader{FeeRecipient: make([]byte, 20), LogsBloom: make([]byte, 256), BlockNumber: 7, Timestamp: 1000}
	e.StateRoot[0] = 0x11
	branch := testBranch(4, 1)
	return headerMsg{
		Finalized:       BeaconBlockHeader{Slot: slot, BodyRoot: foldBranch(HashExecution(*e), branch, executionPayloadGindex)},
		Execution:       e,
		ExecutionBranch: branch,
	}
}

func TestGloasGindices(t *testing.T) {
	// Depths of the branches the light client sync protocol types.
	for _, tc := range []struct {
		gindex uint64
		depth  int
	}{{finalizedRootGindex, 7}, {nextSyncCommitteeGindex, 6}, {finalizedRootGindexGloas, 9}, {nextSyncCommitteeGindexGloas, 11}, {executionBlockHashGindexDeneb, 9}, {executionBlockHashGindexGloas, 11}} {
		if err := verifyBranch([32]byte{}, make([][32]byte, tc.depth+1), tc.gindex, [32]byte{}); err == nil || err.Error() != "ethclient: branch has the wrong depth" {
			t.Errorf("gindex %d: depth is not %d", tc.gindex, tc.depth)
		}
	}
	// Deneb body: execution_payload (25) then block_hash, field 12 of 17 padded to 32.
	if executionBlockHashGindexDeneb != executionPayloadGindex*32+12 {
		t.Errorf("deneb block hash gindex")
	}
	c := gloasClient()
	if c.isGloas(tGloasSlot-1) || !c.isGloas(tGloasSlot) {
		t.Errorf("gloas boundary")
	}
	if c.forkVersion(tGloasEpoch) != [4]byte{7, 0, 0, 0} || c.forkVersion(tGloasEpoch-1) != [4]byte{6, 0, 0, 0} {
		t.Errorf("gloas fork version")
	}
}

func TestGloasFinalizedExecution(t *testing.T) {
	c := gloasClient()
	wantRoot := b32(t, devnetHeaderStateRoot)
	for _, slot := range []uint64{tGloasSlot, tGloasSlot + 100, tPreGloasSlot} {
		root, ts, err := c.finalizedExecution(gloasFormat(t, c, slot))
		if err != nil || root != wantRoot || ts != devnetHeaderTimestamp {
			t.Errorf("gloas format at slot %d: %v %x %d", slot, err, root, ts)
		}
	}
	root, ts, err := c.finalizedExecution(preGloasFormat(tPreGloasSlot))
	if err != nil || root[0] != 0x11 || ts != 1000 {
		t.Errorf("pre-gloas format: %v", err)
	}

	cases := []struct {
		name   string
		h      headerMsg
		expect string
	}{}
	add := func(name string, slot uint64, f func(h *headerMsg), expect string) {
		h := gloasFormat(t, c, slot)
		f(&h)
		cases = append(cases, struct {
			name   string
			h      headerMsg
			expect string
		}{name, h, expect})
	}
	add("wrong block hash", tGloasSlot, func(h *headerMsg) { h.ExecutionBlockHash = append([]byte{h.ExecutionBlockHash[0] ^ 1}, h.ExecutionBlockHash[1:]...) }, "execution branch")
	add("tampered branch node", tGloasSlot, func(h *headerMsg) { h.ExecutionBranch[5][0] ^= 1 }, "execution branch")
	add("deneb-depth branch at gloas", tGloasSlot, func(h *headerMsg) { h.ExecutionBranch = h.ExecutionBranch[2:] }, "wrong depth")
	for _, n := range []int{0, 10, 12} {
		add("branch of the wrong length", tGloasSlot, func(h *headerMsg) { h.ExecutionBranch = testBranch(n, 3) }, "wrong depth")
		add("pre-gloas branch of the wrong length", tPreGloasSlot, func(h *headerMsg) { h.ExecutionBranch = testBranch(n, 3) }, "wrong depth")
	}
	add("non-zero padding before gloas", tPreGloasSlot, func(h *headerMsg) { h.ExecutionBranch[0][0] = 1 }, "non-zero padding")
	add("non-zero second padding node", tPreGloasSlot, func(h *headerMsg) { h.ExecutionBranch[1][31] = 1 }, "non-zero padding")
	add("missing rlp", tGloasSlot, func(h *headerMsg) { h.ExecutionHeaderRLP = nil }, "does not hash")
	add("rlp of another header", tGloasSlot, func(h *headerMsg) { h.ExecutionHeaderRLP = rlpL(rlpS(make([]byte, 32))) }, "does not hash")
	add("rlp with a changed byte", tGloasSlot, func(h *headerMsg) { h.ExecutionHeaderRLP[40] ^= 1 }, "does not hash")
	pre := preGloasFormat(tGloasSlot) // a payload header in a Gloas block
	cases = append(cases, struct {
		name   string
		h      headerMsg
		expect string
	}{"payload header from the gloas epoch", pre, "execution payload header in a Gloas block"})
	stray := preGloasFormat(tPreGloasSlot)
	stray.ExecutionHeaderRLP = unhex(t, devnetRawHeader)
	cases = append(cases, struct {
		name   string
		h      headerMsg
		expect string
	}{"rlp beside a payload header", stray, "rlp with a pre-Gloas-format header"})
	for _, tc := range cases {
		_, _, err := c.finalizedExecution(tc.h)
		expectErr(t, tc.name, err, tc.expect)
	}
}

// Gloas-attested headers prove the finalized root at 735 (9 nodes): the
// Electra-depth branch of the captured update is rejected once its attested
// slot (609, epoch 76) is past a Gloas fork set at epoch 76.
func TestGloasAttestedNeedsGloasFinalityBranch(t *testing.T) {
	c := rotated(t)
	c.State.Forks[forkGloas].Epoch = 76
	expectErr(t, "electra finality branch", c.Update(unhex(t, fxStepHeader)), "finality branch: ethclient: branch has the wrong depth")
	c.State.Forks[forkGloas].Epoch = 77 // attested still Fulu
	if err := c.Update(unhex(t, fxStepHeader)); err != nil {
		t.Fatal(err)
	}
}

// --- RLP (test-only encoder) ---

func rlpS(b []byte) []byte {
	if len(b) == 1 && b[0] < 0x80 {
		return b
	}
	return append(rlpHdr(0x80, len(b)), b...)
}

func rlpL(items ...[]byte) []byte {
	var p []byte
	for _, it := range items {
		p = append(p, it...)
	}
	return append(rlpHdr(0xc0, len(p)), p...)
}

func rlpHdr(base byte, n int) []byte {
	if n <= 55 {
		return []byte{base + byte(n)}
	}
	var l []byte
	for x := n; x > 0; x >>= 8 {
		l = append([]byte{byte(x)}, l...)
	}
	return append([]byte{base + 55 + byte(len(l))}, l...)
}

// header12 is an RLP list of 12 one-byte items with a 32-byte state root.
func header12() [][]byte {
	items := make([][]byte, 12)
	for i := range items {
		items[i] = rlpS([]byte{1})
	}
	items[executionHeaderStateRootIndex] = rlpS(make([]byte, 32))
	return items
}

func TestExecutionFromRLP(t *testing.T) {
	raw := unhex(t, devnetRawHeader)
	root, ts, err := executionFromRLP(raw, b32(t, devnetHeaderHash))
	if err != nil || root != b32(t, devnetHeaderStateRoot) || ts != devnetHeaderTimestamp {
		t.Fatalf("devnet header: %v %x %d", err, root, ts)
	}
	// Twelve items are enough; the timestamp is read as a big-endian integer.
	min := header12()
	min[executionHeaderTimestampIndex] = rlpS([]byte{0x01, 0x02})
	if _, ts, err := executionFromRLP(rlpL(min...), keccak256.Sum256(rlpL(min...))); err != nil || ts != 0x0102 {
		t.Errorf("minimal header: %v %d", err, ts)
	}

	hashed := func(name string, raw []byte, expect string) {
		_, _, err := executionFromRLP(raw, keccak256.Sum256(raw))
		expectErr(t, name, err, expect)
	}
	wrong := b32(t, devnetHeaderHash)
	wrong[0] ^= 0xff
	_, _, err = executionFromRLP(raw, wrong)
	expectErr(t, "hash mismatch", err, "does not hash")
	hashed("oversized", make([]byte, maxExecutionHeaderRLPBytes+1), "too long")
	hashed("not a list", rlpS([]byte("scalar")), "malformed")
	hashed("trailing bytes", append(append([]byte{}, raw...), 0), "malformed")
	hashed("too few items", rlpL(header12()[:11]...), "malformed")
	nested := header12()
	nested[5] = rlpL(rlpS([]byte{1}))
	hashed("nested list item", rlpL(nested...), "malformed")
	short := header12()
	short[executionHeaderStateRootIndex] = rlpS(make([]byte, 31))
	hashed("state root of the wrong size", rlpL(short...), "state root has the wrong length")
	lead := header12()
	lead[executionHeaderTimestampIndex] = rlpS([]byte{0, 5})
	hashed("timestamp with a leading zero", rlpL(lead...), "non-canonical")
	big := header12()
	big[executionHeaderTimestampIndex] = rlpS(make([]byte, 9))
	big[executionHeaderTimestampIndex][1] = 1
	hashed("timestamp over 64 bits", rlpL(big...), "non-canonical")
}
