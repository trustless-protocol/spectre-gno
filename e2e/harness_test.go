// Package e2e is the seam-1 acceptance suite (spec § Testing Decisions): it boots the shared
// devnet with devnet/devnet.sh, reads the active network profile (devnet/README.md) and drives both
// chains through their public RPCs only.
package e2e

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Record is the active network profile, the deployment record's successor (format: devnet/README.md).
type Record struct {
	Version int `json:"version"`
	Gno     struct {
		ChainID    string `json:"chain_id"`
		RPC        string `json:"rpc"`
		Validators []struct {
			Name    string `json:"name"`
			Address string `json:"address"`
			PubKey  string `json:"pub_key"`
			Power   int64  `json:"power"`
			RPC     string `json:"rpc"`
		} `json:"validators"`
		Namespace          string            `json:"namespace"`
		GnokeyHome         string            `json:"gnokey_home"`
		GnokeyPasswordFile string            `json:"gnokey_password_file"` // empty: the devnet keys' empty password
		Keys               []GnoKey          `json:"keys"`
		Realms             map[string]string `json:"realms"` // also transfer_address
		Clients            map[string]string `json:"clients"`
		FaucetToken        struct {
			Path, Key, Symbol string
			Decimals          int
		} `json:"faucet_token"`
	} `json:"gno"`
	Ethereum struct {
		ChainID           int64             `json:"chain_id"`
		RPC               string            `json:"rpc"`
		BeaconRPC         string            `json:"beacon_rpc"`
		SyncCommitteeSize int               `json:"sync_committee_size"`
		Contracts         map[string]string `json:"contracts"`
		SpectreCommit     string            `json:"spectre_commit"`
		Keys              []EthKey          `json:"keys"`
		Clients           map[string]string `json:"clients"`
		FaucetToken       struct {
			Address, Symbol string
			Decimals        int
		} `json:"faucet_token"`
	} `json:"ethereum"`
}

type GnoKey struct {
	Name    string `json:"name"`
	Address string `json:"address"`
}

type EthKey struct {
	Name           string `json:"name"`
	Address        string `json:"address"`
	PrivateKeyFile string `json:"private_key_file"`
	Keystore       string `json:"keystore"`      // or an encrypted JSON v3 keystore
	PasswordFile   string `json:"password_file"` // and its password (first line)
	PrivateKey     string `json:"-"`             // read from PrivateKeyFile by EthKey; never set for a keystore
}

// signer is cast's signing flags for k: the keystore and password file paths (the key is never
// decrypted here, so it never reaches a process argument), else the devnet's plain key.
func (k EthKey) signer() []string {
	if k.Keystore != "" {
		return []string{"--keystore", profilePath(k.Keystore), "--password-file", profilePath(k.PasswordFile)}
	}
	return []string{"--private-key", k.PrivateKey}
}

func (r *Record) GnoKey(t *testing.T, name string) GnoKey {
	for _, k := range r.Gno.Keys {
		if k.Name == name {
			return k
		}
	}
	t.Fatalf("no gno key %q in the record", name)
	return GnoKey{}
}

func (r *Record) EthKey(t *testing.T, name string) EthKey {
	for _, k := range r.Ethereum.Keys {
		if k.Name != name {
			continue
		}
		switch {
		case k.Keystore != "" && k.PasswordFile != "":
		case k.PrivateKeyFile != "":
			b, err := os.ReadFile(profilePath(k.PrivateKeyFile))
			if err != nil {
				t.Fatalf("ethereum key %q: %v", name, err)
			}
			k.PrivateKey = strings.TrimSpace(string(b))
		default:
			t.Fatalf("ethereum key %q: neither private_key_file nor keystore + password_file", name)
		}
		return k
	}
	t.Fatalf("no ethereum key %q in the record", name)
	return EthKey{}
}

// gnoPassword is the gnokey password line for stdin.
func gnoPassword(t *testing.T) string {
	t.Helper()
	if record.Gno.GnokeyPasswordFile == "" {
		return "\n"
	}
	b, err := os.ReadFile(profilePath(record.Gno.GnokeyPasswordFile))
	if err != nil {
		t.Fatal(err)
	}
	line, _, _ := strings.Cut(string(b), "\n")
	return line + "\n"
}

var record Record

// TestMain brings the devnet up (a no-op when it already runs; devnet profile only) and loads the
// profile. On any other network the chains and relayers run already: only TestBridgeAcceptance runs
// there (devnetOnly) and it starts and stops nothing.
func TestMain(m *testing.M) {
	if err := boot(); err != nil {
		fmt.Fprintln(os.Stderr, "e2e:", err)
		os.Exit(1)
	}
	os.Exit(m.Run())
}

func boot() error {
	// The tests' gnokey is the scripts' gno toolchain: $GNOROOT/bin first on PATH (devnet/devnet.sh).
	src := exec.Command("bash", "-c", `source ../devnet/devnet.sh && echo "$PATH"`)
	src.Stderr = os.Stderr
	path, err := src.Output()
	if err != nil {
		return fmt.Errorf("PATH from devnet/devnet.sh: %w", err)
	}
	os.Setenv("PATH", strings.TrimSpace(string(path)))
	if network() != "devnet" {
		return loadRecord()
	}
	up := exec.Command("../devnet/devnet.sh", "up")
	up.Stdout, up.Stderr = os.Stderr, os.Stderr
	if err := up.Run(); err != nil {
		return fmt.Errorf("devnet/devnet.sh up: %w", err)
	}
	return loadRecord()
}

// network is SPECTRE_NETWORK, the active profile's network (default devnet).
func network() string {
	if n := os.Getenv("SPECTRE_NETWORK"); n != "" {
		return n
	}
	return "devnet"
}

// devnetOnly skips a test that drives the devnet itself (starts or stops relayers, devnet keys).
func devnetOnly(t *testing.T) {
	if network() != "devnet" {
		t.Skipf("devnet only (SPECTRE_NETWORK=%s)", network())
	}
}

// profilePath resolves a path as the profile format defines it: `~/` is the home directory, a
// relative path is relative to the repository root (the e2e tests run in <repo>/e2e).
func profilePath(p string) string {
	if rest, ok := strings.CutPrefix(p, "~/"); ok {
		home, _ := os.UserHomeDir()
		return filepath.Join(home, rest)
	}
	if filepath.IsAbs(p) {
		return p
	}
	return filepath.Join("..", p)
}

// loadRecord (re)reads the active network profile, e.g. after a path script added entries: the file
// SPECTRE_PROFILE names, else devnet's $SPECTRE_DEVNET_DIR/profile.json or networks/<network>.json.
func loadRecord() error {
	path := os.Getenv("SPECTRE_PROFILE")
	if path == "" && network() == "devnet" {
		path = filepath.Join(devnetDir(), "profile.json")
	} else if path == "" {
		path = filepath.Join("..", "networks", network()+".json")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	record = Record{}
	if err := json.Unmarshal(b, &record); err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	if record.Version != 2 {
		return fmt.Errorf("%s: profile version %d, want 2", path, record.Version)
	}
	return nil
}

var client = &http.Client{Timeout: 10 * time.Second}

// retried makes an HTTP read, retrying transport errors and 429/5xx answers (public testnet
// endpoints time out now and then; Onyx's per-IP rate limit refuses for about a minute) 4 times,
// 5 s to 40 s apart.
func retried(t *testing.T, do func() (*http.Response, error)) *http.Response {
	t.Helper()
	for i := 1; ; i++ {
		resp, err := do()
		if err == nil && resp.StatusCode != http.StatusTooManyRequests && resp.StatusCode < 500 {
			return resp
		}
		if err == nil {
			resp.Body.Close()
			err = fmt.Errorf("%s", resp.Status)
		}
		if i == 5 {
			t.Fatal(err)
		}
		time.Sleep(5 * time.Second << (i - 1))
	}
}

func getJSON(t *testing.T, url string, out any) {
	t.Helper()
	resp := retried(t, func() (*http.Response, error) { return client.Get(url) })
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET %s: %s", url, resp.Status)
	}
	if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
		t.Fatalf("GET %s: %v", url, err)
	}
}

// ethCall makes one Ethereum JSON-RPC call and decodes its result into out.
func ethCall(t *testing.T, method string, out any, params ...any) {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
	resp := retried(t, func() (*http.Response, error) {
		return client.Post(record.Ethereum.RPC, "application/json", bytes.NewReader(body))
	})
	defer resp.Body.Close()
	var r struct {
		Result json.RawMessage `json:"result"`
		Error  *struct{ Message string }
	}
	if err := json.NewDecoder(resp.Body).Decode(&r); err != nil {
		t.Fatalf("%s: %v", method, err)
	}
	if r.Error != nil {
		t.Fatalf("%s: %s", method, r.Error.Message)
	}
	if err := json.Unmarshal(r.Result, out); err != nil {
		t.Fatalf("%s: %v", method, err)
	}
}
