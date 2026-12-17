package faucetgrc20

import (
	"strconv"
	"strings"
	"testing"
	"time"

	"gno.land/r/nt/grc20reg/v0"
)

const (
	alice = address("g1jg8mtutu9khhfwc4nxmuhcpftf0pajdhfvsqf5")
	bob   = address("g1us8428u2a5satrlxzagqqa5m6vmuze025anjlj")
	carol = address("g1qhuef2450xh7g7na8s865nreu2xw8j84kgkvt5")
)

// testing.SetRealm applies to calls made by the function that set it, hence one helper per caller.
func claimAs(cur realm, caller address) {
	testing.SetRealm(testing.NewUserRealm(caller))
	Faucet(cross(cur))
}

func claimFromRealm(cur realm, pkgPath string) {
	testing.SetRealm(testing.NewCodeRealm(pkgPath))
	Faucet(cross(cur))
}

// mustRefuse runs f, expects a panic containing want, and returns it.
func mustRefuse(t *testing.T, f func(), want string) {
	t.Helper()
	r := revive(f)
	if r == nil {
		t.Fatalf("expected a panic containing %q, got none", want)
	}
	if !strings.Contains(r.(string), want) {
		t.Fatalf("panic %q, want it to contain %q", r, want)
	}
}

func TestGettersAndRegistry(t *testing.T) {
	if FaucetAmount() != 10_000_000 || FaucetWait() != 3600 {
		t.Fatalf("amount %d wait %d", FaucetAmount(), FaucetWait())
	}
	if Token.GetName() != "Spectre Test GRC20" || Token.GetSymbol() != "SGT" || Token.GetDecimals() != 6 {
		t.Fatalf("token %s %s %d", Token.GetName(), Token.GetSymbol(), Token.GetDecimals())
	}
	if NextClaim(carol) != 0 || BalanceOf(carol) != 0 || Allowance(carol, bob) != 0 {
		t.Fatal("fresh address has state")
	}
	// grc20reg v0 keys by <realm path>.<symbol>, whatever the slug.
	if grc20reg.Get("gno.land/r/spectre/faucetgrc20.SGT") != Token {
		t.Fatal("token not registered under gno.land/r/spectre/faucetgrc20.SGT")
	}
	if grc20reg.Get("gno.land/r/spectre/faucetgrc20") != nil {
		t.Fatal("unexpected registry entry under the bare realm path")
	}
}

func TestClaimWaitAndIndependence(cur realm, t *testing.T) {
	start := time.Now().Unix()
	claimAs(cur, alice)
	next := start + 3600
	if BalanceOf(alice) != 10_000_000 || NextClaim(alice) != next {
		t.Fatalf("after claim: balance %d next %d, want 10000000 %d", BalanceOf(alice), NextClaim(alice), next)
	}
	want := "faucet: wait until " + strconv.FormatInt(next, 10)

	// Refused right away and one block before the hour is up (5 s blocks).
	mustRefuse(t, func() { claimAs(cur, alice) }, want)
	testing.SkipHeights(719)
	if time.Now().Unix() != next-5 {
		t.Fatalf("block time %d, want %d", time.Now().Unix(), next-5)
	}
	mustRefuse(t, func() { claimAs(cur, alice) }, want)
	if BalanceOf(alice) != 10_000_000 || NextClaim(alice) != next {
		t.Fatalf("refusal changed state: balance %d next %d", BalanceOf(alice), NextClaim(alice))
	}

	// Another address is not held by alice's wait.
	claimAs(cur, bob)
	if BalanceOf(bob) != 10_000_000 || NextClaim(bob) != next-5+3600 {
		t.Fatalf("bob: balance %d next %d", BalanceOf(bob), NextClaim(bob))
	}

	// Exactly at the next claim time alice claims again.
	testing.SkipHeights(1)
	claimAs(cur, alice)
	if BalanceOf(alice) != 20_000_000 || NextClaim(alice) != next+3600 {
		t.Fatalf("second claim: balance %d next %d", BalanceOf(alice), NextClaim(alice))
	}
	// ...and bob, who claimed later, is still waiting.
	mustRefuse(t, func() { claimAs(cur, bob) }, "faucet: wait until "+strconv.FormatInt(next-5+3600, 10))
	if TotalSupply() != 30_000_000 {
		t.Fatalf("supply %d", TotalSupply())
	}
}

func TestNonUserCallerRefused(cur realm, t *testing.T) {
	const caller = "gno.land/r/spectre/attacker"
	supply := TotalSupply()
	mustRefuse(t, func() { claimFromRealm(cur, caller) }, "faucet: user calls only")
	addr := testing.NewCodeRealm(caller).Address()
	if BalanceOf(addr) != 0 || NextClaim(addr) != 0 || TotalSupply() != supply {
		t.Fatal("refused realm call changed state")
	}
}
