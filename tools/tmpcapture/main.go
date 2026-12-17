// Command tmpcapture writes, from the beacon API answers an Ethereum fixture recorded
// (eth-gno-fixture's rpc.json), a same-period capture in the format of tmp-circuits'
// ethereum/test/devnetfixture, for its exportproof command: the last finality update,
// signed by the committee of its signature period, which the previous period's light
// client update names. Every expected value is computed here with crypto/sha256; the
// loader recomputes them and checks the BLS signature.
//
//	go run ./tools/tmpcapture testdata/eth-sepolia/rpc.json > capture.json
package main

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"

	bls12381 "github.com/consensys/gnark-crypto/ecc/bls12-381"
)

type beaconHeader struct {
	Slot          string `json:"slot"`
	ProposerIndex string `json:"proposer_index"`
	ParentRoot    string `json:"parent_root"`
	StateRoot     string `json:"state_root"`
	BodyRoot      string `json:"body_root"`
}

type committee struct {
	Pubkeys         []string `json:"pubkeys"`
	AggregatePubkey string   `json:"aggregate_pubkey"`
}

type lcUpdate struct {
	AttestedHeader  struct{ Beacon beaconHeader } `json:"attested_header"`
	FinalizedHeader struct{ Beacon beaconHeader } `json:"finalized_header"`
	FinalityBranch  []string                      `json:"finality_branch"`
	NextCommittee   *committee                    `json:"next_sync_committee"`
	SyncAggregate   struct {
		Bits      string `json:"sync_committee_bits"`
		Signature string `json:"sync_committee_signature"`
	} `json:"sync_aggregate"`
	SignatureSlot string `json:"signature_slot"`
}

func main() {
	if len(os.Args) != 2 {
		fail(fmt.Errorf("usage: tmpcapture rpc.json"))
	}
	raw, err := os.ReadFile(os.Args[1])
	check(err)
	var rec map[string]json.RawMessage
	check(json.Unmarshal(raw, &rec))
	var specAny struct{ Data map[string]any }
	var genesis struct {
		Data struct {
			GVR string `json:"genesis_validators_root"`
		}
	}
	var fin struct{ Data lcUpdate }
	decode(rec, "/eth/v1/config/spec", &specAny)
	spec := struct{ Data map[string]string }{map[string]string{}}
	for k, v := range specAny.Data {
		if str, ok := v.(string); ok { // the scalar entries; lists such as BLOB_SCHEDULE are not needed
			spec.Data[k] = str
		}
	}
	decode(rec, "/eth/v1/beacon/genesis", &genesis)
	decode(rec, "/eth/v1/beacon/light_client/finality_update", &fin)
	u := fin.Data

	slotsPerPeriod := num(spec.Data["SLOTS_PER_EPOCH"]) * num(spec.Data["EPOCHS_PER_SYNC_COMMITTEE_PERIOD"])
	sigSlot := num(u.SignatureSlot)
	period := sigSlot / slotsPerPeriod
	if num(u.AttestedHeader.Beacon.Slot)/slotsPerPeriod != period || num(u.FinalizedHeader.Beacon.Slot)/slotsPerPeriod != period {
		fail(fmt.Errorf("finality update is not within one period"))
	}
	var prev, cur []struct{ Data lcUpdate }
	decode(rec, fmt.Sprintf("/eth/v1/beacon/light_client/updates?start_period=%d&count=1", period-1), &prev)
	decode(rec, fmt.Sprintf("/eth/v1/beacon/light_client/updates?start_period=%d&count=1", period), &cur)
	c := prev[0].Data.NextCommittee // the committee that signs period `period`
	trusted := cur[0].Data.FinalizedHeader.Beacon

	// Domain: DOMAIN_SYNC_COMMITTEE with the fork version at epoch(signature_slot - 1).
	epoch := (sigSlot - 1) / num(spec.Data["SLOTS_PER_EPOCH"])
	version := spec.Data["GENESIS_FORK_VERSION"]
	for _, f := range []string{"ALTAIR", "BELLATRIX", "CAPELLA", "DENEB", "ELECTRA", "FULU", "GLOAS"} {
		if e, ok := spec.Data[f+"_FORK_EPOCH"]; ok && epoch >= num(e) {
			version = spec.Data[f+"_FORK_VERSION"]
		}
	}
	forkData := pair(pad(unhex(version), 32), unhex(genesis.Data.GVR))
	domain := append([]byte{7, 0, 0, 0}, forkData[:28]...)
	signingRoot := pair(headerRoot(u.AttestedHeader.Beacon), domain)

	var keys []byte
	leaves := make([][]byte, len(c.Pubkeys))
	for i, k := range c.Pubkeys {
		keys = append(keys, unhex(k)...)
		leaves[i] = pubkeyRoot(k)
	}
	committeeRoot := pair(merkle(leaves), pubkeyRoot(c.AggregatePubkey))
	trustedRoot := headerRoot(trusted)
	trustedEpoch := num(trusted.Slot) / num(spec.Data["SLOTS_PER_EPOCH"])
	commit := make([]byte, 0, 106)
	commit = append(commit, "TMP_ETH_CONSENSUS_STATE_V1"...) // tmp-circuits types.CommitmentTag
	commit = binary.BigEndian.AppendUint64(commit, trustedEpoch)
	commit = append(append(commit, trustedRoot...), committeeRoot...)
	commit = binary.BigEndian.AppendUint64(commit, period)
	commitment := sha256.Sum256(commit)

	var sig bls12381.G2Affine
	_, err = sig.SetBytes(unhex(u.SyncAggregate.Signature))
	check(err)
	// EIP-2537 G2: x.c0 | x.c1 | y.c0 | y.c1, each left-padded to 64 bytes.
	var eip2537 []byte
	for _, e := range [][48]byte{sig.X.A0.Bytes(), sig.X.A1.Bytes(), sig.Y.A0.Bytes(), sig.Y.A1.Bytes()} {
		eip2537 = append(append(eip2537, make([]byte, 16)...), e[:]...)
	}
	newEpoch := binary.LittleEndian.Uint64(unhex(u.FinalityBranch[0])[:8])

	h := func(b []byte) string { return "0x" + hex.EncodeToString(b) }
	header := func(b beaconHeader) map[string]any {
		return map[string]any{"slot": num(b.Slot), "proposerIndex": num(b.ProposerIndex), "parentRoot": b.ParentRoot, "stateRoot": b.StateRoot, "bodyRoot": b.BodyRoot}
	}
	out := map[string]any{
		"source":    fmt.Sprintf("tools/tmpcapture from %s: finality_update (signature slot %d, period %d) signed by the next_sync_committee of updates?start_period=%d", os.Args[1], sigSlot, period, period-1),
		"trusted":   map[string]any{"commitment": h(commitment[:]), "epoch": trustedEpoch, "finalizedRoot": h(trustedRoot), "period": period},
		"committee": map[string]any{"aggregatePubkeyCompressed": c.AggregatePubkey, "pubkeysCompressed": h(keys)},
		"update": map[string]any{
			"attestedHeader": header(u.AttestedHeader.Beacon), "finalizedHeader": header(u.FinalizedHeader.Beacon),
			"finalityBranch": u.FinalityBranch, "nextPubkeysRoot": h(make([]byte, 32)), "nextSyncCommitteeBranch": []string{},
			"rotate": false, "signature": h(eip2537), "signatureSlot": sigSlot, "syncCommitteeBits": u.SyncAggregate.Bits,
		},
		"expected": map[string]any{
			"currentCommitteeRoot": h(committeeRoot), "domain": h(domain), "finalizedRoot": h(headerRoot(u.FinalizedHeader.Beacon)),
			"newEpoch": newEpoch, "newPeriod": period, "signingRoot": h(signingRoot),
		},
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	check(enc.Encode(out))
}

func headerRoot(b beaconHeader) []byte {
	return merkle([][]byte{u64(num(b.Slot)), u64(num(b.ProposerIndex)), unhex(b.ParentRoot), unhex(b.StateRoot), unhex(b.BodyRoot),
		make([]byte, 32), make([]byte, 32), make([]byte, 32)})
}

func pubkeyRoot(k string) []byte { return pair(pad(unhex(k), 64)[:32], pad(unhex(k), 64)[32:]) }

// merkle is the SSZ root of a power-of-two number of 32-byte leaves.
func merkle(nodes [][]byte) []byte {
	for len(nodes) > 1 {
		next := make([][]byte, len(nodes)/2)
		for i := range next {
			next[i] = pair(nodes[2*i], nodes[2*i+1])
		}
		nodes = next
	}
	return nodes[0]
}

func pair(l, r []byte) []byte { s := sha256.Sum256(append(append([]byte{}, l...), r...)); return s[:] }
func u64(v uint64) []byte     { return pad(binary.LittleEndian.AppendUint64(nil, v), 32) }
func pad(b []byte, n int) []byte {
	return append(append([]byte{}, b...), make([]byte, n-len(b))...)
}

func decode(rec map[string]json.RawMessage, uri string, v any) {
	raw, ok := rec[uri]
	if !ok {
		fail(fmt.Errorf("%s was not recorded", uri))
	}
	check(json.Unmarshal(raw, v))
}

func num(s string) uint64 {
	v, err := strconv.ParseUint(s, 10, 64)
	check(err)
	return v
}

func unhex(s string) []byte {
	b, err := hex.DecodeString(strings.TrimPrefix(s, "0x"))
	check(err)
	return b
}

func check(err error) {
	if err != nil {
		fail(err)
	}
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, "tmpcapture:", err)
	os.Exit(1)
}
