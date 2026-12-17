// Test support: JSON-RPC answers recorded from the devnets ("tapes"), replayed to the real readers.
// Live mode forwards to the node and records; replay mode answers only what is on the tape.
import { createPublicClient, custom, type PublicClient } from 'viem';

export type Tape = Record<string, unknown>;

// Before any test stubs the global fetch with tapeFetch.
const nodeFetch = globalThis.fetch;

export type Answer = (method: string, params: unknown) => Promise<unknown>;

/** Answers `chain`'s JSON-RPC calls from the tape, or, given a live URL, from the node while recording them. */
export function tapeRpc(tape: Tape, chain: 'gno' | 'eth', live?: string): Answer {
  return async (method, params) => {
    const k = `${chain} ${method} ${JSON.stringify(params)}`;
    if (live) {
      const j = await (await nodeFetch(live, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json();
      if (j.error) throw new Error(`${k}: ${JSON.stringify(j.error)}`);
      tape[k] = j.result;
    }
    if (!(k in tape)) throw new Error(`not on the tape: ${k}`);
    return tape[k];
  };
}

/** A GraphQL request as GnoReader sends it to the tx-indexer. */
export type GraphqlBody = { operationName: string; query: string; variables: object };

/**
 * Answers tx-indexer GraphQL requests from the tape (whole answers, `errors` included), keyed by
 * operation and variables; given a live URL, from the indexer while recording them.
 */
export function tapeGraphql(tape: Tape, live?: string): (body: GraphqlBody) => Promise<unknown> {
  return async (body) => {
    const k = `gno graphql ${body.operationName} ${JSON.stringify(body.variables)}`;
    if (live) tape[k] = await (await nodeFetch(live, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
    if (!(k in tape)) throw new Error(`not on the tape: ${k}`);
    return tape[k];
  };
}

/** A `fetch` for GnoReader that answers JSON-RPC from `answer` and GraphQL (a body with `query`) from `graphql`. */
export const tapeFetch = (answer: Answer, graphql?: (body: GraphqlBody) => Promise<unknown>): typeof fetch => async (_url, init) => {
  const body = JSON.parse(String(init?.body));
  if ('query' in body) {
    if (!graphql) throw new Error(`no GraphQL tape for ${body.operationName}`);
    return new Response(JSON.stringify(await graphql(body)));
  }
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: await answer(body.method, body.params) }));
};

/** A viem client for EthReader that answers from `answer`. */
export const tapeClient = (answer: Answer): PublicClient =>
  createPublicClient({ transport: custom({ request: ({ method, params }) => answer(method, params) }) }) as PublicClient;
