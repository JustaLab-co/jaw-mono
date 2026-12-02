// Fetches a LI.FI quote for a same-chain swap and prints the two calls the MCP server sends for it
// (approve the diamond, then the diamond call) as the `calls` JSON of the playground's wallet_sendCalls.
// It also runs the signing screen's reader on the diamond call, so a quote that would be blocked shows here.
//
//   bun tools/verify/lifi-quote.mts --account 0x... [--chain 84532] [--amount 1000000] [--from <token>] [--to <token>]
import { encodeFunctionData, erc20Abi, type Address, type Hex } from 'viem';
import { BRIDGE_CHAINS } from '../../packages/ui/src/utils/bridgeCalls/contracts';
import { readLifiCall } from '../../packages/ui/src/utils/bridgeCalls/lifi';
import { BridgeContracts } from '../../packages/ui/src/utils/bridgeCalls/table';

const USDC: Record<number, Address> = {
  84532: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  8453: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
};
const WETH: Address = '0x4200000000000000000000000000000000000006';

const flag = (name: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? undefined : process.argv[at + 1];
};
const account = flag('account');
if (!account) throw new Error('--account is required: the address that signs and receives');
const chainId = Number(flag('chain') ?? 84532);
const fromToken = flag('from') ?? USDC[chainId];
const toToken = flag('to') ?? WETH;
const fromAmount = flag('amount') ?? '1000000';
if (!fromToken) throw new Error(`no default token for chain ${chainId}: pass --from`);

const query = new URLSearchParams({
  fromChain: String(chainId),
  toChain: String(chainId),
  fromToken,
  toToken,
  fromAmount,
  fromAddress: account,
});
const response = await fetch(`https://li.quest/v1/quote?${query}`);
const quote = await response.json();
if (!response.ok) throw new Error(`li.quest ${response.status}: ${quote.message ?? 'no message'}`);

if (!quote.transactionRequest)
  throw new Error(`li.quest returned no transactionRequest: ${JSON.stringify(quote).slice(0, 200)}`);
const tx = quote.transactionRequest as { to: Address; data: Hex; value: string };
const approve = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [tx.to, BigInt(fromAmount)] });
const calls = [
  { to: fromToken, data: approve, value: '0x0' },
  { to: tx.to, data: tx.data, value: tx.value },
];

const contracts = new BridgeContracts({ version: 1, chains: BRIDGE_CHAINS });
const read = readLifiCall(contracts, { chainId, ...tx });
const verdict =
  read?.kind === 'swap'
    ? `swap read, re-encodes exactly: sends ${read.send.amount} of ${read.send.token.address}, at least ${read.receive.amount.amount} of ${read.receive.amount.token.address} to ${read.receiver}`
    : read
      ? 'unreadable: the screen keeps Confirm disabled for this call'
      : `not read: ${tx.to} is not the pinned diamond of chain ${chainId}`;

console.error(`quote     ${quote.tool}, toAmountMin ${quote.estimate.toAmountMin}`);
console.error(`reader    ${verdict}`);
console.log(JSON.stringify(calls, null, 2));
