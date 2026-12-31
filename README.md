# @bitsocial/evm-contract-challenge

An automatic challenge for `@pkcprotocol/pkc-js` communities that verifies an author's EVM wallet address meets a condition from a smart contract call.

## How it works

When an author publishes to a community with this challenge enabled, the community node calls a read-only smart contract method with the author's wallet address as the argument and compares the return value against a configured condition (e.g. `>1000`). There are two sources for the wallet address, and only the first is enabled:

1. **Wallet address** — the `author.wallets[chainTicker]` address, verified with a [BSIP-22](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-22.md) wallet proof (see [Wallet proofs](#wallet-proofs))
2. **NFT avatar** — currently **disabled**. The avatar proof is signed over `author.address` with a legacy `plebbit-` separator, and there is no BSIP for avatar proofs yet (BSIP-22 covers wallets only). The code stays in the repository and will be re-enabled once a BSIP defines the proof ([BSIP discussion](https://github.com/bitsocialnet/BSIPs/issues/40), [tracking issue](https://github.com/bitsocialnet/evm-contract-challenge/issues/11)).

If a source produces a wallet that passes the contract call condition, the challenge succeeds. No user interaction is required.

An author name is not a source. Up to 0.3.0, an author with a `.eth` or `.bso` name could pass through the address that name had in ENS. `.bso` names have left ENS ([BSIP-13](https://bsips.bitsocial.net/bsip-13)), and a name's owner can point it at a wallet they do not hold, so the address proves nothing about the author. Authors who passed that way must add a wallet with a BSIP-22 proof to `author.wallets`.

## Wallet proofs

The wallet source follows [BSIP-22, Author Wallet Proofs](https://github.com/bitsocialnet/BSIPs/blob/master/BSIPS/bsip-22.md). The wallet signs this exact string with EIP-191 (`personal_sign`), and `signature.type` is `eip191`:

```
{"domainSeparator":"bitsocial-author-wallet","authorPublicKey":"<key address>","walletAddress":"<wallet address>","timestamp":<timestamp>}
```

- `authorPublicKey` is the key address (`12D3KooW…`) of the author's **signing key**, which pkc-js exposes as `author.publicKey`. **Do not use `author.address`.** It is `author.name || publicKey`, so it follows a name when the name is repointed to another key.
- `walletAddress` is the wallet entry's `address` in lowercase.
- `timestamp` is the entry's `timestamp`, an unquoted integer. It may be at most 300 seconds ahead of the community node's clock.
- The field order is fixed and there is no whitespace. Build the string by concatenation, not with a serializer whose key order you have not confirmed.

Verification is stateless and needs no RPC: there is no "newest timestamp wins" and nothing is stored per wallet or per author. A signature with `v` other than 27 or 28, or with `s` in the upper half of the curve order, is rejected. A wallet entry with a `signature.type` other than `eip191` is unproven and does not satisfy this challenge. Unlike an invalid entry, it does not by itself reject the publication: an unproven entry for another chain does not stop a proven `author.wallets[chainTicker]` from passing.

A publication whose `author.wallets` contains an **invalid** entry, for any chain, is rejected outright, as BSIP-22 requires of a community. It does not fall through to another source, and the reason names the chain ticker of the failing entry. A proof counts only when the signature of the publication that carries it is valid too, which pkc-js checks before the challenge runs. The `address` of an `eip191` entry must be `0x` followed by 40 hex digits, not a name. An entry of another type is unproven before its address is looked at, so it may use another chain's address format. Every entry, whatever its type, must still have the shape `{ address: string, timestamp: integer, signature: { signature: string, type: string } }`, or it is invalid.

Proofs signed with the old `plebbit-author-wallet` or `pkc-author-wallet` separators, over `author.address`, or without `walletAddress` are not accepted. Authors re-sign.

One wallet can still back several author keys. Whether to limit that is a separate question for this challenge, not a part of wallet-proof validity ([#12](https://github.com/bitsocialnet/evm-contract-challenge/issues/12)).

## Requirements

- Node.js `>=22`
- ESM-only environment
- `@pkcprotocol/pkc-js` `>=0.0.171` (a peer dependency: the challenge reads its settings from the `community` and `challengeIndex` that pkc-js passes to both hooks. An older pkc-js passes neither to `validateChallengeSettings`, so it would reject every edit of the challenge)

## Install

### With bitsocial-cli

```bash
bitsocial challenge install @bitsocial/evm-contract-challenge
```

Edit your community to use the challenge:

```bash
bitsocial community edit your-community.bso \
  '--settings.challenges[0].name' @bitsocial/evm-contract-challenge \
  '--settings.challenges[0].options.chainTicker' eth \
  '--settings.challenges[0].options.address' '0xB50cea4c109dc223A10d44c14f521CaeD91DaB5A' \
  '--settings.challenges[0].options.abi' '{"constant":true,"inputs":[{"internalType":"address","name":"account","type":"address"}],"name":"balanceOf","outputs":[{"internalType":"uint256","name":"","type":"uint256"}],"payable":false,"stateMutability":"view","type":"function"}' \
  '--settings.challenges[0].options.condition' '>10000000000000000000' \
  '--settings.challenges[0].options.error' 'You need at least 10 Bitsocial tokens to post.'
```

### With pkc-js over RPC

If your RPC server is already running, first install the challenge on the server:

```bash
bitsocial challenge install @bitsocial/evm-contract-challenge
```

Then from your RPC client, connect and set the challenge on your community by name — no npm install or challenge registration needed on the client side:

```ts
import PKC from "@pkcprotocol/pkc-js";

const pkc = await PKC({
  pkcRpcClientsOptions: ["ws://localhost:9138"]
});

const community = await pkc.createCommunity({ address: "your-community-address.bso" });

await community.edit({
  settings: {
    challenges: [
      {
        name: "@bitsocial/evm-contract-challenge",
        options: {
          chainTicker: "eth",
          address: "0xB50cea4c109dc223A10d44c14f521CaeD91DaB5A",
          abi: '{"constant":true,"inputs":[{"internalType":"address","name":"account","type":"address"}],"name":"balanceOf","outputs":[{"internalType":"uint256","name":"","type":"uint256"}],"payable":false,"stateMutability":"view","type":"function"}',
          condition: ">10000000000000000000",
          error: "You need at least 10 Bitsocial tokens to post."
        }
      }
    ]
  }
});
```

### With pkc-js (TypeScript)

If you are running your own node locally without connecting over RPC, you can install via npm and register the challenge manually:

```bash
npm install @bitsocial/evm-contract-challenge
```

```ts
import PKC from "@pkcprotocol/pkc-js";
import { evmContractChallenge } from "@bitsocial/evm-contract-challenge";

PKC.challenges["@bitsocial/evm-contract-challenge"] = evmContractChallenge;
```

Then set the challenge on your community:

```ts
await community.edit({
  settings: {
    challenges: [
      {
        name: "@bitsocial/evm-contract-challenge",
        options: {
          chainTicker: "eth",
          address: "0xB50cea4c109dc223A10d44c14f521CaeD91DaB5A",
          abi: '{"constant":true,"inputs":[{"internalType":"address","name":"account","type":"address"}],"name":"balanceOf","outputs":[{"internalType":"uint256","name":"","type":"uint256"}],"payable":false,"stateMutability":"view","type":"function"}',
          condition: ">10000000000000000000",
          error: "You need at least 10 Bitsocial tokens to post."
        }
      }
    ]
  }
});
```

## Example Challenges

Each example uses a read-only contract function that takes a single `address` argument. The `condition` compares against the raw return value including decimal places (e.g. 10 USDC with 6 decimals = `10000000` raw).

### Common ABIs

<a id="balanceof-abi"></a>**`balanceOf`** — standard ERC-20 / ERC-721 token balance:

```json
{"constant":true,"inputs":[{"internalType":"address","name":"account","type":"address"}],"name":"balanceOf","outputs":[{"internalType":"uint256","name":"","type":"uint256"}],"payable":false,"stateMutability":"view","type":"function"}
```

<a id="getscore-abi"></a>**`getScore`** — Gitcoin Passport score (returns `uint256` with 4 decimals):

```json
{"inputs":[{"internalType":"address","name":"user","type":"address"}],"name":"getScore","outputs":[{"internalType":"uint256","name":"","type":"uint256"}],"stateMutability":"view","type":"function"}
```

### Examples

| Description | `chainTicker` | `address` | ABI | `condition` |
|---|---|---|---|---|
| At least 10 Bitsocial (BSO) tokens | `eth` | `0xB50cea4c109dc223A10d44c14f521CaeD91DaB5A` | [`balanceOf`](#balanceof-abi) | `>10000000000000000000` |
| Minimum 10 USDC | `eth` | `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` | [`balanceOf`](#balanceof-abi) | `>10000000` |
| Any WETH balance | `eth` | `0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2` | [`balanceOf`](#balanceof-abi) | `>0` |
| Gitcoin Passport score above 20 (proof of personhood) | `op` | `0xd6c51bB9E23bD7f1fEa22A3F2f85E3BFC8338Cb0` | [`getScore`](#getscore-abi) | `>200000` |
| At least 10 MATIC on Polygon | `matic` | `0x0000000000000000000000000000000000001010` | [`balanceOf`](#balanceof-abi) | `>10000000000000000000` |
| Any stETH balance (Lido staked ETH) | `eth` | `0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84` | [`balanceOf`](#balanceof-abi) | `>0` |
| A valid [5chan Pass](#5chan-pass-and-seedit-gold) | `eth` | `0x4BA3284235410C21cb61132f60d3c1d617355eeF` | [`balanceOf`](#balanceof-abi) | `>0` |
| A valid [Seedit Gold](#5chan-pass-and-seedit-gold) | `eth` | `0x87e63A5115cC95c8cd9b94819140c58F5469FF35` | [`balanceOf`](#balanceof-abi) | `>0` |

> Setting `rpcUrls` is recommended on every chain, including Ethereum mainnet. See [Challenge Options](#challenge-options).

### 5chan Pass and Seedit Gold

5chan Pass and Seedit Gold are two deployments of [MintPass](https://github.com/bitsocialnet/mintpass), a paid, non-transferable pass on Ethereum mainnet that expires. This challenge can let their holders post without a captcha while everyone else still gets one.

The author needs the address that holds the pass in `author.wallets.eth`, with a [wallet proof](#wallet-proofs). The address that paid for the pass does not matter.

Save this as `challenges.json`. It is for a 5chan Pass; for Seedit Gold, use `0x87e63A5115cC95c8cd9b94819140c58F5469FF35` and change the error message. `text-math` stands for the captcha your community already uses: keep your own entry there, with its options.

```json
{
  "settings": {
    "challenges": [
      {
        "name": "@bitsocial/evm-contract-challenge",
        "options": {
          "chainTicker": "eth",
          "address": "0x4BA3284235410C21cb61132f60d3c1d617355eeF",
          "abi": "{\"constant\":true,\"inputs\":[{\"internalType\":\"address\",\"name\":\"account\",\"type\":\"address\"}],\"name\":\"balanceOf\",\"outputs\":[{\"internalType\":\"uint256\",\"name\":\"\",\"type\":\"uint256\"}],\"payable\":false,\"stateMutability\":\"view\",\"type\":\"function\"}",
          "condition": ">0",
          "error": "You need a valid 5chan Pass to post without a captcha."
        },
        "publicOptions": ["chainTicker", "address", "abi", "condition", "error"],
        "exclude": [{ "challenges": [1] }]
      },
      {
        "name": "text-math",
        "exclude": [{ "challenges": [0] }]
      }
    ]
  }
}
```

```bash
bitsocial community edit your-community.bso --jsonFile challenges.json
```

`--jsonFile` replaces the whole `settings.challenges` list, so the file must contain every challenge the community should keep. The flag form is the one shown under [Install](#with-bitsocial-cli). [`rpcUrls`](#when-rpcurls-is-required) is recommended here too.

**How the two entries combine.** By default an author must pass every challenge. `exclude: [{ "challenges": [n] }]` waives an entry when the challenge at index `n` succeeds, so with both entries pointing at each other, passing either one is enough:

- A pass holder is accepted at once and the captcha is never created.
- Anyone else gets the captcha, and is accepted if they solve it. This includes a holder whose pass has expired, or whose balance could not be read because the RPC endpoint failed. It also includes an author whose wallet entry is invalid: the `exclude` rule waives the outright rejection described under [Wallet proofs](#wallet-proofs), so with this setup such a publication is accepted once the captcha is solved.

Three things to get right:

- Both `exclude` rules are needed. Without the one on the pass entry, everyone without a pass is rejected.
- If the captcha entry has other `exclude` rules, for example for moderators, copy them to the pass entry as well. Otherwise those authors skip the captcha and are then rejected for having no pass.
- The numbers are positions in the list. Update them, in every entry, when you add or move a challenge. Keep the pass entry before the captcha: the other order gives the same result, but creates a captcha for holders too.

This is the behavior of `exclude.challenges` in pkc-js 0.0.194 (`src/runtime/node/community/challenges/index.ts` and `exclude/exclude.ts`).

**At expiry.** A MintPass `balanceOf` returns `1` while the pass is valid and `0` from its expiry time on, so `>0` needs no other setting. The challenge reads the contract for every publication and caches no result, so an expired pass stops counting from the first block at or after its expiry. The author then gets the captcha again. Renewing the pass for the same address makes it count again, with the same wallet proof.

`test/mintpass-anvil.test.ts` checks these contract settings against the compiled MintPass on a local [anvil](https://getfoundry.sh/anvil/overview) chain. It is skipped unless you point it at the artifacts of a compiled MintPass checkout:

```bash
MINTPASS_ARTIFACTS_DIR=/path/to/mintpass/artifacts npx vitest run test/mintpass-anvil.test.ts
```

## Challenge Options

All option values must be strings.

| Option | Required | Default | Description |
|--------|----------|---------|-------------|
| `chainTicker` | yes | `"eth"` | The chain ticker (e.g. `eth`, `matic`) |
| `rpcUrls` | see below | — | Comma-separated JSON-RPC URLs for the chain |
| `address` | yes | — | The contract address to call |
| `abi` | yes | — | The ABI of the contract method as a JSON object (not an array) |
| `condition` | yes | — | Condition the return value must pass (`=`, `>`, or `<` followed by a value, e.g. `>1000`) |
| `error` | no | `"Contract call response doesn't pass condition."` | Custom error message shown when the condition fails |

### When `rpcUrls` is required

`rpcUrls` is **required unless `chainTicker` is one of the tickers below**, which have a built-in RPC endpoint:

`eth`, `matic` / `pol`, `op`, `arb`, `base`, `avax`, `bnb` / `bsc`, `gno` / `xdai`, `celo`, `ftm`, `linea`, `scroll`, `zksync`, `blast`

Setting it is still **recommended even for those**: the built-in endpoints are shared public RPCs and will rate-limit a busy community, which shows up as authors being rejected at random rather than as an obvious failure.

An unsupported ticker with no `rpcUrls` is rejected when you save the challenge settings, rather than failing later for every author who tries to publish.

## Publishing Options

`community.settings.challenges[i].options` is private. Nothing in it is published unless you name the option in `publicOptions`, which copies it into the public `community.challenges[i].publicOptions` record.

**Recommended: publish everything except `rpcUrls`.**

```ts
await community.edit({
  settings: {
    challenges: [
      {
        name: "@bitsocial/evm-contract-challenge",
        options: {
          /* ... */
        },
        publicOptions: ["chainTicker", "address", "abi", "condition", "error"]
      }
    ]
  }
});
```

| Option | Publish? | Why |
|--------|----------|-----|
| `chainTicker` | recommended | Already public in effect — the challenge's `type` is `chain/<chainTicker>` |
| `address` | recommended | A contract address is public on-chain data; hiding it buys no security |
| `abi` | recommended | The signature of a public method on that contract |
| `condition` | recommended | The threshold that makes the other three actionable |
| `error` | recommended | Authors see this string anyway when they fail |
| `rpcUrls` | **never — refused** | RPC URLs commonly embed a provider API key |

Published together, `chainTicker` + `address` + `abi` + `condition` let a client tell an author exactly what they are missing *before* they publish and burn a challenge attempt. Published partially, none of that works, so treat the four as one unit.

Keeping them private is a legitimate choice — you may not want the exact threshold known — and this package will not stop you. `rpcUrls` is the one exception: naming it in `publicOptions` is refused outright, because publishing a URL like `https://eth-mainnet.g.alchemy.com/v2/<KEY>` leaks a paid credential to everyone, permanently, and no client ever uses these endpoints. Only the community node does.

## Settings Validation

The challenge validates its own settings whenever you create a community, edit one, or start one, via pkc-js's `validateChallengeSettings` hook. A bad setting is rejected as a failed edit instead of silently rejecting every author at publish time.

Rejected settings:

- `publicOptions` naming `rpcUrls`
- `rpcUrls` entries that are not valid URLs, or that do not use `http:` / `https:`
- `rpcUrls` omitted for a `chainTicker` with no built-in RPC
- `address` that is not a well-formed EVM address
- `abi` that is not valid JSON, or not a single function entry taking one `address` and returning at least one value
- `condition` with no supported operator (`=`, `>`, `<`), no value after the operator, or an ordering comparison against a non-numeric value (e.g. `>abc`, which would otherwise compare as text)

pkc-js additionally rejects an option name that no option above declares, and any required option left unset, before this challenge's own validation runs.

## Logging

The challenge writes only to the `log` pkc-js passes it, which pkc-js tags with the community's `publicKey`, the publication's `signature` and the `challengeIndex`. Lines are returned by `pkc.getLogs` and the `getLogs` RPC method, so an owner can look up why a publication was rejected.

- `log.error`: a failed contract call and rejected challenge settings.
- `log.trace`: an invalid or unproven wallet proof, and the final rejection with every source's reason. Shown only when `DEBUG` enables trace.

A publication that passes logs nothing. Every client of the node's RPC server can read these lines, so they carry addresses and reasons only: no publication content, no option values other than the contract address, the chain and, in a settings rejection, the rejected value, and never `rpcUrls`. Errors are cut to their first line and any configured RPC URL left in them is masked as `<rpcUrl>`.

## Multiple RPC URLs

You can provide multiple RPC endpoints as a comma-separated string:

```
https://eth.llamarpc.com,https://rpc.ankr.com/eth,https://eth.drpc.org
```

When multiple URLs are provided, viem's [`fallback`](https://viem.sh/docs/clients/transports/fallback) transport is used with automatic ranking enabled (`rank: true`). This means:

- Requests are sent to the highest-ranked RPC endpoint
- If a request fails, it automatically falls back to the next endpoint
- viem periodically pings all endpoints in the background and reorders them by latency and stability
- A single URL works the same as before (no fallback overhead)
- If `rpcUrls` is omitted, the chain's built-in RPC is used, which requires a supported `chainTicker` (see [When `rpcUrls` is required](#when-rpcurls-is-required))

This improves reliability — if one RPC provider goes down, the challenge automatically uses the next available endpoint.

## Scripts

```bash
npm run typecheck
npm run build
npm test
```
