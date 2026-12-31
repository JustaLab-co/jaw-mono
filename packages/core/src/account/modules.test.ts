/** The installs a grant or a guardian brings, against `cast` calldata (vectors/README.md). Only the network is faked. */
import {
    createClient,
    custom,
    decodeFunctionData,
    encodeAbiParameters,
    encodeErrorResult,
    type Address,
    type Hex,
    decodeAbiParameters,
    getAddress,
    pad,
    parseAbiParameters,
} from 'viem';
import { baseSepolia } from 'viem/chains';
import { beforeEach, describe, expect, it } from 'vitest';
import { accountVectors, permissionVectors, RECIPE } from '../../testing/v2Vectors.js';
import { jawAccountAbi } from './abi/jawAccount.js';
import { recoveryModuleAbi } from './abi/recoveryModule.js';
import {
    buildAddGuardianCalls,
    MODULE_TYPE_EXECUTOR,
    MODULE_TYPE_RECOVERY,
    MODULE_TYPE_VALIDATOR,
    permissionInstalls,
    type Guardian,
} from './modules.js';

const [, { address: ACCOUNT }] = accountVectors.accounts;
const { permissionModule, recoveryModule } = RECIPE;

/** What is installed on the account, or null before it is deployed. */
let installed: Array<[bigint, Address]> | null;
/** The code at every other address. */
let codeElsewhere: Hex;
/** Whether the node that says what is installed is behind. */
let isBehind: boolean;
const client = createClient({
    chain: baseSepolia,
    transport: custom({
        async request({ method, params }) {
            if (method === 'eth_getCode') {
                if (params[0].toLowerCase() !== ACCOUNT.toLowerCase()) return codeElsewhere;
                return installed ? '0x01' : '0x';
            }
            const { functionName, args } = decodeFunctionData({ abi: jawAccountAbi, data: params[0].data });
            expect(params[0].to).toBe(ACCOUNT);
            if (functionName === 'installModule') {
                expect(params[0].from).toBe(ACCOUNT); // Only the account may install.
                const current = installed!.find(([t]) => t === MODULE_TYPE_RECOVERY)?.[1];
                if (!current) return '0x';
                const errorName = 'JawAccount_RecoveryModuleAlreadyInstalled';
                const data = encodeErrorResult({ abi: jawAccountAbi, errorName, args: [current] });
                throw Object.assign(new Error('execution reverted'), { code: 3, data });
            }
            expect(functionName).toBe('isModuleInstalled');
            const [type, module] = args as readonly unknown[];
            const found = !isBehind && installed!.some(([t, m]) => t === type && m === module);
            return encodeAbiParameters([{ type: 'bool' }], [found]);
        },
    }),
});

beforeEach(() => {
    installed = [];
    codeElsewhere = '0x';
    isBehind = false;
});

describe('permissionInstalls', () => {
    const validator = { to: ACCOUNT, data: permissionVectors.calls.installValidator };
    const executor = { to: ACCOUNT, data: permissionVectors.calls.installExecutor };
    const revokeAll = { to: ACCOUNT, data: permissionVectors.calls.revokeAll };
    const asValidator: [bigint, Address] = [MODULE_TYPE_VALIDATOR, permissionModule];
    const asExecutor: [bigint, Address] = [MODULE_TYPE_EXECUTOR, permissionModule];

    it.each([
        ['an account that is not deployed', null, [validator, executor]],
        ['an account without it', [], [validator, executor]],
        ['an account with another module', [[MODULE_TYPE_VALIDATOR, recoveryModule]], [validator, executor]],
        // The owner stopped the old permissions by uninstalling the executor. Its reinstall must not start them again.
        ['an account with only the validator', [asValidator], [revokeAll, executor]],
        ['an account with only the executor', [asExecutor], [validator]],
        ['an account with recovery only', [[MODULE_TYPE_RECOVERY, recoveryModule]], [validator, executor]],
        ['an account with both', [asValidator, asExecutor], []],
    ] as Array<[string, typeof installed, unknown[]]>)('gives what is missing on %s', async (_, state, calls) => {
        installed = state;
        expect(await permissionInstalls(client, ACCOUNT, permissionModule)).toEqual(calls);
    });

    it('fails when the chain cannot be read, instead of guessing', async () => {
        const down = createClient({
            chain: baseSepolia,
            transport: custom({ request: () => Promise.reject(new Error('node down')) }, { retryCount: 0 }),
        });
        await expect(permissionInstalls(down, ACCOUNT, permissionModule)).rejects.toThrow('node down');
    });
});

describe('buildAddGuardianCalls', () => {
    const { guardian, install, add } = accountVectors.addGuardian;
    const other = { ...guardian, signer: `0x${'11'.repeat(64)}` as Hex };
    const build = (...guardians: Guardian[]) => buildAddGuardianCalls(client, ACCOUNT, recoveryModule, guardians);

    it.each([
        ['is not deployed', null],
        ['has no recovery', []],
    ])('installs recovery with the guardian when the account %s', async (_, state) => {
        installed = state;
        expect(await build(guardian)).toEqual([{ to: ACCOUNT, data: install }]);
    });

    it('only adds the guardian once recovery is installed', async () => {
        installed = [[MODULE_TYPE_RECOVERY, recoveryModule]];
        expect(await build(guardian)).toEqual([{ to: recoveryModule, data: add }]);
    });

    // Two installs in one operation would revert, and no guardian would be added.
    it('puts two guardians in one install', async () => {
        const calls = await build(guardian, other);
        expect(calls.map(({ to }) => to)).toEqual([ACCOUNT]);
        const { functionName, args } = decodeFunctionData({ abi: jawAccountAbi, data: calls[0].data });
        const init = parseAbiParameters(
            '(address verifier, bytes signer, uint32 delay)[] guardians, uint256 threshold'
        );
        expect(functionName).toBe('installModule');
        expect(decodeAbiParameters(init, args![2] as Hex)).toEqual([[guardian, other], 1n]);
    });

    it('adds two guardians with a call for each once recovery is installed', async () => {
        installed = [[MODULE_TYPE_RECOVERY, recoveryModule]];
        const calls = await build(guardian, other);
        const signers = calls.map(({ data }) => decodeFunctionData({ abi: recoveryModuleAbi, data }).args);
        expect(calls.map(({ to }) => to)).toEqual([recoveryModule, recoveryModule]);
        expect(signers).toEqual([[guardian], [other]]);
    });

    it('refuses an empty list', async () => {
        await expect(build()).rejects.toThrow('no guardian');
    });

    it('says so when the account has another recovery module', async () => {
        installed = [[MODULE_TYPE_RECOVERY, permissionModule]];
        await expect(build(guardian)).rejects.toThrow(`another recovery module, ${getAddress(permissionModule)}`);
    });

    // Uninstalling it, as for another module, would end every guardian.
    it('only adds the guardian when a node that is behind said recovery is missing', async () => {
        installed = [[MODULE_TYPE_RECOVERY, recoveryModule]];
        isBehind = true;
        expect(await build(guardian)).toEqual([{ to: recoveryModule, data: add }]);
    });

    // The module would take these, and the account could then never be recovered.
    it.each([
        ['a plain address', `0x${'11'.repeat(20)}`],
        ['a key with its prefix', `0x04${'11'.repeat(64)}`],
        ['32 bytes that are not an address', `0x${'11'.repeat(32)}`],
        ['the zero address', `0x${'00'.repeat(32)}`],
        ['a key that lost a digit', `0x${'1'.repeat(127)}`],
    ] as const)('refuses %s, also next to a good guardian', async (_, signer) => {
        await expect(build(other, { ...guardian, signer })).rejects.toThrow('64-byte');
    });

    describe('with an address as the guardian', () => {
        const byAddress = { ...guardian, signer: pad(`0x${'11'.repeat(20)}`) };

        it('refuses a smart account', async () => {
            codeElsewhere = '0x6080';
            await expect(build(byAddress)).rejects.toThrow('smart account');
        });

        it('refuses the account itself, also before it is deployed', async () => {
            installed = null;
            await expect(build({ ...guardian, signer: pad(ACCOUNT) })).rejects.toThrow('smart account');
        });

        it.each([
            ['a plain key', '0x'],
            ['a plain key with EIP-7702 code', `0xef0100${'22'.repeat(20)}`],
        ] as const)('takes %s', async (_, code) => {
            codeElsewhere = code;
            expect(await build(byAddress)).toHaveLength(1);
        });
    });
});
