import { useQuery } from '@tanstack/react-query';
import type { AppConfig, Backend, HistoryEntry } from '../chain/types';
import { expectedWait, pollMs } from '../tracker';

/** A voucher going home carries its trace in the denom (`transfer/<client>/…`). */
const isReturn = (h: HistoryEntry) => h.data.denom.startsWith('transfer/'); // not a GRC20 key's slashes

/**
 * The guided demo path: faucet → send gno → Ethereum → watch it settle → send Ethereum → gno → send a
 * voucher back. Each step is done when the chains say so (balances, the history), so it survives a
 * reload; the first step not done is highlighted.
 */
export function Guide({ backend, cfg }: { backend: Backend; cfg: AppConfig }) {
  const balances = useQuery({ queryKey: ['balances'], queryFn: () => backend.balances(), refetchInterval: pollMs(cfg, 4000) });
  const history = useQuery({ queryKey: ['history'], queryFn: () => backend.history(), refetchInterval: pollMs(cfg, 5000) });
  const h = history.data ?? [];
  const has = (chain: 'gno' | 'eth', id: string) => (balances.data?.[chain].find((b) => b.id === id)?.amount ?? 0n) > 0n;
  const gnoOut = h.filter((x) => x.packet.source === 'gno' && !isReturn(x));
  const erc20 = cfg.eth.erc20.symbol;
  const wait = expectedWait(cfg);
  const steps = [
    { id: 'faucet', title: 'Get test tokens', hint: cfg.testnet ? `Get ${cfg.testnet.faucetUrl.gno ? 'GNOT and Sepolia ETH from the faucets linked above' : 'a little GNOT (real value on gno.land mainnet, no faucet) and Sepolia ETH from the faucet linked above'}, and some ${erc20} on Sepolia.` : `Press both faucets above: GNOT on gno, ${erc20} on Ethereum.`, done: has('gno', 'ugnot') && has('eth', 'erc20') },
    { id: 'gno-to-eth', title: 'Send GNOT to Ethereum', hint: 'In Send, keep "gno → Ethereum", enter an amount (e.g. 1) and press Send.', done: gnoOut.length > 0 },
    { id: 'watch', title: 'Watch it settle', hint: cfg.testnet ? `Below, in Transfers: ${wait.gno}; each step links to its explorer.` : 'Below, in Transfers: received on Ethereum in about 15 s, acknowledged on gno about 2½–3 min later; each step names its transaction.', done: gnoOut.some((x) => x.settled) },
    { id: 'eth-to-gno', title: `Send ${erc20} to gno`, hint: `Pick "Ethereum → gno", token ${erc20}, an amount, Send. It arrives after Ethereum finality (about ${cfg.testnet ? '15 min' : '2½–3 min'}).`, done: h.some((x) => x.packet.source === 'eth' && !isReturn(x)) },
    { id: 'return', title: 'Send a voucher back', hint: `Send the GNOT voucher from Ethereum (or the ${erc20} voucher from gno) back to its origin chain; done once its acknowledgement is in.`, done: h.some((x) => isReturn(x) && x.settled) },
  ];
  const next = steps.findIndex((s) => !s.done);
  return (
    <section className="card wide guide">
      <h2>Demo path</h2>
      <ol className="guide-steps">
        {steps.map((s, i) => {
          const state = s.done ? 'done' : i === next ? 'next' : 'todo';
          return (
            <li key={s.id} className={state} data-testid={`guide-${s.id}`} data-state={state}>
              <b>{s.title}</b>
              {state === 'next' && <div className="muted">{s.hint}</div>}
            </li>
          );
        })}
      </ol>
      {next < 0 && <p className="ok" data-testid="guide-complete">Done: tokens went both ways and a voucher came home. The history below stays on the chains.</p>}
    </section>
  );
}

/** What each direction proves, and what else the bridge trusts. */
export function About({ cfg }: { cfg: AppConfig }) {
  return (
    <details className="card wide about" data-testid="about">
      <summary>
        <b>About: what each direction proves</b>
      </summary>
      <h3>gno → Ethereum</h3>
      <p>
        Spectre's SpectreClient on Ethereum accepts a gno (tm2) header only with a Groth16 proof that validators holding more than
        2/3 of the voting power signed it: the circuit checks the ed25519 precommit signatures of the tm2 commit, and the contract
        recomputes the header and validator-set hashes. The packet commitment (and later the acknowledgement) is then proven
        against that header's app hash with ICS23 membership proofs in gno's bptree format.
      </p>
      <h3>Ethereum → gno</h3>
      <p>
        The Ethereum client realm on gno follows the beacon chain's sync committee with Groth16 proofs verified with gno's bn254
        natives (gno has no BLS12-381 native): a committee-keys proof, once per sync period, binds the committee's keys to the
        committee proven in the beacon state; a step proof shows that more than 2/3 of that committee signed a finalized header.
        The packet commitment is then proven with Merkle-Patricia account and storage proofs against that header's execution
        state root.
      </p>
      <h3>Two layers of security</h3>
      <p>
        A packet is accepted only if its proof verifies (ZK soundness, checked on chain by anyone) <em>and</em> it comes from an
        allow-listed relayer (permissioned relaying: the ICS26 router's relayer role on Ethereum, the router realm's allow-list
        on gno). Each layer covers a failure of the other.
      </p>
      {cfg.testnet ? (
        <p className="muted">
          Public networks ({cfg.gno.chainId}, Sepolia): the Groth16 keys come from single-party setups run by the operators (no
          ceremony), for Sepolia's sync committee of 512 and for 4, 8 and 16 gno signatures; the chains are read through public
          RPCs; you sign with your own MetaMask and Adena. See docs/security.md.
        </p>
      ) : (
        <p className="muted">
          Local devnet only: the Groth16 keys come from single-party devnet setups (no ceremony), the Ethereum sync committee has 4
          members (512 on mainnet), and the app signs with two devnet test keys held by the local signer server. See
          docs/security.md.
        </p>
      )}
    </details>
  );
}
