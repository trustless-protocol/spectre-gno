// Command pkgaddr prints the address of a gno package path, by gno's own derivation. Run from the gno
// checkout (its module): cd $GNOROOT && go run <repo>/devnet/pkgaddr/main.go gno.land/r/...
package main

import (
	"fmt"
	"os"

	"github.com/gnolang/gno/gnovm/pkg/gnolang"
)

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: pkgaddr <package path>")
		os.Exit(2)
	}
	fmt.Println(gnolang.DerivePkgBech32Addr(os.Args[1]))
}
