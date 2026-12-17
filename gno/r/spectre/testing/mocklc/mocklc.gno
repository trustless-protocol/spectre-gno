// Package mocklc is a test light client for the Router realm (client type
// "mocklc"). It accepts every proof except the bytes "bad" and records what it
// was asked to verify. Never deploy it on a real network: any client of this
// type lets anyone forge packets.
package mocklc

import (
	"encoding/binary"
	"errors"

	"gno.land/p/spectre/ibc"
	"gno.land/r/spectre/router"
)

const routerPath = "gno.land/r/spectre/router"

type state struct {
	Height    uint64
	Timestamp uint64 // nanoseconds
	Frozen    bool
}

// LightClient implements ibc.LightClient.
type LightClient struct{}

var (
	lc      = &LightClient{}
	clients = map[string]*state{}

	// Last verification request, for tests.
	LastHeight uint64
	LastPath   [][]byte
	LastValue  []byte
)

func init(cur realm) {
	router.RegisterLightClient(cross(cur), "mocklc", lc)
}

func assertRouter(cur realm) {
	if cur.Previous().PkgPath() != routerPath {
		panic("caller is not the router")
	}
}

func get(clientID string) *state {
	s, ok := clients[clientID]
	if !ok {
		panic("unknown client " + clientID)
	}
	return s
}

// decode reads u64be(height) ‖ u64be(timestamp ns).
func decode(bz []byte) (*state, error) {
	if len(bz) != 16 {
		return nil, errors.New("mocklc: want 16 bytes")
	}
	return &state{Height: binary.BigEndian.Uint64(bz), Timestamp: binary.BigEndian.Uint64(bz[8:])}, nil
}

// Initialize takes clientState = u64be(height) ‖ u64be(timestamp ns); consensusState is ignored.
func (*LightClient) Initialize(cur realm, clientID string, clientState, consensusState []byte) error {
	assertRouter(cur)
	s, err := decode(clientState)
	if err != nil {
		return err
	}
	clients[clientID] = s
	return nil
}

// UpdateState takes the same encoding as Initialize, or "freeze".
func (*LightClient) UpdateState(cur realm, clientID string, clientMsg []byte) error {
	assertRouter(cur)
	s := get(clientID)
	if string(clientMsg) == "freeze" {
		s.Frozen = true
		return nil
	}
	n, err := decode(clientMsg)
	if err != nil {
		return err
	}
	if n.Height <= s.Height {
		return errors.New("mocklc: height must increase")
	}
	s.Height, s.Timestamp = n.Height, n.Timestamp
	return nil
}

func (*LightClient) Status(cur realm, clientID string) string {
	if get(clientID).Frozen {
		return ibc.Frozen
	}
	return ibc.Active
}

func (*LightClient) LatestHeight(cur realm, clientID string) uint64 { return get(clientID).Height }

// TimestampAtHeight returns the latest timestamp for any height up to the latest.
func (*LightClient) TimestampAtHeight(cur realm, clientID string, height uint64) (uint64, error) {
	s := get(clientID)
	if height > s.Height {
		return 0, errors.New("mocklc: consensus state not found")
	}
	return s.Timestamp, nil
}

func (*LightClient) VerifyMembership(cur realm, clientID string, height uint64, proof []byte, path [][]byte, value []byte) error {
	assertRouter(cur)
	LastHeight, LastPath, LastValue = height, path, value
	if string(proof) == "bad" {
		return errors.New("mocklc: bad proof")
	}
	return nil
}

func (*LightClient) VerifyNonMembership(cur realm, clientID string, height uint64, proof []byte, path [][]byte) error {
	assertRouter(cur)
	LastHeight, LastPath, LastValue = height, path, nil
	if string(proof) == "bad" {
		return errors.New("mocklc: bad proof")
	}
	return nil
}
