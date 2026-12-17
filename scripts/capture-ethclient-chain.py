#!/usr/bin/env python3
"""Capture the Ethereum client's message chain from a running devnet, and write its gno fixture.

  scripts/capture-ethclient-chain.py capture   # read the live devnet into testdata/eth-devnet/gloas-chain/chain.json
  scripts/capture-ethclient-chain.py           # write gno/p/spectre/ethclient/fixture_gloas_test.gno from it

capture scans every gno block for the router's successful CreateClient, UpdateClient and RecvPacket
calls of the recorded Ethereum client (profile.json gno.clients.ethereum), i.e. exactly the bytes
the relayer sent, and adds, for each update, the finalized execution block as the execution node
reports it (state root, timestamp), independently of the client code. Used for the Gloas devnet
(devnet.sh with ETH_GLOAS_FORK_EPOCH), whose chain crosses the fork.
"""
import base64
import json
import os
import pathlib
import sys
import urllib.request

root = pathlib.Path(__file__).resolve().parent.parent
out_json = root / "testdata/eth-devnet/gloas-chain/chain.json"
out_gno = root / "gno/p/spectre/ethclient/fixture_gloas_test.gno"


def get(url, body=None):
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body else None,
                                 headers={"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def fields(b):
    """Protobuf wire bytes -> {field: [values]} (varints as int, length-delimited as bytes)."""
    out, i = {}, 0
    while i < len(b):
        key, i = varint(b, i)
        f, wt = key >> 3, key & 7
        if wt == 0:
            v, i = varint(b, i)
        elif wt == 2:
            n, i = varint(b, i)
            v, i = b[i:i + n], i + n
        else:
            raise ValueError(f"wire type {wt}")
        out.setdefault(f, []).append(v)
    return out


def varint(b, i):
    v = s = 0
    while True:
        c = b[i]
        i += 1
        v |= (c & 0x7F) << s
        s += 7
        if c < 0x80:
            return v, i


def calls(tx, router):
    """The router MsgCalls of an amino std.Tx: (func, args)."""
    for m in fields(tx).get(1, []):
        a = fields(m)
        if a.get(1, [b""])[0] != b"/vm.m_call":
            continue
        c = fields(a[2][0])
        if c.get(4, [b""])[0].decode() == router:
            yield c[5][0].decode(), [x.decode() for x in c.get(6, [])]


def capture():
    # The devnet profile (devnet/README.md); SPECTRE_PROFILE names another file.
    rec = json.loads(pathlib.Path(os.environ.get("SPECTRE_PROFILE") or pathlib.Path(os.environ.get(
        "SPECTRE_DEVNET_DIR", pathlib.Path.home() / ".spectre-gno-devnet")) / "profile.json").read_text())
    rpc, eth, beacon = rec["gno"]["rpc"], rec["ethereum"]["rpc"], rec["ethereum"]["beacon_rpc"]
    router, client = rec["gno"]["realms"]["router"], rec["gno"]["clients"]["ethereum"]
    spec = get(beacon + "/eth/v1/config/spec")["data"]
    head = int(get(rpc + "/status")["result"]["sync_info"]["latest_block_height"])
    chain = {"client_id": client, "gloas_fork_epoch": int(spec["GLOAS_FORK_EPOCH"]),
             "slots_per_epoch": int(spec["SLOTS_PER_EPOCH"]), "updates": [], "recvs": []}
    for h in range(1, head + 1):
        res = get(f"{rpc}/block_results?height={h}")["result"]["results"]["deliver_tx"] or []
        if not res:
            continue
        txs = get(f"{rpc}/block?height={h}")["result"]["block"]["data"]["txs"] or []
        for r, tx in zip(res, txs):
            if r["ResponseBase"]["Error"]:
                continue
            events = r["ResponseBase"]["Events"] or []
            created = any(e.get("type") == "create_client" and e.get("pkg_path") == router and
                          any(a.get("key") == "client_id" and a.get("value") == client for a in e.get("attrs") or [])
                          for e in events)
            for fn, args in calls(base64.b64decode(tx), router):
                if fn == "CreateClient" and created:
                    chain["create"] = {"gno_height": h, "client_state": base64.b64decode(args[1]).hex(),
                                       "consensus_state": base64.b64decode(args[2]).hex()}
                elif fn == "UpdateClient" and args[0] == client:
                    chain["updates"].append({"gno_height": h, "header": base64.b64decode(args[1]).hex()})
                elif fn == "RecvPacket" and "create" in chain:
                    pkt = base64.b64decode(args[0])
                    if fields(pkt)[3][0].decode() != client:  # destination client
                        continue
                    chain["recvs"].append({"gno_height": h, "packet": pkt.hex(),
                                           "proof": base64.b64decode(args[1]).hex(), "proof_height": int(args[2])})
    for u in chain["updates"]:
        hd = fields(bytes.fromhex(u["header"]))
        fin = fields(hd[3][0])
        u["attested_slot"] = fields(hd[2][0])[1][0]
        u["finalized_slot"] = fields(fin[1][0]).get(1, [0])[0]
        u["rotation"] = 7 in hd
        if 4 in fin:  # Gloas format: the block the hash names
            blk = get(eth, {"jsonrpc": "2.0", "id": 1, "method": "eth_getBlockByHash", "params": ["0x" + fin[4][0].hex(), False]})["result"]
        else:
            number = fields(fin[2][0])[7][0]
            blk = get(eth, {"jsonrpc": "2.0", "id": 1, "method": "eth_getBlockByNumber", "params": [hex(number), False]})["result"]
        u["gloas_format"] = 4 in fin
        u["execution"] = {"number": int(blk["number"], 16), "state_root": blk["stateRoot"], "timestamp": int(blk["timestamp"], 16)}
    out_json.parent.mkdir(parents=True, exist_ok=True)
    out_json.write_text(json.dumps(chain, indent=1) + "\n")
    print(f"{len(chain['updates'])} updates, {len(chain['recvs'])} recvs -> {out_json}")


def generate():
    c = json.loads(out_json.read_text())
    gloas_slot = c["gloas_fork_epoch"] * c["slots_per_epoch"]
    lines = [
        "// Code generated by scripts/capture-ethclient-chain.py from testdata/eth-devnet/gloas-chain/chain.json; DO NOT EDIT.",
        "",
        "package ethclient",
        "",
        f"// Gloas devnet capture (testnet ticket 01): client {c['client_id']} as the relayer created and",
        f"// updated it on gno, across the Gloas fork at epoch {c['gloas_fork_epoch']} (slot {gloas_slot}).",
        f"const gloasForkSlot = {gloas_slot}",
        "",
        f'const gcClientState = "{c["create"]["client_state"]}"',
        "",
        f'const gcConsensusState = "{c["create"]["consensus_state"]}"',
        "",
        "// gcUpdates are the UpdateClient messages in order, with the finalized execution block as the",
        "// execution node reports it.",
        "var gcUpdates = []struct {",
        "\theader                       string",
        "\tattested, finalized          uint64",
        "\trotation, gloasFormat        bool",
        "\tblock                        uint64",
        "\tstateRoot                    string",
        "\ttimestamp                    uint64",
        "}{",
    ]
    for u in c["updates"]:
        e = u["execution"]
        lines.append(f'\t{{"{u["header"]}", {u["attested_slot"]}, {u["finalized_slot"]}, {str(u["rotation"]).lower()}, '
                     f'{str(u["gloas_format"]).lower()}, {e["number"]}, "{e["state_root"][2:]}", {e["timestamp"]}}},')
    lines += ["}", "", "// gcRecvs are the RecvPacket arguments over the client.", "var gcRecvs = []struct {",
              "\tpacket, proof string", "\tproofHeight   uint64", "}{"]
    for r in c["recvs"]:
        lines.append(f'\t{{"{r["packet"]}", "{r["proof"]}", {r["proof_height"]}}},')
    lines.append("}")
    out_gno.write_text("\n".join(lines) + "\n")
    print(f"wrote {out_gno}")


if __name__ == "__main__":
    capture() if sys.argv[1:] == ["capture"] else generate()
