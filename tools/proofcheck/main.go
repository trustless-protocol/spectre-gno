// Command proofcheck verifies a Router-realm abci_query proof fixture with
// tm2's own proof runtime (ics23:bptree then ics23:simple) against the app hash
// of the following block, as SpectreClient must.
//
// Usage: go run . ../../testdata/gno-devnet/router-commitment
package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	"github.com/gnolang/gno/tm2/pkg/crypto/merkle"
	"github.com/gnolang/gno/tm2/pkg/store/rootmulti"
)

type query struct {
	Result struct {
		Response struct {
			Key, Value string
			Height     string
			Proof      struct {
				Ops []struct{ Type, Key, Data string } `json:"ops"`
			}
		} `json:"response"`
	} `json:"result"`
}

type block struct {
	Result struct {
		Block struct {
			Header struct {
				AppHash string `json:"app_hash"`
			} `json:"header"`
		} `json:"block"`
	} `json:"result"`
}

func load(dir, name string, v any) {
	bz, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		panic(err)
	}
	if err := json.Unmarshal(bz, v); err != nil {
		panic(err)
	}
}

func b64(s string) []byte {
	bz, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		panic(err)
	}
	return bz
}

func check(dir, q, b string, present bool) error {
	var qr query
	var br block
	load(dir, q, &qr)
	load(dir, b, &br)
	r := qr.Result.Response
	proof := &merkle.Proof{}
	for _, op := range r.Proof.Ops {
		proof.Ops = append(proof.Ops, merkle.ProofOp{Type: op.Type, Key: b64(op.Key), Data: b64(op.Data)})
	}
	kp := merkle.KeyPath{}.AppendKey([]byte("main"), merkle.KeyEncodingURL).AppendKey(b64(r.Key), merkle.KeyEncodingHex)
	root := b64(br.Result.Block.Header.AppHash)
	prt := rootmulti.DefaultProofRuntime()
	if present {
		return prt.VerifyValue(proof, root, kp.String(), b64(r.Value))
	}
	return prt.VerifyAbsence(proof, root, kp.String())
}

func main() {
	dir := os.Args[1]
	if err := check(dir, "abci_query.json", "block.json", true); err != nil {
		fmt.Println("membership: FAIL", err)
		os.Exit(1)
	}
	fmt.Println("membership: ok")
	if err := check(dir, "abci_query_absent.json", "block_absent.json", false); err != nil {
		fmt.Println("non-membership: FAIL", err)
		os.Exit(1)
	}
	fmt.Println("non-membership: ok")
	// Fail closed check: the membership proof must not verify against the wrong root.
	if err := check(dir, "abci_query.json", "block_absent.json", true); err == nil {
		fmt.Println("wrong root accepted")
		os.Exit(1)
	}
	fmt.Println("wrong root rejected: ok")
}
