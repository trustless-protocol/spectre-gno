import { bytesToHex, concat, decodeAbiParameters, numberToBytes, parseAbiParameters, sha256, stringToBytes, type Hex } from 'viem';
import type { IncomingFacts, TokenData } from './types';

/** ICS24 v2 key kinds: packet commitment, receipt, acknowledgement (ibc-go 24-host/v2, Spectre ICS24Host). */
export const COMMITMENT = 1, RECEIPT = 2, ACK = 3;

/** The ICS24 v2 key `clientId ‖ kind ‖ u64be(sequence)`; throws when the sequence does not fit uint64. */
export const ics24Key = (clientId: string, kind: number, sequence: bigint): Uint8Array =>
  concat([stringToBytes(clientId), new Uint8Array([kind]), numberToBytes(sequence, { size: 8 })]);

/** The ack commitment `sha256(0x02 ‖ sha256(ack))` of ibc-go's universal error ack, sha256("UNIVERSAL_ERROR_ACKNOWLEDGEMENT"). */
const ERROR_ACK_COMMITMENT = sha256(concat([new Uint8Array([2]), sha256(sha256(stringToBytes('UNIVERSAL_ERROR_ACKNOWLEDGEMENT'), 'bytes'), 'bytes')]));

/** A stored ack commitment (hex; null or all-zero when none) classified as the tracker needs it. */
export function ackOf(commitment: Hex | null): IncomingFacts['ack'] {
  if (!commitment || /^0x0*$/.test(commitment)) return null;
  return commitment.toLowerCase() === ERROR_ACK_COMMITMENT ? 'error' : 'success';
}

const FTPD = parseAbiParameters('(string denom, string sender, string receiver, uint256 amount, string memo)');

/** An ICS20 payload value (`application/x-solidity-abi`, both chains) as FungibleTokenPacketData. */
export function tokenData(value: Hex): TokenData {
  const [d] = decodeAbiParameters(FTPD, value);
  return { denom: d.denom, sender: d.sender, receiver: d.receiver, amount: d.amount.toString(), memo: d.memo };
}

/**
 * The first payload's value of a protobuf-encoded IBC v2 Packet (gno's `encoded_packet_hex`):
 * Packet field 5 = Payload, Payload field 5 = value. Throws on anything malformed.
 */
export function protoPayloadValue(packet: Uint8Array): Hex {
  const field = (b: Uint8Array, want: number): Uint8Array => {
    let i = 0;
    const varint = () => {
      let v = 0n, s = 0n;
      for (;;) {
        if (i >= b.length) throw new Error('protobuf: truncated varint');
        const x = b[i++];
        v |= BigInt(x & 0x7f) << s;
        if (!(x & 0x80)) return v;
        s += 7n;
      }
    };
    while (i < b.length) {
      const key = Number(varint()), wire = key & 7;
      if (wire === 0) varint();
      else if (wire === 2) {
        const n = Number(varint());
        if (i + n > b.length) throw new Error('protobuf: truncated field');
        if (key >> 3 === want) return b.subarray(i, i + n);
        i += n;
      } else throw new Error(`protobuf: unexpected wire type ${wire}`);
    }
    throw new Error(`protobuf: no field ${want}`);
  };
  return bytesToHex(field(field(packet, 5), 5));
}
