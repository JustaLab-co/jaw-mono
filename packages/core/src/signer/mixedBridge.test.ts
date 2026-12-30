import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    concatHex,
    encodeAbiParameters,
    encodeFunctionData,
    padHex,
    parseAbi,
    parseAbiParameters,
    slice,
    type Hex,
} from 'viem';

import { sdkstore } from '../store/index.js';
import { SDK_VERSION } from '../sdk-info.js';
import { AppSpecificSigner } from './app-specific/AppSpecificSigner.js';
import { CrossPlatformSigner } from './cross-platform/CrossPlatformSigner.js';

const ACCOUNT = '0x1111111111111111111111111111111111111111';
const TOKEN = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const WORD = padHex(ACCOUNT, { size: 32 });
const [BASE, ARBITRUM, SEPOLIA, BASE_SEPOLIA, UNLISTED] = [8453, 42161, 11155111, 84532, 999_999];
const LIFI_DIAMOND = '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE';
const LIFI_ON_SEPOLIA = '0xeCeC3970Ca674278DA8D9B1c484ACaF6B20181F5';

const NAMES: Record<number, string> = {
    [BASE]: 'Base',
    [ARBITRUM]: 'Arbitrum One',
    [SEPOLIA]: 'Sepolia',
    [BASE_SEPOLIA]: 'Base Sepolia',
};
const refusal = (from: number, to: number) => ({
    code: -32602,
    message: `This bridge mixes a real network and a test network: ${NAMES[from]} and ${NAMES[to]}. Use networks of the same kind.`,
});

type Call = { to: string; data: Hex };

const POOL_ABI = parseAbi([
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
const POOL = '0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64';

const across = (to: number): Call => ({
    to: POOL,
    data: encodeFunctionData({
        abi: POOL_ABI,
        functionName: 'deposit',
        args: [WORD, WORD, WORD, WORD, 10n, 9n, BigInt(to), WORD, 1, 2, 3, '0x'],
    }),
});

// startBridgeTokensViaAcrossV4: every LI.FI bridge function takes this struct first.
const LIFI_BRIDGE = parseAbiParameters([
    'BridgeData bridgeData',
    'struct BridgeData { bytes32 transactionId; string bridge; string integrator; address referrer; address sendingAssetId; address receiver; uint256 minAmount; uint256 destinationChainId; bool hasSourceSwaps; bool hasDestinationCall; }',
]);
const lifi = (to: number, diamond = LIFI_DIAMOND): Call => ({
    to: diamond,
    data: concatHex([
        '0x12345678',
        encodeAbiParameters(LIFI_BRIDGE, [
            {
                transactionId: WORD,
                bridge: 'across',
                integrator: 'jaw',
                referrer: ACCOUNT,
                sendingAssetId: TOKEN,
                receiver: ACCOUNT,
                minAmount: 10n,
                destinationChainId: BigInt(to),
                hasSourceSwaps: false,
                hasDestinationCall: false,
            },
        ]),
    ]),
});

const approve: Call = {
    to: TOKEN,
    data: encodeFunctionData({
        abi: parseAbi(['function approve(address spender, uint256 amount)']),
        args: [POOL, 10n],
    }),
};

const sendCalls = (chainId: number | undefined, ...calls: Call[]) => ({
    method: 'wallet_sendCalls',
    params: [{ version: '1.0', chainId, calls }],
});
const sendTransaction = (chainId: number | undefined, call: Call) => ({
    method: 'eth_sendTransaction',
    params: [{ ...call, chainId }],
});
const METHODS = { wallet_sendCalls: sendCalls, eth_sendTransaction: sendTransaction };

// Each mode opens its screen through one function. It fails with OPENED, so a request that gets
// that far ends there.
const OPENED = new Error('the screen opened');
const metadata = { appName: 'Test App', appLogoUrl: null, defaultChainId: BASE };
const MODES = {
    popup: (open: () => Promise<never>) =>
        new CrossPlatformSigner({ metadata, callback: null, communicator: { waitForPopupLoaded: open } as never }),
    embedded: (open: () => Promise<never>) =>
        new AppSpecificSigner({ metadata, callback: null, uiHandler: { request: open }, apiKey: 'key' }),
};

describe.each(Object.entries(MODES))('given an app connected in %s mode', (mode, signerOf) => {
    const open = vi.fn<() => Promise<never>>();

    beforeEach(() => {
        open.mockReset().mockRejectedValue(OPENED);
        connect(BASE);
    });

    function connect(chainId: number) {
        const chains = [BASE, ARBITRUM, SEPOLIA, BASE_SEPOLIA].map((id) => ({ id }));
        sdkstore.setState(
            {
                chains,
                keys: {},
                account: { accounts: [ACCOUNT], chain: { id: chainId }, connectedAt: Date.now() },
                config: { version: SDK_VERSION },
                callStatuses: {},
            },
            true
        );
    }

    async function expectRefused(request: { method: string; params: unknown[] }, from: number, to: number) {
        await expect(signerOf(open).request(request)).rejects.toMatchObject(refusal(from, to));
        expect(open).not.toHaveBeenCalled();
    }

    async function expectOpened(request: { method: string; params: unknown[] }) {
        await expect(signerOf(open).request(request)).rejects.toBe(OPENED);
        expect(open).toHaveBeenCalledOnce();
    }

    it('when the connected network is no longer configured, then the network it is sent on counts', async () => {
        connect(SEPOLIA);
        sdkstore.setState({ chains: [{ id: BASE }] });
        // The popup is sent the connected network, and the embedded screen the default one.
        const [same, other] = mode === 'popup' ? [BASE_SEPOLIA, BASE] : [ARBITRUM, SEPOLIA];
        await expectOpened(sendCalls(undefined, across(same)));
        open.mockClear();
        await expectRefused(sendCalls(undefined, across(other)), mode === 'popup' ? SEPOLIA : BASE, other);
    });

    it.each([
        ['0x864b314D4C5a0399368609581d3E8933a63b9232', 57073, 'Ink'],
        ['0xDE1E598b81620773454588B85D6b5D4eEC32573e', 59144, 'Linea Mainnet'],
        ['0xB477751B76CF82d00a686A1232f5fCD772414Af3', 4663, 'Robinhood Chain'],
        ['0x026F252016A7C47CDEf1F05a3Fc9E20C92a49C37', 143, 'Monad'],
        ['0xA4072583658Fae592A3506A42431cb6316a8d40b', 5042, 'Arc'],
        ['0x198FC70Dfe05E755C81e54bd67Bff3F729344B9b', 14, 'Flare Mainnet'],
    ])('when LI.FI at %s bridges from %i to Sepolia, then it is refused', async (diamond, from, name) => {
        connect(from);
        sdkstore.setState({ chains: [{ id: from }] });
        await expect(signerOf(open).request(sendCalls(from, lifi(SEPOLIA, diamond)))).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining(`${name} and Sepolia`),
        });
        expect(open).not.toHaveBeenCalled();
    });

    it.each([
        ['0x816Fc6EeE47e3157A666827a0C06205294C81770', BASE_SEPOLIA, 'Base Sepolia'],
        [LIFI_ON_SEPOLIA, SEPOLIA, 'Sepolia'],
        ['0x2eC99F867e78445148974c36588805653F119787', 11155420, 'OP Sepolia'],
        ['0xFf70F4A1d11995621854F3692acF286d8aCd04b2', 5042002, 'Arc Testnet'],
    ])('when LI.FI at %s bridges from %i to Base, then it is refused', async (diamond, from, name) => {
        connect(from);
        sdkstore.setState({ chains: [{ id: from }] });
        await expect(signerOf(open).request(sendCalls(from, lifi(BASE, diamond)))).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining(`${name} and Base`),
        });
        expect(open).not.toHaveBeenCalled();
    });

    it.each([
        ['startBridgeTokensViaGasZip', '0xfc5f1003'],
        ['swapAndStartBridgeTokensViaGasZip', '0x606326ff'],
    ])('when LI.FI bridges from Base to Sepolia with %s, then it goes on to the screen', async (_name, selector) => {
        const { to, data } = lifi(SEPOLIA);
        await expectOpened(sendCalls(BASE, { to, data: concatHex([selector as Hex, slice(data, 4)]) }));
    });

    describe.each(Object.entries(METHODS))('when %s asks for a bridge', (_method, request) => {
        it.each([
            ['Across', BASE, SEPOLIA, across(SEPOLIA)],
            ['Across', SEPOLIA, BASE, across(BASE)],
            ['LI.FI', BASE, SEPOLIA, lifi(SEPOLIA)],
            ['LI.FI', SEPOLIA, BASE, lifi(BASE, LIFI_ON_SEPOLIA)],
        ])('then %s from %i to %i is refused and nothing opens', async (_bridge, from, to, call) => {
            await expectRefused(request(from, call), from, to);
        });

        it('then the connected network counts when the request names none', async () => {
            connect(SEPOLIA);
            await expectRefused(request(undefined, across(BASE)), SEPOLIA, BASE);
        });

        it.each([
            ['Across from Base to Arbitrum', BASE, across(ARBITRUM)],
            ['LI.FI from Base to Arbitrum', BASE, lifi(ARBITRUM)],
            ['Across from Base Sepolia to Sepolia', BASE_SEPOLIA, across(SEPOLIA)],
            ['LI.FI from Base Sepolia to Sepolia', BASE_SEPOLIA, lifi(SEPOLIA)],
            ['Across to a network core does not list', BASE, across(UNLISTED)],
            ['LI.FI to a network core does not list', BASE, lifi(UNLISTED)],
            ['a cut Across deposit', BASE, { to: POOL, data: across(SEPOLIA).data.slice(0, 300) as Hex }],
            ['a cut LI.FI call', BASE, { to: LIFI_DIAMOND, data: lifi(SEPOLIA).data.slice(0, 300) as Hex }],
            ['a selector alone', BASE, { to: LIFI_DIAMOND, data: '0x12345678' as Hex }],
            ['LI.FI calldata sent to another contract', BASE, lifi(SEPOLIA, TOKEN)],
        ])('then %s goes on to the screen', async (_case, from, call) => {
            await expectOpened(request(from, call));
        });
    });

    it('when a mixed bridge comes after an approve, then the whole batch is refused', async () => {
        await expectRefused(sendCalls(BASE, approve, across(SEPOLIA)), BASE, SEPOLIA);
    });

    it('when a mixed bridge has its calldata in upper case, then it is refused', async () => {
        const { to, data } = across(SEPOLIA);
        await expectRefused(sendCalls(BASE, { to, data: `0x${data.slice(2).toUpperCase()}` }), BASE, SEPOLIA);
    });

    it('when a call has no data, then it goes on to the screen', async () => {
        await expectOpened({ method: 'eth_sendTransaction', params: [{ to: LIFI_DIAMOND, chainId: BASE }] });
    });

    const [addr, word] = [ACCOUNT, WORD] as const;
    const deposit = {
        inputToken: addr,
        outputToken: word,
        outputAmount: 9n,
        depositor: addr,
        recipient: word,
        destinationChainId: BigInt(SEPOLIA),
        exclusiveRelayer: word,
        quoteTimestamp: 1,
        fillDeadline: 2,
        exclusivityParameter: 3,
        message: '0x',
    } as const;
    const chain = BigInt(SEPOLIA);
    it.each([
        ['depositV3', [addr, addr, addr, addr, 10n, 9n, chain, addr, 1, 2, 3, '0x']],
        ['depositNow', [word, word, word, word, 10n, 9n, chain, word, 2, 3, '0x']],
        ['unsafeDeposit', [word, word, word, word, 10n, 9n, chain, word, 7n, 1, 2, 3, '0x']],
        ['depositNative', [addr, addr, word, addr, 10n, word, 9n, chain, word, 1, 2, 3, '0x']],
        [
            'swapAndBridge',
            [
                {
                    submissionFees: { amount: 0n, recipient: addr },
                    depositData: deposit,
                    swapToken: addr,
                    exchange: addr,
                    transferType: 0,
                    swapTokenAmount: 10n,
                    minExpectedInputTokenAmount: 9n,
                    routerCalldata: '0x',
                    enableProportionalAdjustment: false,
                    spokePool: addr,
                    nonce: 0n,
                },
            ],
        ],
    ])('when the mixed Across deposit is a %s, then it is refused', async (functionName, args) => {
        const data = encodeFunctionData({ abi: POOL_ABI, functionName, args } as never);
        await expectRefused(sendCalls(BASE, { to: POOL, data }), BASE, SEPOLIA);
    });
});

describe.each(Object.entries(METHODS))('given a %s in embedded mode', (_method, request) => {
    it('when the app switches network right after it, then the screen opens on the network that was checked', async () => {
        sdkstore.setState(
            {
                chains: [{ id: BASE }, { id: BASE_SEPOLIA }],
                keys: {},
                account: { accounts: [ACCOUNT], chain: { id: BASE_SEPOLIA }, connectedAt: Date.now() },
                config: { version: SDK_VERSION },
                callStatuses: {},
            },
            true
        );
        const open = vi.fn().mockRejectedValue(OPENED);
        const signer = MODES.embedded(open);

        const pending = signer.request(request(undefined, across(SEPOLIA)));
        const switched = signer.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x2105' }] });

        await expect(pending).rejects.toBe(OPENED);
        await switched;
        expect(open.mock.calls[0][0].data.chainId).toBe(BASE_SEPOLIA);
    });
});
