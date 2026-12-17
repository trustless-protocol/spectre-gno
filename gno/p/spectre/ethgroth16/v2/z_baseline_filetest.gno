// Baseline for the gas filetests: import, setup and an early length rejection.
package main

import "gno.land/p/spectre/ethgroth16/v2"

func main() {
	proof := []byte("\x00")
	var input [3][32]byte
	if err := ethgroth16.VerifyStep(proof, input); err == nil {
		panic("accepted")
	}
	println("ok")
}

// Output:
// ok

// Gas:
// 475204
