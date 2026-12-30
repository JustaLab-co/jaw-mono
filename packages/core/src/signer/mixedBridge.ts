import { decodeAbiParameters, decodeFunctionData, parseAbi, parseAbiParameters, slice, type Hex } from 'viem';

import { MAINNET_CHAINS, TESTNET_CHAINS } from '../account/smartAccount.js';
import { standardErrors } from '../errors/index.js';
import type { NormalizedCall } from '../rpc/sendCallsParams.js';

const ACROSS_DEPOSITS = parseAbi([
    'function deposit(bytes32 depositor, bytes32 recipient, bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message)',
    'function depositV3(address depositor, address recipient, address inputToken, address outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, address exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message)',
    'function depositNow(bytes32 depositor, bytes32 recipient, bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint32 fillDeadlineOffset, uint32 exclusivityParameter, bytes message)',
    'function unsafeDeposit(bytes32 depositor, bytes32 recipient, bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint256 depositNonce, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message)',
    'function depositNative(address spokePool, address depositor, bytes32 recipient, address inputToken, uint256 inputAmount, bytes32 outputToken, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message)',
    'struct Fees { uint256 amount; address recipient; }',
    'struct BaseDepositData { address inputToken; bytes32 outputToken; uint256 outputAmount; address depositor; bytes32 recipient; uint256 destinationChainId; bytes32 exclusiveRelayer; uint32 quoteTimestamp; uint32 fillDeadline; uint32 exclusivityParameter; bytes message; }',
    'struct SwapAndDepositData { Fees submissionFees; BaseDepositData depositData; address swapToken; address exchange; uint8 transferType; uint256 swapTokenAmount; uint256 minExpectedInputTokenAmount; bytes routerCalldata; bool enableProportionalAdjustment; address spokePool; uint256 nonce; }',
    'function swapAndBridge(SwapAndDepositData swapAndDepositData)',
]);
// LI.FI's bridge functions take this struct first, except the Packed ones, which are not read.
const LIFI_BRIDGE = parseAbiParameters([
    'BridgeData bridgeData',
    'struct BridgeData { bytes32 transactionId; string bridge; string integrator; address referrer; address sendingAssetId; address receiver; uint256 minAmount; uint256 destinationChainId; bool hasSourceSwaps; bool hasDestinationCall; }',
]);
// LiFiDiamond in deployments/<network>.json of lifinance/contracts.
const LIFI_DIAMONDS = [
    '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE',
    '0x864b314D4C5a0399368609581d3E8933a63b9232', // Ink, Soneium, Unichain
    '0xDE1E598b81620773454588B85D6b5D4eEC32573e', // Linea
    '0xB477751B76CF82d00a686A1232f5fCD772414Af3', // Robinhood Chain
    '0x026F252016A7C47CDEf1F05a3Fc9E20C92a49C37', // Monad
    '0x816Fc6EeE47e3157A666827a0C06205294C81770', // Base Sepolia
].map((address) => address.toLowerCase());

/**
 * Refuses a request with a bridge between a real and a test network, which is never filled.
 * It reads only direct calls to Across and LI.FI, whose calldata says the destination.
 */
export function refuseMixedBridge(chainId: number, calls: readonly NormalizedCall[]): void {
    for (const call of calls) {
        const chains = [chainId, destinationOf(call)];
        const real = MAINNET_CHAINS.find(({ id }) => chains.includes(id));
        const test = TESTNET_CHAINS.find(({ id }) => chains.includes(id));
        if (!real || !test) continue;

        const [from, to] = real.id === chainId ? [real, test] : [test, real];
        throw standardErrors.rpc.invalidParams(
            `This bridge mixes a real network and a test network: ${from.name} and ${to.name}. Use networks of the same kind.`
        );
    }
}

function destinationOf(call: NormalizedCall): number | undefined {
    const data = (call.data ?? '0x').toLowerCase() as Hex;
    try {
        if (LIFI_DIAMONDS.includes(call.to.toLowerCase())) {
            return Number(decodeAbiParameters(LIFI_BRIDGE, slice(data, 4))[0].destinationChainId);
        }
        const { functionName, args } = decodeFunctionData({ abi: ACROSS_DEPOSITS, data });
        if (functionName === 'swapAndBridge') return Number(args[0].depositData.destinationChainId);
        return Number(functionName === 'depositNative' ? args[7] : args[6]);
    } catch {
        // Not a bridge, or calldata nobody can read.
        return undefined;
    }
}
