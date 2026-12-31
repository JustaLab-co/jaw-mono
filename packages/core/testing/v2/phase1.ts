/**
 * Phase 1 of the v2 SDK work, end to end on a test chain:
 * create a v2 account, send its first operation, then grant, use and revoke one permission.
 *
 *   bun --env-file=.env.v2-test packages/core/testing/v2/phase1.ts
 *
 * Needs RPC_URL and TEST_PRIVATE_KEY. It uses the v2 addresses of the SDK. The key also needs 0.0001 USDC on Base Sepolia. The test key pays: it sends the operations to the EntryPoint itself, with no
 * bundler. The account's owner is a new passkey-type key on every run, and is never saved.
 */
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  getAddress,
  http,
  parseAbi,
  parseEventLogs,
  toFunctionSelector,
  zeroAddress,
  type Address,
  type Hex,
  type LocalAccount,
  type TransactionReceipt,
} from 'viem';
import {
  entryPoint08Abi,
  entryPoint08Address,
  toPackedUserOperation,
  type SmartAccount,
  type UserOperation,
  type WebAuthnAccount,
} from 'viem/account-abstraction';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { jawAccountAbi, jawAccountFactoryAbi } from '../../src/account/abi/jawAccount.js';
import { permissionModuleAbi } from '../../src/account/abi/permissionModule.js';
import { recoveryModuleAbi } from '../../src/account/abi/recoveryModule.js';
import { deriveAccountRecordV3 } from '../../src/account/accountRecord.js';
import { ACCOUNT_RECIPE_V3 } from '../../src/account/contracts.js';
import {
  buildAddGuardianCalls,
  isModuleInstalled,
  MODULE_TYPE_EXECUTOR,
  MODULE_TYPE_RECOVERY,
  MODULE_TYPE_VALIDATOR,
  permissionInstalls,
} from '../../src/account/modules.js';
import { toJawAccount } from '../../src/account/toJawAccount.js';
import {
  buildExecuteAsCall,
  buildGrantCall,
  buildRevokeCall,
  extraCallGas,
  findGrantId,
  hashGrant,
  staleInstallOfReceipt,
  toAccountGrant,
  wasRevoked,
  type Grant,
} from '../../src/rpc/grants.js';
import type { Permission } from '../../src/rpc/permissions.js';
import { softPasskey } from '../softPasskey.js';

type Call = { to: Address; value?: bigint; data?: Hex };

const { RPC_URL, TEST_PRIVATE_KEY } = process.env;
if (!RPC_URL || !TEST_PRIVATE_KEY) throw new Error('Set RPC_URL and TEST_PRIVATE_KEY');

const client = createPublicClient({ chain: baseSepolia, transport: http(RPC_URL) });
const payer = privateKeyToAccount(TEST_PRIVATE_KEY as Hex);
const wallet = createWalletClient({ account: payer, chain: baseSepolia, transport: http(RPC_URL) });
if ((await client.getChainId()) !== baseSepolia.id) throw new Error('RPC_URL is not Base Sepolia');

let failed = 0;
function check(name: string, ok: boolean, tx?: Hex) {
  if (!ok) failed++;
  console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${tx ? `  ${tx}` : ''}`);
}

const recipe = ACCOUNT_RECIPE_V3;
const { factory, permissionModule: module } = recipe;
const contracts = [factory, recipe.ownerValidator, module, recipe.recoveryModule];
const codes = await Promise.all(contracts.map((address) => client.getCode({ address })));
const initCodeHash = await client.readContract({
  address: factory,
  abi: jawAccountFactoryAbi,
  functionName: 'initCodeHash',
});
check('the v2 addresses in the SDK are live', codes.every(Boolean) && initCodeHash === recipe.initCodeHash);

/** Signs one operation of `account` and sends it through the EntryPoint, paid by the test key. */
async function sendOperation(
  account: SmartAccount,
  calls: Call[],
  wanted: 'works' | 'fails' = 'works'
): Promise<TransactionReceipt> {
  const isDeployed = Boolean(await client.getCode({ address: account.address }));
  const { factory, factoryData } = await account.getFactoryArgs();
  const { maxFeePerGas, maxPriorityFeePerGas } = await client.estimateFeesPerGas();
  const operation = {
    sender: account.address,
    nonce: await account.getNonce({ key: 0n }),
    callData: await account.encodeCalls(calls as never),
    ...(isDeployed ? {} : { factory, factoryData }),
    callGasLimit: 1_200_000n + extraCallGas(account, calls),
    verificationGasLimit: 1_000_000n,
    preVerificationGas: 100_000n,
    maxFeePerGas,
    maxPriorityFeePerGas,
    signature: '0x' as Hex,
  };
  // The EntryPoint takes the most the operation can cost from the account first. What is not used stays as its deposit.
  const most = (operation.callGasLimit + operation.verificationGasLimit + operation.preVerificationGas) * maxFeePerGas;
  const deposit = await client.readContract({
    address: entryPoint08Address,
    abi: entryPoint08Abi,
    functionName: 'balanceOf',
    args: [account.address],
  });
  const missing = most + 10_000n - deposit - (await client.getBalance({ address: account.address }));
  if (missing > 0n) await fund(account.address, missing);

  const signature = await account.signUserOperation(operation as never);
  const packed = toPackedUserOperation({ ...operation, signature } as UserOperation);
  const { request } = await client.simulateContract({
    account: payer,
    address: entryPoint08Address,
    abi: entryPoint08Abi,
    functionName: 'handleOps',
    args: [[packed], payer.address],
    gas: 4_000_000n,
  });
  const receipt = await client.waitForTransactionReceipt({ hash: await wallet.writeContract(request) });
  // An operation can be on chain and still have failed, so the receipt's own status is not enough.
  const [event] = parseEventLogs({ abi: entryPoint08Abi, eventName: 'UserOperationEvent', logs: receipt.logs });
  if (event?.args.success !== (wanted === 'works')) {
    throw new Error(`The operation should have ended otherwise: ${receipt.transactionHash}`);
  }
  return receipt;
}

async function newAccount(owner: WebAuthnAccount | LocalAccount, ownerBytes: Hex) {
  const record = deriveAccountRecordV3(ownerBytes);
  const { ownerValidator } = recipe;
  const account = await toJawAccount({ client, owner, ownerIndex: 0, ownerValidator, record });
  return { record, account };
}

/** Which modules the account has, of `validator`, `executor` (both the permission module) and `recovery`. */
async function modulesOf({ address }: SmartAccount) {
  const has = (type: bigint, of: Address) => isModuleInstalled(client as never, address, type, of);
  const [validator, executor, recovery] = await Promise.all([
    has(MODULE_TYPE_VALIDATOR, module),
    has(MODULE_TYPE_EXECUTOR, module),
    has(MODULE_TYPE_RECOVERY, recipe.recoveryModule),
  ]);
  return Object.entries({ validator, executor, recovery })
    .filter(([, there]) => there)
    .map(([name]) => name)
    .join();
}

/** A grant with the installs it needs, as `grantOnModule` sends it. */
const grantCalls = async (address: Address, grant: Grant) => [
  ...(await permissionInstalls(client as never, address, module)),
  buildGrantCall({ account: address, module, grant }),
];

async function fund(to: Address, value: bigint) {
  await client.waitForTransactionReceipt({ hash: await wallet.sendTransaction({ to, value }) });
}

const startBalance = await client.getBalance({ address: payer.address });
const target = payer.address; // the money comes back to the test key

// ENGR-1910: the address
const passkey = softPasskey();
const { record, account } = await newAccount(passkey, passkey.publicKey);
const fromFactory = await client.readContract({
  address: factory,
  abi: jawAccountFactoryAbi,
  functionName: 'getAddress',
  args: [record.owners, 0n],
});
check(`the SDK and the factory give the same address, ${record.address}`, fromFactory === record.address);

// ENGR-1912 and 1981: the first operation deploys the account and installs nothing
let receipt = await sendOperation(account, [{ to: target, value: 1n }]);
check(
  'the first operation deployed the account',
  Boolean(await client.getCode({ address: account.address })),
  receipt.transactionHash
);
const owners = await client.readContract({
  address: recipe.ownerValidator,
  abi: parseAbi(['function nextOwnerIndex(address account) view returns (uint256)']),
  functionName: 'nextOwnerIndex',
  args: [account.address],
});
check('the passkey is the only owner', owners === 1n);
check('it installed no module', (await modulesOf(account)) === '');
receipt = await sendOperation(account, [
  { to: target, value: 1n },
  { to: target, value: 2n },
]);
check('a second operation with two calls works', true, receipt.transactionHash);

// ENGR-1917 and 1919: grant
const spenderKey = privateKeyToAccount(generatePrivateKey());
const { account: spender } = await newAccount(spenderKey, `0x${'0'.repeat(24)}${spenderKey.address.slice(2)}`);
const { timestamp } = await client.getBlock();
const NATIVE = getAddress('0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE');
const permission: Permission = {
  account: account.address,
  spender: spender.address,
  start: Number(timestamp),
  end: Number(timestamp) + 3600,
  salt: 0n,
  calls: [{ target, selector: '0xe0e0e0e0', checker: '0x0000000000000000000000000000000000000000' }],
  spends: [{ token: NATIVE, allowance: 1000n, unit: 'day', multiplier: 1 }],
} as Permission;
const grant = toAccountGrant(permission);
const firstGrant = await grantCalls(account.address, grant);
receipt = await sendOperation(account, firstGrant);
check(
  'the first grant installs the permission module in the same operation, and only that',
  firstGrant.length === 3 && (await modulesOf(account)) === 'validator,executor',
  receipt.transactionHash
);
const grantId = findGrantId(receipt, { account: account.address, module, grantHash: hashGrant(grant) });
check('the permission is granted', Boolean(grantId), receipt.transactionHash);
if (!grantId) process.exit(1);
const isActive = () =>
  client.readContract({
    address: account.address,
    abi: jawAccountAbi,
    functionName: 'isGrantActive',
    args: [module, grantId],
  });
check('the account says it is active', await isActive());

// ENGR-1920: spend through it, from the spender's own account
const stored = { account: account.address, module, grantId, grant };
const before = await client.getBalance({ address: account.address });
receipt = await sendOperation(spender, [buildExecuteAsCall(stored, [{ to: target, value: 600n }])]);
check(
  'the spender spent 600 wei of the account',
  before - (await client.getBalance({ address: account.address })) === 600n,
  receipt.transactionHash
);
const over = await client
  .call({ account: spender.address, ...buildExecuteAsCall(stored, [{ to: target, value: 600n }]) })
  .then(
    () => false,
    () => true
  );
check('a second 600 is over the limit and refused', over);

// ENGR-1920 with an ERC-20: 100 units of USDC a day, by transfer or approve
const USDC = getAddress('0x036CbD53842c5426634e7929541eC2318f3dCF7e');
const token = { address: USDC, abi: erc20Abi } as const;
await client.waitForTransactionReceipt({
  hash: await wallet.writeContract({ ...token, functionName: 'transfer', args: [account.address, 100n] }),
});
const tokenCall = (functionName: 'transfer' | 'approve', amount: bigint) => ({
  to: USDC,
  data: encodeFunctionData({ abi: erc20Abi, functionName, args: [target, amount] }),
});
const usdcGrant = toAccountGrant({
  ...permission,
  calls: ['transfer(address,uint256)', 'approve(address,uint256)'].map((signature) => ({
    target: USDC,
    selector: toFunctionSelector(signature),
    checker: zeroAddress,
  })),
  spends: [{ token: USDC, allowance: 100n, unit: 'day', multiplier: 1 }],
});
const laterGrant = await grantCalls(account.address, usdcGrant);
check('a later grant is one call', laterGrant.length === 1);
receipt = await sendOperation(account, laterGrant);
const usdcGrantId = findGrantId(receipt, { account: account.address, module, grantHash: hashGrant(usdcGrant) });
check('the USDC permission is granted', Boolean(usdcGrantId), receipt.transactionHash);
if (!usdcGrantId) process.exit(1);
const usdc = { account: account.address, module, grantId: usdcGrantId, grant: usdcGrant };
/** The module's error for a spend, or undefined when it would go through. */
const refusal = async (calls: Call[]) => {
  const { to, data } = buildExecuteAsCall(usdc, calls);
  const { args, functionName } = decodeFunctionData({ abi: permissionModuleAbi, data });
  try {
    await client.simulateContract({
      account: spender.address,
      address: to,
      abi: permissionModuleAbi,
      functionName,
      args,
    } as never);
    return undefined;
  } catch (error) {
    const revert = (error as BaseError).walk(
      (e) => e instanceof ContractFunctionRevertedError
    ) as ContractFunctionRevertedError | null;
    if (!revert) throw error;
    return revert.data?.errorName ?? 'an error that is not in the ABI';
  }
};
const spent = async () =>
  (
    await client.readContract({
      address: module,
      abi: permissionModuleAbi,
      functionName: 'spendOf',
      args: [account.address, usdcGrantId, 0n],
    })
  ).spent;
receipt = await sendOperation(spender, [buildExecuteAsCall(usdc, [tokenCall('approve', 60n)])]);
const left = await client.readContract({ ...token, functionName: 'allowance', args: [account.address, target] });
check(
  'an approve of 60 counts as 60, and nothing stays approved',
  (await spent()) === 60n && left === 0n,
  receipt.transactionHash
);
receipt = await sendOperation(spender, [buildExecuteAsCall(usdc, [tokenCall('transfer', 40n)])]);
const held = await client.readContract({ ...token, functionName: 'balanceOf', args: [account.address] });
check('a transfer of 40 reaches the limit', (await spent()) === 100n && held === 60n, receipt.transactionHash);
check(
  'one more unit is refused: SpendNotAllowed',
  (await refusal([tokenCall('transfer', 1n)])) === 'JawPermissionModule_SpendNotAllowed'
);
check(
  'a call the permission does not list is refused: CallNotAllowed',
  (await refusal([{ to: target, value: 1n }])) === 'JawPermissionModule_CallNotAllowed'
);

// ENGR-1919: revoke
receipt = await sendOperation(account, [buildRevokeCall({ account: account.address, module, grantId })]);
check(
  'the permission is revoked',
  wasRevoked(receipt, { account: account.address, module, grantId }) && !(await isActive()),
  receipt.transactionHash
);

check(
  'a spend after the revoke is refused',
  await client.call({ account: spender.address, ...buildExecuteAsCall(stored, [{ to: target, value: 1n }]) }).then(
    () => false,
    () => true
  )
);
receipt = await sendOperation(account, [
  buildRevokeCall({ account: account.address, module, grantId: usdcGrantId }),
  { to: USDC, data: tokenCall('transfer', 60n).data },
]);
check(
  'the USDC permission is revoked too, and what was left came back',
  wasRevoked(receipt, usdc) && Boolean(await refusal([tokenCall('transfer', 1n)])),
  receipt.transactionHash
);

// ENGR-1981: the first grant installs the permission module, whatever happened to the account before
const newKeyAccount = async () => {
  const key = privateKeyToAccount(generatePrivateKey());
  return (await newAccount(key, `0x${'0'.repeat(24)}${key.address.slice(2)}`)).account;
};
const ALL = 'validator,executor';
const fresh = await newKeyAccount();
const racing = await grantCalls(fresh.address, usdcGrant); // sized before the module is there
receipt = await sendOperation(fresh, await grantCalls(fresh.address, grant));
const isFreshActive = (id: Hex) =>
  client.readContract({
    address: fresh.address,
    abi: jawAccountAbi,
    functionName: 'isGrantActive',
    args: [module, id],
  });
/** Whether `receipt` has the grant, and it is active. The id, or undefined. */
const granted = async (receipt: TransactionReceipt, wanted: Grant) => {
  const id = findGrantId(receipt, { account: fresh.address, module, grantHash: hashGrant(wanted) });
  return id && (await isFreshActive(id)) ? id : undefined;
};
const firstId = await granted(receipt, grant);
check(
  'a grant as the first transaction deploys the account, installs the module and grants',
  (await modulesOf(fresh)) === ALL && Boolean(firstId),
  receipt.transactionHash
);
receipt = await sendOperation(fresh, racing, 'fails');
check(
  'a second grant that lost the race is told apart, and then needs no install',
  staleInstallOfReceipt(receipt, fresh.address) === 'installed' &&
    (await grantCalls(fresh.address, usdcGrant)).length === 1,
  receipt.transactionHash
);

const undone = await newKeyAccount();
await sendOperation(undone, [{ to: factory, data: '0xdeadbeef' }], 'fails');
receipt = await sendOperation(undone, await grantCalls(undone.address, grant));
check(
  'a grant works after a first operation that deployed the account and then failed',
  (await modulesOf(undone)) === ALL &&
    Boolean(findGrantId(receipt, { account: undone.address, module, grantHash: hashGrant(grant) })),
  receipt.transactionHash
);

const backwards = await newKeyAccount();
const [first, second, last] = await grantCalls(backwards.address, grant);
receipt = await sendOperation(backwards, [second, first, last], 'fails');
check('the installs in the wrong order install nothing', (await modulesOf(backwards)) === '', receipt.transactionHash);

/** What the owner uninstalls, then what a new grant has to send. */
const uninstall = async (...types: bigint[]) => {
  const receipt = await sendOperation(
    fresh,
    types.map((type) => ({
      to: fresh.address,
      data: encodeFunctionData({ abi: jawAccountAbi, functionName: 'uninstallModule', args: [type, module, '0x'] }),
    }))
  );
  return receipt.transactionHash;
};
let old = firstId as Hex;
for (const [name, types, left, count] of [
  ['only the executor', [MODULE_TYPE_EXECUTOR], 'validator', 3],
  ['only the validator', [MODULE_TYPE_VALIDATOR], 'executor', 2],
  ['both', [MODULE_TYPE_EXECUTOR, MODULE_TYPE_VALIDATOR], '', 3],
] as const) {
  await uninstall(...types);
  receipt = await sendOperation(fresh, [{ to: target, value: 1n }]);
  check(`after ${name} is uninstalled, a payment does not bring it back`, (await modulesOf(fresh)) === left);
  const calls = await grantCalls(fresh.address, grant);
  receipt = await sendOperation(fresh, calls);
  const id = await granted(receipt, grant);
  check(
    `  the next grant installs it again, and the old permission stays off`,
    calls.length === count && (await modulesOf(fresh)) === ALL && Boolean(id) && !(await isFreshActive(old)),
    receipt.transactionHash
  );
  old = id as Hex;
}

await sendOperation(fresh, [buildRevokeCall({ account: fresh.address, module, grantId: old })]);
const again = await grantCalls(fresh.address, grant);
receipt = await sendOperation(fresh, again);
check(
  'the same permission again after a revoke is one call, with a new id',
  again.length === 1 && Boolean(await granted(receipt, grant)) && !(await isFreshActive(old)),
  receipt.transactionHash
);

// ENGR-1921: recovery comes with the first guardian
const guardiansOf = async () => {
  const read = { address: recipe.recoveryModule, abi: recoveryModuleAbi, args: [fresh.address] } as const;
  const [[, list], threshold] = await Promise.all([
    client.readContract({ ...read, functionName: 'guardians' }),
    client.readContract({ ...read, functionName: 'threshold' }),
  ]);
  return `${list.map(({ signer }) => getAddress(`0x${signer.slice(-40)}`)).join()} ${threshold}`;
};
const guardians = [1, 2].map(() => privateKeyToAccount(generatePrivateKey()).address);
const addGuardians = (list: Address[], recovery: Address = recipe.recoveryModule) =>
  buildAddGuardianCalls(
    client as never,
    fresh.address,
    recovery,
    list.map((guardian) => ({
      verifier: recipe.ownerValidator,
      signer: `0x${'0'.repeat(24)}${guardian.slice(2)}`,
      delay: 86_400,
    }))
  );
const problem = (work: Promise<unknown>) =>
  work.then(
    () => 'none',
    (error: Error) => error.message
  );
receipt = await sendOperation(fresh, await addGuardians([guardians[0]]));
check(
  'the first guardian installs recovery in the same operation',
  (await modulesOf(fresh)) === `${ALL},recovery` && (await guardiansOf()) === `${guardians[0]} 1`,
  receipt.transactionHash
);
receipt = await sendOperation(fresh, await addGuardians([guardians[1]]));
check('a second guardian is only added', (await guardiansOf()) === `${guardians.join()} 1`, receipt.transactionHash);
await sendOperation(fresh, [
  {
    to: fresh.address,
    data: encodeFunctionData({
      abi: jawAccountAbi,
      functionName: 'uninstallModule',
      args: [MODULE_TYPE_RECOVERY, recipe.recoveryModule, '0x'],
    }),
  },
]);
await sendOperation(fresh, [{ to: target, value: 1n }]);
check('after recovery is uninstalled, a payment does not bring it back', (await modulesOf(fresh)) === ALL);
receipt = await sendOperation(fresh, await addGuardians(guardians));
check(
  '  two new guardians at once install it again, in one call',
  (await modulesOf(fresh)) === `${ALL},recovery` && (await guardiansOf()) === `${guardians.join()} 1`,
  receipt.transactionHash
);

check(
  'a smart account is refused as a guardian',
  (await problem(addGuardians([account.address]))).includes('smart account')
);
// Answers 1 to every call, so the account takes it for a recovery module.
const deployed = await client.waitForTransactionReceipt({
  hash: await wallet.sendTransaction({ data: '0x6760015f5260205ff35f5260086018f3' }),
});
check(
  'with another recovery module on the account, the guardian is refused before anything is sent',
  (await problem(addGuardians([guardians[0]], deployed.contractAddress as Address))).includes(recipe.recoveryModule)
);

const cost = startBalance - (await client.getBalance({ address: payer.address }));
console.log(
  `\n${failed === 0 ? 'All checks passed' : `${failed} checks failed`}. Cost ${formatEther(cost)} ETH from ${payer.address}`
);
process.exit(failed === 0 ? 0 : 1);
