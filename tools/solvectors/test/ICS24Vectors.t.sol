// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

// Generated from gno/p/spectre/ibc/vectors_test.gno (ibc-go v10.3.0 values):
// Spectre's Solidity ICS24Host must produce the same keys and commitments.

import { ICS24Host } from "contracts/core/libraries/ICS24Host.sol";
import { IICS26RouterMsgs } from "contracts/core/messages/IICS26RouterMsgs.sol";

contract ICS24VectorsTest {
    function check(
        uint64 seq,
        string memory src,
        string memory dst,
        uint64 timeout,
        IICS26RouterMsgs.Payload memory payload,
        bytes memory commitment,
        bytes memory commitKey,
        bytes memory receiptKey,
        bytes memory ackKey
    )
        internal
        pure
    {
        IICS26RouterMsgs.Payload[] memory payloads = new IICS26RouterMsgs.Payload[](1);
        payloads[0] = payload;
        IICS26RouterMsgs.Packet memory p = IICS26RouterMsgs.Packet(seq, src, dst, timeout, payloads);
        require(ICS24Host.packetCommitmentBytes32(p) == bytes32(commitment), "mismatch");
        require(keccak256(ICS24Host.packetCommitmentPathCalldata(src, seq)) == keccak256(commitKey), "key mismatch");
        require(keccak256(ICS24Host.packetReceiptCommitmentPathCalldata(dst, seq)) == keccak256(receiptKey), "key mismatch");
        require(keccak256(ICS24Host.packetAcknowledgementCommitmentPathCalldata(dst, seq)) == keccak256(ackKey), "key mismatch");
    }

    function one(bytes memory a) internal pure returns (bytes[] memory acks) {
        acks = new bytes[](1);
        acks[0] = a;
    }

    function test_packetVectors() public pure {
        check(
            1, "spectre-0", "gnoland-1", 1800000000,
            IICS26RouterMsgs.Payload("transfer", "transfer", "ics20-1", "application/x-solidity-abi", hex"0001ff80"),
            hex"3f77fa9a3fa01022c7fa06314ab48fce2e0b4f0549e43c3c640cf34396499c75", hex"737065637472652d30010000000000000001", hex"676e6f6c616e642d31020000000000000001", hex"676e6f6c616e642d31030000000000000001"
        );
        check(
            58, "gnoland-1", "spectre-0", 1765000123,
            IICS26RouterMsgs.Payload("transfer", "transfer", "ics20-1", "application/x-solidity-abi", hex"00070e151c232a31383f464d545b626970777e858c939aa1a8afb6bdc4cbd2d9e0e7eef5fc030a11181f262d343b424950575e656c737a81888f969da4abb2b9c0c7ced5dce3eaf1f8ff060d141b222930373e454c535a61686f767d848b9299a0a7aeb5bcc3cad1d8dfe6edf4fb020910171e252c333a41484f565d646b727980878e959ca3aab1b8bfc6cdd4dbe2e9f0f7fe050c131a21282f363d444b525960676e757c838a91989fa6adb4bbc2c9d0d7dee5ecf3fa01080f161d242b323940474e555c636a71787f868d949ba2a9b0b7bec5ccd3dae1e8eff6fd040b121920272e353c434a51585f666d747b828990979ea5acb3bac1c8cfd6dde4ebf2f900070e151c232a31383f464d545b626970777e858c939aa1a8afb6bdc4cbd2d9e0e7eef5fc030a11181f262d"),
            hex"80d984aa1d2d7989643ed3fe9fcc356f41a5bb590dde43ce4bd23e3717a2994d", hex"676e6f6c616e642d3101000000000000003a", hex"737065637472652d3002000000000000003a", hex"737065637472652d3003000000000000003a"
        );
        check(
            1099511627781, "spectre-12", "ethereum-7", 8589934592,
            IICS26RouterMsgs.Payload("mock", "mockapp", "v1", "application/octet-stream", hex"68656c6c6f"),
            hex"9797600ef8645404156685cd6b69afd07f8ce1c6b8c66cd01ab8c5fd22cebd4d", hex"737065637472652d3132010000010000000005", hex"657468657265756d2d37020000010000000005", hex"657468657265756d2d37030000010000000005"
        );
        check(
            1, "mocklc-0", "gnoland-1", 1234571490,
            IICS26RouterMsgs.Payload("mockapp", "mockapp", "v1", "application/octet-stream", hex"68656c6c6f"),
            hex"a66aa02ed7cc223a708b055ca23b16e6836c8760ad6aed413acee1ae0fefe219", hex"6d6f636b6c632d30010000000000000001", hex"676e6f6c616e642d31020000000000000001", hex"676e6f6c616e642d31030000000000000001"
        );
        check(
            7, "gnoland-1", "mocklc-0", 1234571490,
            IICS26RouterMsgs.Payload("mockapp", "mockapp", "v1", "application/octet-stream", hex"70696e67"),
            hex"62bb5c372625ffd3cfe69fd2b9496dd5e2c71217efdb36b74cea536aa973ae92", hex"676e6f6c616e642d31010000000000000007", hex"6d6f636b6c632d30020000000000000007", hex"6d6f636b6c632d30030000000000000007"
        );
    }

    function test_ackVectors() public pure {
        require(ICS24Host.packetAcknowledgementCommitmentBytes32(one(hex"7b22726573756c74223a2241513d3d227d")) == bytes32(hex"8460e21f73b53d779e4b3291cd35338e92fae9998735f1a0b7150c074c0731a6"), "mismatch");
        require(ICS24Host.packetAcknowledgementCommitmentBytes32(one(hex"4774d4a575993f963b1c06573736617a457abef8589178db8d10c94b4ab511ab")) == bytes32(hex"e2fb30dfbf7abdeaca82d426534d2b3a9d5444dd2a87fa16d38b77ba1a13ced7"), "mismatch");
        require(ICS24Host.packetAcknowledgementCommitmentBytes32(one(hex"6f6b")) == bytes32(hex"d5f8786140d004f895e5e5404119f38b9974b4a0e3338f22940697d058088d92"), "mismatch");
    }
}
