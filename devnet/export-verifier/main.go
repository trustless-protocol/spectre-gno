// Command export-verifier writes Groth16Verifier_N<bucket>.sol for an existing
// spectre-prover verifying key, so the deployed verifier pairs with the keys
// proverd loads (no new trusted setup). Run it from the spectre-prover
// checkout, whose go.mod provides the imports:
//
//	cd ../prover && go run <this file> bin/n4/vk.bin [bucket, default 4] > Groth16Verifier_N4.sol
package main

import (
	"fmt"
	"os"
	"strconv"

	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark/backend/groth16"
	"github.com/consensys/gnark/logger"
	prover "github.com/decentrio/spectre-prover/gnark"
)

func main() {
	bucket := 4
	if len(os.Args) > 2 {
		n, err := strconv.Atoi(os.Args[2])
		if err != nil || n <= 0 {
			fmt.Fprintln(os.Stderr, "export-verifier: bucket must be a positive integer")
			os.Exit(2)
		}
		bucket = n
	}
	if err := run(os.Args[1], bucket); err != nil {
		fmt.Fprintln(os.Stderr, "export-verifier:", err)
		os.Exit(1)
	}
}

func run(vkPath string, bucket int) error {
	logger.Disable() // gnark logs to stdout, which carries the Solidity source
	f, err := os.Open(vkPath)
	if err != nil {
		return err
	}
	defer f.Close()
	vk := groth16.NewVerifyingKey(ecc.BN254)
	if _, err := vk.ReadFrom(f); err != nil {
		return err
	}
	// The same call spectre-prover's setup-circuits uses for its verifiers.
	sol, err := prover.SolidityVerifier(vk, bucket)
	if err != nil {
		return err
	}
	_, err = os.Stdout.Write(sol)
	return err
}
