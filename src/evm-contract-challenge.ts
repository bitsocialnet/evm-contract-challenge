import {
  createPublicClient,
  decodeFunctionResult,
  encodeFunctionData,
  fallback,
  http,
  isAddress,
  type AbiFunction,
  type Chain,
  type PublicClient,
  type Transport
} from "viem";
import {
  arbitrum,
  avalanche,
  base,
  blast,
  bsc,
  celo,
  fantom,
  gnosis,
  linea,
  mainnet,
  optimism,
  polygon,
  scroll,
  zksync
} from "viem/chains";
import { normalize } from "viem/ens";
import { toPrintableToken, verifyWalletProof } from "./wallet-proof.js";
import type {
  ChallengeFileInput,
  ChallengeLog,
  ChallengeInput,
  ChallengeResultInput,
  GetChallengeArgsInput,
  HexAddress,
  PKC,
  PublicationWithCommunityAuthorFromDecryptedChallengeRequest,
  CommunityChallengeSetting,
  ValidateChallengeSettingsArgsInput
} from "./types.js";

const optionInputs: NonNullable<ChallengeFileInput["optionInputs"]> = [
  {
    option: "chainTicker",
    label: "chainTicker",
    default: "eth",
    description: "The chain ticker",
    placeholder: "eth",
    required: true
  },
  {
    option: "rpcUrls",
    label: "RPC URLs",
    default: "",
    description:
      "Comma-separated JSON-RPC URLs for the chain. Optional for a chainTicker with a built-in RPC, " +
      "required otherwise. Recommended even when optional: the built-in RPC is shared and rate-limited.",
    placeholder: "https://eth.llamarpc.com,https://rpc.ankr.com/eth"
  },
  {
    option: "address",
    label: "Address",
    default: "",
    description: "The contract address.",
    placeholder: "0x...",
    required: true
  },
  {
    option: "abi",
    label: "ABI",
    default: "",
    description: "The ABI of the contract method.",
    placeholder:
      '{"constant":true,"inputs":[{"internalType":"address","name":"account...',
    required: true
  },
  {
    option: "condition",
    label: "Condition",
    default: "",
    description: "The condition the contract call response must pass.",
    placeholder: ">1000",
    required: true
  },
  {
    option: "error",
    label: "Error",
    default: "Contract call response doesn't pass condition.",
    description: "The error to display to the author."
  }
];

const description =
  "The response from an EVM contract call passes a condition, e.g. a token balance challenge.";

const nftAbi: readonly unknown[] = [
  {
    inputs: [{ internalType: "uint256", name: "tokenId", type: "uint256" }],
    name: "tokenURI",
    outputs: [{ internalType: "string", name: "", type: "string" }],
    stateMutability: "view",
    type: "function"
  },
  {
    inputs: [{ internalType: "uint256", name: "tokenId", type: "uint256" }],
    name: "ownerOf",
    outputs: [{ internalType: "address", name: "", type: "address" }],
    stateMutability: "view",
    type: "function"
  }
];

const supportedConditionOperators = ["=", ">", "<"] as const;

type SupportedConditionOperator =
  (typeof supportedConditionOperators)[number];

type ConditionComparable = bigint | string;

// chainTicker is free-form in pkc-js (ChainTickerSchema is z.string().min(1)), so this map is ours to
// own and will always be partial. It is not a convenience: viem's http() transport has no default RPC
// unless the client is given a chain, and it throws UrlRequiredError at construction rather than
// falling back to anything. A ticker outside this map therefore has no default and must ship rpcUrls,
// which is what validateChallengeSettings turns into a rejected edit instead of a per-author failure.
const chainsByTicker: Record<string, Chain> = {
  eth: mainnet,
  matic: polygon,
  pol: polygon,
  op: optimism,
  arb: arbitrum,
  base: base,
  avax: avalanche,
  bnb: bsc,
  bsc: bsc,
  gno: gnosis,
  xdai: gnosis,
  celo: celo,
  ftm: fantom,
  linea: linea,
  scroll: scroll,
  zksync: zksync,
  blast: blast
};

const knownChainTickers = Object.keys(chainsByTicker);

const normalizeChainTicker = (chainTicker: string): string =>
  chainTicker.trim().toLowerCase();

// hasOwnProperty rather than a bare index: chainsByTicker is an object literal, so a chainTicker of
// "constructor", "toString" or "valueOf" would otherwise resolve to an inherited function. That would
// read as "this ticker has a built-in RPC", letting validateChallengeSettings accept it without
// rpcUrls and handing createPublicClient something that is not a Chain.
const getChainFromTicker = (chainTicker: string): Chain | undefined => {
  const ticker = normalizeChainTicker(chainTicker);

  return Object.prototype.hasOwnProperty.call(chainsByTicker, ticker)
    ? chainsByTicker[ticker]
    : undefined;
};

const parseRpcUrls = (rpcUrls: string | undefined): string[] =>
  (rpcUrls ?? "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);

const createTransport = (urls: string[]): Transport =>
  urls.length === 0
    ? http()
    : urls.length === 1
      ? http(urls[0])
      : fallback(
          urls.map((u) => http(u)),
          { rank: true }
        );

// Clients are cached per (chainTicker, rpcUrls) rather than built per call. fallback(..., {rank: true})
// starts a background interval that pings every endpoint to reorder them and is never torn down, and a
// single challenge attempt builds a client for the wallet check, the ENS check, the NFT check and each
// contract call. Without this cache every publish would leak several permanent timers, each polling the
// owner's RPC endpoints for the life of the node.
const viemClientCache = new Map<string, PublicClient>();

// Test seam: the cache is keyed by config, so nothing invalidates it within a process. Tests that swap
// the underlying client between cases need it emptied.
const _clearViemClientCache = (): void => {
  viemClientCache.clear();
};

const getCachedViemClient = (
  cacheKey: string,
  create: () => PublicClient
): PublicClient => {
  const cached = viemClientCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const client = create();
  viemClientCache.set(cacheKey, client);
  return client;
};

const createViemClient = (
  rpcUrls: string | undefined,
  chainTicker: string
): PublicClient => {
  const urls = parseRpcUrls(rpcUrls);
  const chain = getChainFromTicker(chainTicker);

  // Same condition validateChallengeSettings rejects an edit on. Repeated here because getChallenge
  // also runs for settings written before the hook existed, and because viem's own UrlRequiredError
  // says nothing about which option the owner has to fix.
  if (urls.length === 0 && !chain) {
    throw new Error(
      `option rpcUrls is required for chainTicker "${chainTicker}": it has no built-in RPC. ` +
        `Tickers with a built-in RPC are: ${knownChainTickers.join(", ")}.`
    );
  }

  return getCachedViemClient(
    `call\n${normalizeChainTicker(chainTicker)}\n${urls.join(",")}`,
    () =>
      createPublicClient({ chain, transport: createTransport(urls) })
  );
};

// ENS names live on Ethereum mainnet, so a .eth/.bso lookup resolves there whatever chain the contract
// call targets. The community's own rpcUrls are reused only when they already point at mainnet;
// otherwise this falls back to viem's built-in mainnet RPC, which is shared and rate-limited. Without
// an explicit chain viem refuses the lookup outright ("client chain not configured").
const createEnsViemClient = (
  rpcUrls: string | undefined,
  chainTicker: string
): PublicClient => {
  const urls =
    getChainFromTicker(chainTicker)?.id === mainnet.id ? parseRpcUrls(rpcUrls) : [];

  return getCachedViemClient(`ens\n${urls.join(",")}`, () =>
    createPublicClient({ chain: mainnet, transport: createTransport(urls) })
  );
};

// Everything written to log lands in the node's log buffer, which pkc.getLogs and the getLogs RPC method hand
// to every client of the node's RPC server. So a line carries no publication content and no option the owner
// keeps private, and rpcUrls above all: RPC URLs routinely embed a provider API key. viem error messages
// repeat the request URL on later lines ("URL: https://..."), so only the first line is kept, and any
// configured RPC URL left in it is masked.
const LOG_SAFE_MESSAGE_MAX_LENGTH = 300;

const toLogSafeMessage = (value: unknown, rpcUrls: string | undefined): string => {
  const message = value instanceof Error ? value.message : String(value);
  let firstLine = message.split("\n")[0] ?? "";
  // Longest first: when one URL is a prefix of another (https://rpc.example and
  // https://rpc.example/v2/<KEY>), masking the short one first would leave the key behind.
  const urlsLongestFirst = parseRpcUrls(rpcUrls).sort((a, b) => b.length - a.length);
  for (const url of urlsLongestFirst) {
    firstLine = firstLine.split(url).join("<rpcUrl>");
  }
  // Bounded because the message can quote author input, such as a crafted name viem fails to normalize.
  return firstLine.length > LOG_SAFE_MESSAGE_MAX_LENGTH
    ? `${firstLine.slice(0, LOG_SAFE_MESSAGE_MAX_LENGTH)}...`
    : firstLine;
};

// A source can fail while a later one passes, and a publication that passes logs nothing, so the
// verifiers collect their lines here and getChallenge writes them only when it rejects.
interface Diagnostic {
  level: "error" | "trace";
  line: string;
}

const writeDiagnostics = (log: ChallengeLog, diagnostics: readonly Diagnostic[]): void => {
  for (const { level, line } of diagnostics) {
    log[level](line);
  }
};

interface SharedVerifyProps {
  diagnostics: Diagnostic[];
  publication: PublicationWithCommunityAuthorFromDecryptedChallengeRequest;
  chainTicker: string;
  condition: string;
  abi: Record<string, unknown>;
  error: string | undefined;
  contractAddress: string;
  pkc: PKC;
  rpcUrls: string | undefined;
}

const publicationFieldNames = [
  "comment",
  "vote",
  "commentEdit",
  "commentModeration",
  "communityEdit"
] as const;

const isEthAliasDomain = (address: string): boolean => {
  const lowerAddress = address.toLowerCase();
  return lowerAddress.endsWith(".eth") || lowerAddress.endsWith(".bso");
};

const normalizeEthAliasDomain = (address: string): string => {
  return address.toLowerCase().endsWith(".bso")
    ? `${address.slice(0, -4)}.eth`
    : address;
};

const derivePublicationFromChallengeRequest = (
  challengeRequestMessage: GetChallengeArgsInput["challengeRequestMessage"]
): PublicationWithCommunityAuthorFromDecryptedChallengeRequest => {
  for (const fieldName of publicationFieldNames) {
    const publication = challengeRequestMessage[fieldName];
    if (publication) {
      return publication;
    }
  }

  throw new Error("Failed to find publication on ChallengeRequest");
};

// BSIP-22, community acceptance: a publication whose author.wallets contains an invalid entry, for any
// chain, is rejected outright. It must not fall through to the ENS source, and the community cannot
// drop the entry and accept the rest, because author is covered by the author's signature. An unknown
// entry is not a ground for rejection.
const findInvalidWalletEntry = async (
  publication: PublicationWithCommunityAuthorFromDecryptedChallengeRequest,
  diagnostics: Diagnostic[]
): Promise<string | undefined> => {
  const wallets = publication.author.wallets;
  if (!wallets) {
    return undefined;
  }

  for (const [authorChainTicker, entry] of Object.entries(wallets)) {
    // The key comes from the author, and the reason reaches both the author and the log.
    const chainTicker = toPrintableToken(authorChainTicker);
    const proof = await verifyWalletProof({
      entry,
      authorPublicKey: publication.author.publicKey
    });
    if (proof.outcome === "invalid") {
      diagnostics.push({
        level: "trace",
        line: `Wallet entry for chain '${chainTicker}' of author ${toPrintableToken(publication.author.address)} is invalid: ${proof.reason}`
      });
      return `The author wallet entry for chain '${chainTicker}' is invalid: ${proof.reason}`;
    }
  }

  return undefined;
};

const verifyAuthorWalletAddress = async (
  props: SharedVerifyProps
): Promise<string | undefined> => {
  const authorWallet = props.publication.author.wallets?.[props.chainTicker];
  if (typeof authorWallet?.address !== "string") {
    return "The author wallet address is not defined";
  }

  // Throws on owner misconfiguration (an unknown chainTicker without rpcUrls) so that it reaches the
  // community owner as an error, instead of every author failing with a contract call reason. The
  // client is cached per (chainTicker, rpcUrls), so the contract call below reuses it.
  createViemClient(props.rpcUrls, props.chainTicker);

  // BSIP-22: the proof binds the wallet to the author's signing key, never to the runtime
  // author.address, which is author.name || publicKey and follows a name when it is repointed.
  const proof = await verifyWalletProof({
    entry: authorWallet,
    authorPublicKey: props.publication.author.publicKey
  });
  if (proof.outcome !== "valid") {
    props.diagnostics.push({
      level: "trace",
      line: `Wallet proof for chain '${props.chainTicker}' of author ${toPrintableToken(props.publication.author.address)} is ${proof.outcome}: ${proof.reason}`
    });
    return proof.reason;
  }

  const walletValidationFailure = await validateWalletAddressWithCondition({
    // BSIP-22 accepts any letter case, but viem refuses to ABI-encode a mixed-case address whose
    // checksum is wrong, so the contract call gets the lowercase form.
    authorWalletAddress: authorWallet.address.toLowerCase(),
    condition: props.condition,
    contractAddress: props.contractAddress,
    chainTicker: props.chainTicker,
    abi: props.abi,
    error: props.error,
    rpcUrls: props.rpcUrls,
    diagnostics: props.diagnostics
  });

  return walletValidationFailure;
};

const verifyAuthorENSAddress = async (
  props: SharedVerifyProps
): Promise<string | undefined> => {
  const authorAddress = props.publication.author.address;
  if (!isEthAliasDomain(authorAddress)) {
    return "Author address is not a .bso/.eth domain";
  }

  const ensAddress = normalizeEthAliasDomain(authorAddress);

  const viemClient = createEnsViemClient(props.rpcUrls, props.chainTicker);

  if (typeof viemClient.getEnsAddress !== "function") {
    return "Failed to get owner of ENS address of author.address";
  }

  // A failure here is one of three sources of a wallet address, not the end of the challenge: an ENS
  // lookup that throws must fall through to the NFT check the same way a non-.eth author does, so the
  // reason is returned rather than thrown.
  let ownerOfAddress: HexAddress | null | undefined;
  try {
    ownerOfAddress = await viemClient.getEnsAddress({
      name: normalize(ensAddress)
    });
  } catch (e) {
    // Trimmed for the author as well as the log: viem's full message repeats the RPC URL.
    const safeMessage = toLogSafeMessage(e, props.rpcUrls);
    props.diagnostics.push({
      level: "error",
      line: `ENS resolution of author address ${toPrintableToken(authorAddress)} failed: ${safeMessage}`
    });
    return `Failed to resolve ENS address of author.address: ${safeMessage}`;
  }

  if (!ownerOfAddress) {
    return "Failed to get owner of ENS address of author.address";
  }

  const walletValidationFailure = await validateWalletAddressWithCondition({
    authorWalletAddress: ownerOfAddress,
    condition: props.condition,
    contractAddress: props.contractAddress,
    chainTicker: props.chainTicker,
    abi: props.abi,
    error: props.error,
    rpcUrls: props.rpcUrls,
    diagnostics: props.diagnostics
  });

  return walletValidationFailure;
};

const NFT_AVATAR_DISABLED_REASON =
  "The NFT avatar source is disabled until a BSIP defines the avatar proof";

export const _verifyAuthorNftWalletAddress = async (
  props: SharedVerifyProps
): Promise<string | undefined> => {
  if (!props.publication.author.avatar) {
    return "Author has no avatar NFT set";
  }

  const nftAvatar = props.publication.author.avatar;

  const viemClient = createViemClient(props.rpcUrls, props.chainTicker);

  let currentOwner: HexAddress;
  try {
    if (typeof viemClient.readContract !== "function") {
      throw new Error("Viem readContract unavailable");
    }

    currentOwner = (await viemClient.readContract({
      abi: nftAbi,
      address: nftAvatar.address as HexAddress,
      functionName: "ownerOf",
      args: [nftAvatar.id]
    })) as HexAddress;
  } catch {
    return "Failed to read NFT contract";
  }

  const messageToBeSigned: Record<string, string | number> = {};
  messageToBeSigned.domainSeparator = "plebbit-author-avatar";
  messageToBeSigned.authorAddress = props.publication.author.address;
  messageToBeSigned.timestamp = nftAvatar.timestamp;
  messageToBeSigned.tokenAddress = nftAvatar.address;
  messageToBeSigned.tokenId = String(nftAvatar.id);

  const valid = await viemClient.verifyMessage({
    address: currentOwner,
    message: JSON.stringify(messageToBeSigned),
    signature: nftAvatar.signature.signature as HexAddress
  });

  if (!valid) {
    return "The signature of the nft avatar is invalid";
  }

  const nftWalletValidationFailure = await validateWalletAddressWithCondition({
    authorWalletAddress: currentOwner,
    condition: props.condition,
    contractAddress: props.contractAddress,
    chainTicker: props.chainTicker,
    abi: props.abi,
    error: props.error,
    rpcUrls: props.rpcUrls,
    diagnostics: props.diagnostics
  });

  return nftWalletValidationFailure;
};

const getContractCallResponse = async (props: {
  chainTicker: string;
  contractAddress: string;
  abi: Record<string, unknown>;
  authorWalletAddress: string;
  rpcUrls: string | undefined;
}): Promise<unknown> => {
  const viemClient = createViemClient(props.rpcUrls, props.chainTicker);

  const encodedParameters = encodeFunctionData({
    abi: [props.abi as AbiFunction],
    args: [props.authorWalletAddress as HexAddress]
  } as never);

  const encodedData = await viemClient.call({
    data: encodedParameters,
    to: props.contractAddress as HexAddress
  });

  if (!encodedData.data) {
    throw new Error("The call did not return with data");
  }

  const decodedData = decodeFunctionResult({
    abi: [props.abi as AbiFunction],
    data: encodedData.data
  } as never);

  return decodedData;
};

const parseCondition = (condition: string): {
  operator: SupportedConditionOperator;
  value: string;
} => {
  const operatorInCondition = supportedConditionOperators.find((operator) =>
    condition.startsWith(operator)
  );

  if (!operatorInCondition) {
    throw new Error(
      "Incorrect condition is set, make sure the condition operator is supported"
    );
  }

  const valueInCondition = condition.slice(operatorInCondition.length).trim();
  return {
    operator: operatorInCondition,
    value: valueInCondition
  };
};

// Whether evaluateConditionString will compare as bigints or as strings. A condition value of all
// digits is numeric; anything else falls back to a string comparison.
const isNumericConditionValue = (value: string): boolean => /^\d+$/.test(value);

// The settings-time counterpart of parseCondition, with messages naming the option rather than
// describing the parser's internals.
const validateConditionOption = (condition: string): void => {
  const operator = supportedConditionOperators.find((supportedOperator) =>
    condition.startsWith(supportedOperator)
  );

  if (!operator) {
    throw new Error(
      `option condition must start with one of ${supportedConditionOperators.join(", ")} ` +
        `(e.g. ">1000"), got "${condition}"`
    );
  }

  // Extracted with parseCondition rather than re-parsed here, so the hook can never bless a value the
  // challenge then reads differently. When these two drifted, "> 1000" validated as numeric and ran as
  // a String() comparison, which a balance of "99" satisfies.
  const { value } = parseCondition(condition);

  if (value === "") {
    throw new Error(
      `option condition "${condition}" has no value after the "${operator}" operator`
    );
  }

  // "=" against a string return value is a legitimate check. Ordering operators are not: a non-numeric
  // value makes evaluateConditionString compare with String(), so ">100" against a value of "99" would
  // pass on lexicographic order. That is always a misconfiguration rather than an intent.
  if (operator !== "=" && !isNumericConditionValue(value)) {
    throw new Error(
      `option condition "${condition}" compares with "${operator}" against a non-numeric value ` +
        `"${value}". Ordering comparisons need an unsigned integer, e.g. ">1000".`
    );
  }
};

const toComparableValue = (
  value: unknown,
  numeric: boolean
): ConditionComparable => {
  if (numeric) {
    return BigInt(value as string | number | bigint);
  }

  return String(value);
};

const evaluateConditionString = (
  condition: string,
  responseValue: unknown
): boolean => {
  const parsedCondition = parseCondition(condition);

  const isNumericCondition = isNumericConditionValue(parsedCondition.value);
  const conditionValueParsed = toComparableValue(
    parsedCondition.value,
    isNumericCondition
  );
  const responseValueParsed = toComparableValue(responseValue, isNumericCondition);

  if (typeof conditionValueParsed !== typeof responseValueParsed) {
    throw new Error("value of condition and response should be the same");
  }

  if (parsedCondition.operator === "=") {
    return responseValueParsed === conditionValueParsed;
  }
  if (parsedCondition.operator === ">") {
    return responseValueParsed > conditionValueParsed;
  }
  if (parsedCondition.operator === "<") {
    return responseValueParsed < conditionValueParsed;
  }

  throw new Error("Failed to parse condition. Please double check code and set condition");
};

const validateWalletAddressWithCondition = async (props: {
  authorWalletAddress: string;
  condition: string;
  chainTicker: string;
  contractAddress: string;
  abi: Record<string, unknown>;
  error: string | undefined;
  rpcUrls: string | undefined;
  diagnostics: Diagnostic[];
}): Promise<string | undefined> => {
  let contractCallResponse: unknown;
  try {
    contractCallResponse = await getContractCallResponse({
      chainTicker: props.chainTicker,
      contractAddress: props.contractAddress,
      abi: props.abi,
      authorWalletAddress: props.authorWalletAddress,
      rpcUrls: props.rpcUrls
    });
  } catch (e) {
    // The author only sees a generic reason, so this line is the owner's only way to learn the cause
    // (an RPC outage, a wrong contract address, an ABI that does not match the contract).
    props.diagnostics.push({
      level: "error",
      line:
        `Contract call to ${props.contractAddress} on chain '${props.chainTicker}' for wallet ${props.authorWalletAddress} failed: ` +
        toLogSafeMessage(e, props.rpcUrls)
    });
    return "Failed getting contract call response from blockchain.";
  }

  if (!evaluateConditionString(props.condition, contractCallResponse)) {
    return props.error || "Contract call response doesn't pass condition.";
  }

  return undefined;
};

const parseChallengeAbi = (abi: string): Record<string, unknown> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(abi) as unknown;
  } catch (cause) {
    throw new Error(
      `option abi is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("option abi must be a JSON object");
  }

  const obj = parsed as Record<string, unknown>;

  if ("type" in obj && obj["type"] !== undefined) {
    if (obj["type"] !== "function") {
      throw new Error(
        `option abi "type" must be "function", got "${String(obj["type"])}"`
      );
    }
  } else {
    obj["type"] = "function";
  }

  if (typeof obj["name"] !== "string" || obj["name"].length === 0) {
    throw new Error(
      'option abi must have a "name" string property (the contract function name, e.g. "balanceOf")'
    );
  }

  if (!Array.isArray(obj["inputs"])) {
    throw new Error('option abi must have an "inputs" array property');
  }
  if (obj["inputs"].length !== 1) {
    throw new Error(
      'option abi "inputs" must have exactly one parameter (the address input for the wallet to check)'
    );
  }
  const firstInput = obj["inputs"][0] as Record<string, unknown> | undefined;
  if (
    typeof firstInput !== "object" ||
    firstInput === null ||
    firstInput["type"] !== "address"
  ) {
    throw new Error('option abi "inputs[0].type" must be "address"');
  }

  if (!Array.isArray(obj["outputs"])) {
    throw new Error('option abi must have an "outputs" array property');
  }
  if (obj["outputs"].length === 0) {
    throw new Error('option abi "outputs" must have at least one entry');
  }

  const validMutabilities = ["pure", "view", "nonpayable", "payable"];
  if (!("stateMutability" in obj) || obj["stateMutability"] === undefined) {
    if (obj["constant"] === true) {
      obj["stateMutability"] = "view";
    } else {
      obj["stateMutability"] = "nonpayable";
    }
  } else if (!validMutabilities.includes(obj["stateMutability"] as string)) {
    throw new Error(
      'option abi "stateMutability" must be one of: pure, view, nonpayable, payable'
    );
  }

  return obj;
};

// The part of a settings entry this challenge reads. Readonly because validateChallengeSettings gets a
// frozen copy of the community.
interface OwnChallengeSetting {
  readonly options?: Readonly<Record<string, string>> | undefined;
  readonly publicOptions?: readonly string[] | undefined;
}

// pkc-js passes the hooks no challengeSettings (pkc-js#651): the entry is the one at challengeIndex in
// the community's settings. In getChallenge the community is the live instance, so this must run before
// the first await: an edit that lands later can put another challenge's entry at the same index.
const getOwnChallengeSetting = (
  community: {
    readonly settings?:
      | { readonly challenges?: readonly OwnChallengeSetting[] | undefined }
      | undefined;
  },
  challengeIndex: number
): OwnChallengeSetting => {
  const ownSetting = community.settings?.challenges?.[challengeIndex];
  if (!ownSetting) {
    throw new Error(`community.settings.challenges has no entry at index ${challengeIndex}`);
  }
  return ownSetting;
};

// Semantic validation of the owner's settings, run by pkc-js on every edit, community creation and
// community start. Core already enforces what optionInputs describes (undeclared keys, missing
// required options, publicOptions naming an option that does not exist), so everything here is a check
// only this package can make. Sync and no network on purpose: it runs on every community start, so an
// RPC reachability check here would turn a provider outage into a startup failure. That check belongs
// in getChallenge, where an outage costs one publish.
//
// Every rejection below currently surfaces as a per-author challenge failure at publish time, which is
// the wrong audience: the author cannot fix the community's ABI.
const assertValidChallengeSettings = (challengeSettings: OwnChallengeSetting): void => {
  const options = challengeSettings.options ?? {};
  const { chainTicker, address, abi, condition, rpcUrls } = options;

  // Publication is the owner's call for every option but this one. RPC URLs routinely carry a provider
  // API key in the path (https://eth-mainnet.g.alchemy.com/v2/<KEY>), the published record is public and
  // permanent, and no client needs them anyway since the community node is what makes the contract call.
  // A leak with no upside is not a policy choice, so it is refused rather than left to the owner.
  if (challengeSettings.publicOptions?.includes("rpcUrls")) {
    throw new Error(
      "rpcUrls cannot be listed in publicOptions: RPC URLs commonly embed a provider API key, " +
        "and publishing one exposes it to everyone. Clients never use these endpoints, only the community node does."
    );
  }

  for (const url of parseRpcUrls(rpcUrls)) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new Error(`option rpcUrls contains an entry that is not a valid URL: "${url}"`);
    }

    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error(
        `option rpcUrls entry "${url}" must use http: or https:, got "${parsedUrl.protocol}"`
      );
    }
  }

  // Without a ticker viem has no built-in RPC to fall back on, and every call throws UrlRequiredError
  // before it is even sent. chainTicker is `required` so core has already rejected a missing one; this
  // only covers a ticker that is set but not one this package can map to a chain.
  if (
    chainTicker !== undefined &&
    parseRpcUrls(rpcUrls).length === 0 &&
    !getChainFromTicker(chainTicker)
  ) {
    throw new Error(
      `option rpcUrls is required for chainTicker "${chainTicker}": it has no built-in RPC. ` +
        `Tickers with a built-in RPC are: ${knownChainTickers.join(", ")}.`
    );
  }

  // strict: false because checksum casing is not what makes an address usable here, and an owner who
  // pastes a lowercased address from a block explorer has not made a mistake worth blocking an edit for.
  if (address !== undefined && !isAddress(address, { strict: false })) {
    throw new Error(
      `option address is not a valid EVM address: "${address}". It must be 0x followed by 40 hex characters.`
    );
  }

  // Same parser getChallenge uses, so an ABI accepted here cannot be rejected at challenge time.
  if (abi !== undefined) {
    parseChallengeAbi(abi);
  }

  if (condition !== undefined) {
    validateConditionOption(condition);
  }
};

const validateChallengeSettings = ({
  community,
  challengeIndex,
  log
}: ValidateChallengeSettingsArgsInput): void => {
  const challengeSettings = getOwnChallengeSetting(community, challengeIndex);
  try {
    assertValidChallengeSettings(challengeSettings);
  } catch (e) {
    log.error(
      `Rejected the challenge settings: ${toLogSafeMessage(e, challengeSettings.options?.rpcUrls)}`
    );
    throw e;
  }
};

const getChallenge = async ({
  challengeIndex,
  challengeRequestMessage,
  community,
  log
}: GetChallengeArgsInput): Promise<ChallengeResultInput> => {
  let { chainTicker, address, abi, condition, error, rpcUrls } =
    getOwnChallengeSetting(community, challengeIndex).options || {};

  if (!chainTicker) {
    throw new Error("missing option chainTicker");
  }
  if (!address) {
    throw new Error("missing option address");
  }
  if (!abi) {
    throw new Error("missing option abi");
  }
  if (!condition) {
    throw new Error("missing option condition");
  }

  const doesConditionStartWithSupportedOperator =
    supportedConditionOperators.find((operator) => condition.startsWith(operator));
  if (!doesConditionStartWithSupportedOperator) {
    throw new Error("Condition uses unsupported comparison operator");
  }

  const parsedAbi = parseChallengeAbi(abi);
  const publication = derivePublicationFromChallengeRequest(challengeRequestMessage);

  const diagnostics: Diagnostic[] = [];
  const sharedProps: SharedVerifyProps = {
    diagnostics,
    pkc: community._pkc,
    abi: parsedAbi,
    condition,
    error,
    chainTicker,
    publication,
    contractAddress: address,
    rpcUrls
  };

  const invalidWalletEntryReason = await findInvalidWalletEntry(publication, diagnostics);
  if (invalidWalletEntryReason) {
    writeDiagnostics(log, diagnostics);
    return { success: false, error: invalidWalletEntryReason };
  }

  const walletFailureReason = await verifyAuthorWalletAddress(sharedProps);
  if (!walletFailureReason) {
    return { success: true };
  }

  const ensAuthorAddressFailureReason = await verifyAuthorENSAddress(sharedProps);
  if (!ensAuthorAddressFailureReason) {
    return { success: true };
  }

  // The NFT avatar source is disabled until a BSIP defines the avatar proof (BSIP-22 covers wallets
  // only). The legacy avatar message is signed over author.address with a plebbit- separator, which
  // has the same problems BSIP-22 fixed for wallets. verifyAuthorNftWalletAddress is kept, unreachable,
  // so that re-enabling it is a small change.
  // Tracking: https://github.com/bitsocialnet/evm-contract-challenge/issues/11
  const nftWalletAddressFailureReason = NFT_AVATAR_DISABLED_REASON;

  const errorString =
    `Author (${toPrintableToken(publication.author.address)}) has failed all EVM challenges, ` +
    `walletFailureReason='${walletFailureReason}', ` +
    `ensAuthorAddressFailureReason='${ensAuthorAddressFailureReason}', ` +
    `nftWalletAddressFailureReason='${nftWalletAddressFailureReason}'`;

  writeDiagnostics(log, diagnostics);
  log.trace(errorString);
  return { success: false, error: errorString };
};

// log is part of the factory args since pkc-js 0.0.165. The factory itself has nothing to log.
function evmContractChallenge({
  challengeSettings
}: {
  challengeSettings: CommunityChallengeSetting;
  log: ChallengeLog;
}): ChallengeFileInput {
  const chainTicker = challengeSettings?.options?.chainTicker;
  const type = `chain/${chainTicker || "eth"}` as ChallengeInput["type"];
  return {
    getChallenge,
    optionInputs,
    type,
    description,
    validateChallengeSettings
  };
}

// createViemClient/createEnsViemClient/getChainFromTicker are exported for the tests only: index.ts
// re-exports just the default and the types, so these are not part of the package's public API.
export {
  description,
  optionInputs,
  validateChallengeSettings,
  createViemClient,
  createEnsViemClient,
  getChainFromTicker,
  _clearViemClientCache
};
export default evmContractChallenge;
