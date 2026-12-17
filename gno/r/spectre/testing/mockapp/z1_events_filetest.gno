// PKGPATH: gno.land/r/spectre/testing/relayer
package relayer

// Events are named and keyed like ibc-go v10's. The encoded_packet_hex and
// encoded_acknowledgement_hex values below are ibc-go's protobuf bytes for
// these packets (tools/vectors).

import (
	"encoding/hex"

	"gno.land/r/spectre/router"
	"gno.land/r/spectre/testing/mockapp"
)

func main(cur realm) {
	cs, _ := hex.DecodeString("0000000000000064" + "112210253e6b7000") // height 100, ts 1234567000s
	id := router.CreateClient(cross(cur), "mocklc", cs, nil)
	router.RegisterCounterparty(cross(cur), id, []byte{0x0a, 0x00}, "gnoland-1")
	mockapp.Send(cross(cur), id, 1234571490, []byte("hello"))
	recv, _ := hex.DecodeString("08071209676e6f6c616e642d311a086d6f636b6c632d3020e2a1d8cc042a360a076d6f636b61707012076d6f636b6170701a02763122186170706c69636174696f6e2f6f637465742d73747265616d2a0470696e67")
	println(router.RecvPacket(cross(cur), recv, []byte("proof"), 100))
}

// Output:
// SUCCESS

// Events:
// [
//   {
//     "type": "create_client",
//     "attrs": [
//       {
//         "key": "client_id",
//         "value": "mocklc-0"
//       },
//       {
//         "key": "client_type",
//         "value": "mocklc"
//       },
//       {
//         "key": "consensus_heights",
//         "value": "0-100"
//       }
//     ],
//     "pkg_path": "gno.land/r/spectre/router"
//   },
//   {
//     "type": "send_packet",
//     "attrs": [
//       {
//         "key": "packet_source_client",
//         "value": "mocklc-0"
//       },
//       {
//         "key": "packet_dest_client",
//         "value": "gnoland-1"
//       },
//       {
//         "key": "packet_sequence",
//         "value": "1"
//       },
//       {
//         "key": "packet_timeout_timestamp",
//         "value": "1234571490"
//       },
//       {
//         "key": "encoded_packet_hex",
//         "value": "080112086d6f636b6c632d301a09676e6f6c616e642d3120e2a1d8cc042a370a076d6f636b61707012076d6f636b6170701a02763122186170706c69636174696f6e2f6f637465742d73747265616d2a0568656c6c6f"
//       }
//     ],
//     "pkg_path": "gno.land/r/spectre/router"
//   },
//   {
//     "type": "recv_packet",
//     "attrs": [
//       {
//         "key": "packet_source_client",
//         "value": "gnoland-1"
//       },
//       {
//         "key": "packet_dest_client",
//         "value": "mocklc-0"
//       },
//       {
//         "key": "packet_sequence",
//         "value": "7"
//       },
//       {
//         "key": "packet_timeout_timestamp",
//         "value": "1234571490"
//       },
//       {
//         "key": "encoded_packet_hex",
//         "value": "08071209676e6f6c616e642d311a086d6f636b6c632d3020e2a1d8cc042a360a076d6f636b61707012076d6f636b6170701a02763122186170706c69636174696f6e2f6f637465742d73747265616d2a0470696e67"
//       }
//     ],
//     "pkg_path": "gno.land/r/spectre/router"
//   },
//   {
//     "type": "write_acknowledgement",
//     "attrs": [
//       {
//         "key": "packet_source_client",
//         "value": "gnoland-1"
//       },
//       {
//         "key": "packet_dest_client",
//         "value": "mocklc-0"
//       },
//       {
//         "key": "packet_sequence",
//         "value": "7"
//       },
//       {
//         "key": "packet_timeout_timestamp",
//         "value": "1234571490"
//       },
//       {
//         "key": "encoded_packet_hex",
//         "value": "08071209676e6f6c616e642d311a086d6f636b6c632d3020e2a1d8cc042a360a076d6f636b61707012076d6f636b6170701a02763122186170706c69636174696f6e2f6f637465742d73747265616d2a0470696e67"
//       },
//       {
//         "key": "encoded_acknowledgement_hex",
//         "value": "0a026f6b"
//       }
//     ],
//     "pkg_path": "gno.land/r/spectre/router"
//   }
// ]
