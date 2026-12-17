package mockgrc20

import (
	"strings"
	"testing"
)

const (
	admin = address("g1jg8mtutu9khhfwc4nxmuhcpftf0pajdhfvsqf5")
	user  = address("g1us8428u2a5satrlxzagqqa5m6vmuze025anjlj")
)

// testing.SetRealm applies to calls made by the function that set it, hence one helper per caller.
func mintAs(cur realm, a, to address, amount int64) {
	testing.SetRealm(testing.NewUserRealm(a))
	Mint(cross(cur), to, amount)
}

func transferAs(cur realm, a, to address, amount int64) {
	testing.SetRealm(testing.NewUserRealm(a))
	Transfer(cross(cur), to, amount)
}

func TestMintOnlyOwner(cur realm, t *testing.T) {
	owner = admin // gno test runs init without an origin caller; on chain it is the deployer
	if r := revive(func() { mintAs(cur, user, user, 1) }); r == nil || !strings.Contains(r.(string), "only the owner") {
		t.Fatalf("mint by a non-owner: %v", r)
	}
	if TotalSupply() != 0 {
		t.Fatalf("supply %d after a refused mint", TotalSupply())
	}
	mintAs(cur, admin, user, 1_000_000_000)
	transferAs(cur, user, admin, 400_000_000)
	if BalanceOf(user) != 600_000_000 || BalanceOf(admin) != 400_000_000 || TotalSupply() != 1_000_000_000 {
		t.Fatalf("balances user %d admin %d supply %d", BalanceOf(user), BalanceOf(admin), TotalSupply())
	}
}
