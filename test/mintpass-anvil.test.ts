import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import {
  createTestClient,
  createWalletClient,
  http,
  parseEventLogs,
  publicActions,
  type Abi,
  type Hex
} from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import evmContractChallenge from "../src/evm-contract-challenge.js";
import { buildWalletProofMessage } from "../src/wallet-proof.js";
import { createLogStub } from "./log-stub.js";
import type { CommunityChallengeSetting, GetChallengeArgsInput } from "../src/types.js";

// Opt-in: runs the challenge against the real compiled MintPass (5chan Pass, Seedit Gold) on a local
// anvil chain. It needs anvil and a compiled https://github.com/bitsocialnet/mintpass checkout:
//
//   MINTPASS_ARTIFACTS_DIR=/path/to/mintpass/artifacts npx vitest run test/mintpass-anvil.test.ts
const artifactsDir = process.env.MINTPASS_ARTIFACTS_DIR;
const PORT = 18745;
const RPC_URL = `http://127.0.0.1:${PORT}`;
const YEAR = 365n * 24n * 60n * 60n;
const ERROR = "You need a valid 5chan Pass to post without a captcha.";
// Any key address works: the proof only has to name the key that signs the publication.
const AUTHOR_PUBLIC_KEY = "12D3KooWK99VoVxNE7XzyBwXEzW7xhK7Gpv85r9F3V3fyKSUKPH5";

const skipReason = !artifactsDir
  ? "MINTPASS_ARTIFACTS_DIR is not set"
  : spawnSync("anvil", ["--version"]).error
    ? "anvil is not on PATH"
    : undefined;

let anvil: ChildProcess | undefined;
afterAll(() => {
  // Signals the pid this file spawned, nothing else.
  anvil?.kill();
});

// Waits for anvil's own "Listening on" line, so a port another process already holds fails the test
// instead of pointing it at that process.
const startAnvil = (): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn("anvil", ["--host", "127.0.0.1", "--port", String(PORT)]);
    anvil = child;
    let output = "";
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes("Listening on")) resolve();
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`anvil exited with code ${code}: ${output}`)));
  });

const readArtifact = (path: string): { abi: Abi; bytecode: Hex } =>
  JSON.parse(readFileSync(join(artifactsDir!, path), "utf8")) as { abi: Abi; bytecode: Hex };

const publish = async (
  wallet: PrivateKeyAccount,
  settings: CommunityChallengeSetting
) => {
  const timestamp = Math.floor(Date.now() / 1000);
  const message = buildWalletProofMessage({
    authorPublicKey: AUTHOR_PUBLIC_KEY,
    walletAddress: wallet.address,
    timestamp
  });
  const comment = {
    author: {
      address: AUTHOR_PUBLIC_KEY,
      publicKey: AUTHOR_PUBLIC_KEY,
      wallets: {
        eth: {
          address: wallet.address,
          timestamp,
          signature: { signature: await wallet.signMessage({ message }), type: "eip191" }
        }
      }
    }
  };
  const { log } = createLogStub();
  return evmContractChallenge({ challengeSettings: settings, log }).getChallenge({
    challengeRequestMessage: { comment },
    challengeIndex: 0,
    community: { _pkc: {}, settings: { challenges: [settings] } },
    log
  } as unknown as GetChallengeArgsInput);
};

it("gates on a real MintPass: a holder passes, a non-holder fails, an expired holder fails", async ({ skip }) => {
  skip(skipReason !== undefined, skipReason);
  await startAnvil();

  // The payer is anvil's first dev account. The holder is another address, as in a purchase paid from
  // one wallet for an app account's address.
  const chain = createTestClient({ chain: foundry, mode: "anvil", transport: http(RPC_URL) }).extend(publicActions);
  const [payer] = await createWalletClient({ chain: foundry, transport: http(RPC_URL) }).getAddresses();
  const payerClient = createWalletClient({ account: payer!, chain: foundry, transport: http(RPC_URL) });
  const holder = privateKeyToAccount(generatePrivateKey());
  const stranger = privateKeyToAccount(generatePrivateKey());

  const deploy = async (artifact: { abi: Abi; bytecode: Hex }, args: unknown[]) => {
    const hash = await payerClient.deployContract({ ...artifact, args });
    return (await chain.waitForTransactionReceipt({ hash })).contractAddress!;
  };
  const mintPass = readArtifact("contracts/MintPass.sol/MintPass.json");
  const feed = await deploy(readArtifact("contracts/test/MockAggregator.sol/MockAggregator.json"), [8, 1500n * 10n ** 8n]);
  const pass = await deploy(mintPass, [
    "5chan Pass",
    "5PASS",
    privateKeyToAccount(generatePrivateKey()).address,
    feed,
    7200n,
    [
      { duration: YEAR, priceUsdCents: 3000n },
      { duration: 3n * YEAR, priceUsdCents: 6000n }
    ]
  ]);

  // The settings documented in the README, plus rpcUrls pointing at anvil.
  const settings: CommunityChallengeSetting = {
    name: "@bitsocial/evm-contract-challenge",
    options: {
      chainTicker: "eth",
      rpcUrls: RPC_URL,
      address: pass,
      abi: '{"constant":true,"inputs":[{"internalType":"address","name":"account","type":"address"}],"name":"balanceOf","outputs":[{"internalType":"uint256","name":"","type":"uint256"}],"payable":false,"stateMutability":"view","type":"function"}',
      condition: ">0",
      error: ERROR
    }
  };
  const rejected = {
    success: false,
    error: expect.stringContaining(`walletFailureReason='${ERROR}'`)
  };

  expect(await publish(holder, settings), "before the purchase").toEqual(rejected);

  const price = (await chain.readContract({ address: pass, abi: mintPass.abi, functionName: "quote", args: [0n] })) as bigint;
  const hash = await payerClient.writeContract({
    address: pass,
    abi: mintPass.abi,
    functionName: "purchase",
    args: [holder.address, 0n],
    value: price
  });
  const { logs } = await chain.waitForTransactionReceipt({ hash });
  const [purchased] = parseEventLogs({ abi: mintPass.abi, logs, eventName: "Purchased" });
  const { expiresAt } = (purchased as unknown as { args: { expiresAt: bigint } }).args;

  expect(await publish(holder, settings), "holder").toEqual({ success: true });
  expect(await publish(stranger, settings), "address with no pass").toEqual(rejected);

  // Nothing has to be cleared for the expiry to show. The challenge caches the viem client, not contract
  // results, and this test keeps that cached client throughout: every publication is a new eth_call at
  // the latest block. Balances follow block.timestamp, so a block has to be mined at the new time. On a
  // real node the only extra delay is the same one: the wait for the next block at or after expiresAt
  // (about 12 seconds on mainnet) and for the RPC endpoint to serve it.
  await chain.setNextBlockTimestamp({ timestamp: expiresAt - 1n });
  await chain.mine({ blocks: 1 });
  expect(await publish(holder, settings), "last second of the pass").toEqual({ success: true });

  await chain.setNextBlockTimestamp({ timestamp: expiresAt });
  await chain.mine({ blocks: 1 });
  expect(await publish(holder, settings), "expired holder").toEqual(rejected);
}, 60_000);
