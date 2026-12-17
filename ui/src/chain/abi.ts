// ABI fragments the app and the signer server call (the server imports this file, so viem only).
import { parseAbi } from 'viem';

export const erc20Abi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function mint(address to, uint256 amount)',
  // The faucet token (spec F1).
  'function faucet()',
  'function nextClaim(address) view returns (uint256)',
  'error FaucetWait(uint256 nextClaim)',
]);

// Spectre's ICS20Transfer (contracts/apps/ics20), only what the app calls.
export const ics20Abi = parseAbi([
  'function ibcERC20Contract(string denom) view returns (address)',
  'struct SendTransferMsg { address denom; uint256 amount; string receiver; string sourceClient; string destPort; uint64 timeoutTimestamp; string memo; }',
  'function sendTransfer(SendTransferMsg msg_) returns (uint64)',
  'error ICS20DenomNotFound(string denom)',
]);

// Spectre's ICS26Router: its packet logs and the commitment store (keys are keccak256 of ICS24 paths).
export const ics26Abi = parseAbi([
  'struct Payload { string sourcePort; string destPort; string version; string encoding; bytes value; }',
  'struct Packet { uint64 sequence; string sourceClient; string destClient; uint64 timeoutTimestamp; Payload[] payloads; }',
  'event SendPacket(string indexed clientId, uint256 indexed sequence, Packet packet)',
  'event WriteAcknowledgement(string indexed clientId, uint256 indexed sequence, Packet packet, bytes[] acknowledgements)',
  'event AckPacket(string indexed clientId, uint256 indexed sequence, Packet packet, bytes acknowledgement)',
  'event TimeoutPacket(string indexed clientId, uint256 indexed sequence, Packet packet)',
  'function getCommitment(bytes32 hashedPath) view returns (bytes32)',
]);
