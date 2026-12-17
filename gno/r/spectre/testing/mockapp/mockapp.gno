// Package mockapp is a test IBC v2 application on port "mockapp" for the
// Router realm. It records every callback; a payload value "fail" makes the
// receive fail.
package mockapp

import (
	"strconv"

	"gno.land/p/spectre/ibc"
	"gno.land/r/spectre/router"
)

const (
	Port       = "mockapp"
	routerPath = "gno.land/r/spectre/router"
)

// App implements ibc.App.
type App struct{}

var (
	app = &App{}
	// Log records callbacks as "<kind>:<sequence>[:<ack>]", for tests.
	Log []string
)

func init(cur realm) {
	router.RegisterApp(cross(cur), Port, app)
}

// Send sends value from port mockapp on clientID.
func Send(cur realm, clientID string, timeoutTimestamp uint64, value []byte) uint64 {
	return router.SendPacket(cross(cur), clientID, timeoutTimestamp,
		ibc.Payload{Port, Port, "v1", "application/octet-stream", value})
}

func assertRouter(cur realm) {
	if cur.Previous().PkgPath() != routerPath {
		panic("caller is not the router")
	}
}

func (*App) OnRecvPacket(cur realm, src, dst string, seq uint64, payload ibc.Payload, relayer address) ibc.RecvResult {
	assertRouter(cur)
	if string(payload.Value) == "fail" {
		return ibc.RecvResult{Status: ibc.RecvFailure}
	}
	Log = append(Log, "recv:"+strconv.FormatUint(seq, 10))
	return ibc.RecvResult{Status: ibc.RecvSuccess, Acknowledgement: []byte("ok")}
}

func (*App) OnAcknowledgementPacket(cur realm, src, dst string, seq uint64, ack []byte, payload ibc.Payload, relayer address) error {
	assertRouter(cur)
	Log = append(Log, "ack:"+strconv.FormatUint(seq, 10)+":"+string(ack))
	return nil
}

func (*App) OnTimeoutPacket(cur realm, src, dst string, seq uint64, payload ibc.Payload, relayer address) error {
	assertRouter(cur)
	Log = append(Log, "timeout:"+strconv.FormatUint(seq, 10))
	return nil
}
