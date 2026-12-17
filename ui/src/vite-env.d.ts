/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** local | metamask; default local on the devnet, metamask on testnet */
  readonly VITE_ETH_WALLET?: string;
  /** local | adena; default local on the devnet, adena on testnet */
  readonly VITE_GNO_WALLET?: string;
  /** 1: allow `local` off the devnet (the signer server needs ALLOW_TESTNET_LOCAL_SIGNER=1 too) */
  readonly VITE_ALLOW_TESTNET_LOCAL_SIGNER?: string;
}
