# Golden vectors

The `expected` bytes in these files were **not** produced by this codebase. Each
one comes from `cast abi-encode` with the struct signature copied out of the
Solidity, so it is the contract's statement of the encoding rather than ours.

That distinction is the whole point. `toJustanAccount.encoding.test.ts` decodes
what we encoded back through the shape we believe the contract reads, which
proves we are consistent with ourselves and nothing more. Move a field in the
implementation and in that shape at the same time, which is what a person does
when a mirrored test fails, and it stays green while the on-chain decode breaks.
The vectors fail, because their bytes never moved.

## The structs

Copied verbatim; check them against the submodule before trusting anything here.

`contracts/justanaccount/src/JustanAccount.sol:67`

```solidity
struct SignatureWrapper {
    uint256 ownerIndex;
    bytes signatureData;
}
```

`contracts/justanaccount/lib/solady/src/utils/WebAuthn.sol:17`

```solidity
struct WebAuthnAuth {
    bytes authenticatorData;
    string clientDataJSON;
    uint256 challengeIndex;   // start index of `"challenge":"` in clientDataJSON
    uint256 typeIndex;        // start index of `"type":"`      in clientDataJSON
    bytes32 r;
    bytes32 s;
}
```

Both submodules have to be checked out to read these:

```bash
git submodule update --init contracts/justanaccount
cd contracts/justanaccount && git submodule update --init lib/solady
```

`contracts/permissions/src/JustaPermissionManager.sol:225`

```solidity
struct CallPermission {
    address target;
    bytes4 selector;
    address checker;
}

struct SpendLimit {
    address token;
    uint160 allowance;
    PeriodUnit unit;
    uint16 multiplier;
}

struct Permission {
    address account;
    address spender;
    uint48 start;
    uint48 end;
    uint256 salt;
    CallPermission[] calls;
    SpendLimit[] spends;
}
```

`executeBatch` takes that tuple plus `BaseAccount.Call[]`, which comes from
ERC-4337 rather than from our own contracts,
`contracts/permissions/lib/justanaccount/lib/account-abstraction/contracts/core/BaseAccount.sol:21`:

```solidity
struct Call {
    address target;
    uint256 value;
    bytes data;
}
```

That one is two submodules deep:

```bash
cd contracts/permissions && git submodule update --init lib/justanaccount
cd lib/justanaccount && git submodule update --init lib/account-abstraction
```

## Re-deriving a vector

`signature-wrap.json`, first entry:

```bash
cast abi-encode "f((uint256,bytes))" "(0,0x$(printf 'aa%.0s' {1..32})$(printf 'bb%.0s' {1..32})1b)"
```

Fourth entry, the index past a byte:

```bash
cast abi-encode "f((uint256,bytes))" "(300,0x1234)"
```

The bytes handed to `cast` are what `wrapSignature` produces on the way in, not
its `input.signature`. For a 65-byte signature it repacks as
`abi.encodePacked(r, s, v)` with `v` normalised to 27 or 28 first, so the second
entry takes a signature ending in `01` and its expected bytes end in `1c`. Drop
the raw input into the command above and you will derive something that ends in
`01` and conclude, wrongly, that the vector is broken.

`signature-webauthn.json`:

```bash
cast abi-encode "f((bytes,bytes,uint256,uint256,bytes32,bytes32))" \
  "(0x49960de5880e8c687434170f6476605b8fe4aeb9a28632c7995cf3ba831d97631d00000000,\
0x$(printf '%s' '{"type":"webauthn.get","challenge":"9jEFijuhEWrM4SOW-tChJbUEHEP44VcjcJ-Bqo1fTM8","origin":"https://keys.jaw.id"}' | xxd -p | tr -d '\n'),\
23,1,0x$(printf '11%.0s' {1..32}),0x$(printf '22%.0s' {1..32}))"
```

`clientDataJSON` is passed as `bytes` rather than `string`. The two are
identical in ABI encoding, both being dynamic byte arrays, and the hex form
avoids having to quote a JSON string containing commas through a shell.

`permission-calls.json` is `cast calldata` rather than `cast abi-encode`, so the
four-byte selector is pinned too. That matters here: the selector is a hash of
the whole signature, so retyping or reordering a field inside the `Permission`
tuple moves it even on a call whose arrays are empty.

The tuple and the permission value are both long, and all three entries reuse
them, so name them once:

```bash
PERM='(address,address,uint48,uint48,uint256,(address,bytes4,address)[],(address,uint160,uint8,uint16)[])'

PERMVAL='(0x1111111111111111111111111111111111111111,0x2222222222222222222222222222222222222222,1700000000,2000000000,42,[(0x3333333333333333333333333333333333333333,0xa9059cbb,0x0000000000000000000000000000000000000000)],[(0x4444444444444444444444444444444444444444,1000000,2,7)])'
```

Third entry, `buildRevokePermissionCall`:

```bash
cast calldata "revoke($PERM)" "$PERMVAL"
```

Fourth entry, `encodeExecuteBatchWithPermission`, the same permission plus two
calls. The first call's `data` is itself a `transfer`, derived rather than
written out, because hand-counting the zero padding is how you end up deriving
something one nibble short and concluding the vector is broken:

```bash
XFER=$(cast calldata "transfer(address,uint256)" 0x7777777777777777777777777777777777777777 1000000)

cast calldata "executeBatch($PERM,(address,uint256,bytes)[])" "$PERMVAL" \
  "[(0x5555555555555555555555555555555555555555,0,$XFER),\
(0x6666666666666666666666666666666666666666,1000000000000000000,0x)]"
```

Fifth entry, every dynamic array empty, which is where a head/tail offset
mistake shows and where only the selector is left to catch a retyped field:

```bash
cast calldata "executeBatch($PERM,(address,uint256,bytes)[])" \
  '(0x1111111111111111111111111111111111111111,0x2222222222222222222222222222222222222222,0,281474976710655,0,[],[])' \
  '[]'
```

Sixth entry, the third entry's revoke with a non-zero checker. Every other entry
has a zero checker, which encodes as the same 32 zero bytes as a field that was
dropped or misplaced, so only this one proves the checker lands in its slot:

```bash
cast calldata "revoke($PERM)" '(0x1111111111111111111111111111111111111111,0x2222222222222222222222222222222222222222,1700000000,2000000000,42,[(0x3333333333333333333333333333333333333333,0xa9059cbb,0x8888888888888888888888888888888888888888)],[(0x4444444444444444444444444444444444444444,1000000,2,7)])'
```

The three grant entries are the ones that need care. `apiPermissionsToPermission`
stamps `start` from `Date.now()` and draws the salt from `Math.random()`, so the
test freezes the clock at the `start` recorded in the vector and pins
`Math.random` to 0, which makes the salt 0. Generate them with those two values,
not with the 42 the other entries use. The period is the other thing to watch:
`unit: 'year'` has no enum member, so the second entry encodes as `Month` with
the multiplier times twelve.

Seventh entry, the first grant with a non-zero checker in the request. It is the
sixth entry's tuple under the `approve` selector, with the grant's salt of 0:

```bash
cast calldata "approve($PERM)" '(0x1111111111111111111111111111111111111111,0x2222222222222222222222222222222222222222,1700000000,2000000000,0,[(0x3333333333333333333333333333333333333333,0xa9059cbb,0x8888888888888888888888888888888888888888)],[(0x4444444444444444444444444444444444444444,1000000,2,7)])'
```

To read a vector back:

```bash
cast abi-decode --input "f((uint256,bytes))" 0x<expected>
```

For a `permission-calls.json` entry, drop the leading four bytes first, or use
`cast 4byte-decode`.

`typed-data-sign.json` is the whole `signTypedData` output: the owner tuple, then
the ERC-7739 envelope Solady reads in `ERC1271.sol:_erc1271IsValidSignatureViaNestedEIP712`,
`appDomainSeparator ‖ contents ‖ contentsDescription ‖ uint16(len)`. The
description is every contents type sorted by name, as EIP-712 encodes them
inside `TypedDataSign`. When the primary type sorts first that alone is the
description (implicit mode, the bytes viem produces). When a dependency sorts
before it, the primary type's name follows (explicit mode). The owner is
anvil's second default key, the account `0xf470E70a46414C7aCb92aD6771da22b611C97303`
on chain 31337, and ECDSA signing is deterministic, so `cast wallet sign` gives
the same bytes. Every entry was also accepted by `isValidSignature` on a
`JustanAccount` deployed in forge with that owner.

```bash
PK=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d
ACCOUNT=0xf470E70a46414C7aCb92aD6771da22b611C97303
ZERO=0x0000000000000000000000000000000000000000000000000000000000000000

# wrap <appDomainSeparator> <contentsStructHash> <sortedContentsType> <contentsName> [explicit]
wrap() {
  local tds=$(cast keccak $(cast abi-encode "f(bytes32,bytes32,bytes32,bytes32,uint256,address,bytes32)" \
    $(cast keccak "TypedDataSign($4 contents,string name,string version,uint256 chainId,address verifyingContract,bytes32 salt)$3") \
    $2 $(cast keccak "JustanAccount") $(cast keccak "1") 31337 $ACCOUNT $ZERO))
  local sig=$(cast wallet sign --no-hash $(cast keccak $(cast concat-hex 0x1901 $1 $tds)) --private-key $PK)
  local desc=$(cast from-utf8 "$3$([ "${5:-}" = explicit ] && echo "$4")")
  cast concat-hex $(cast abi-encode "f((uint256,bytes))" "(0,$sig)") $1 $2 $desc \
    $(printf '0x%04x' $(( (${#desc} - 2) / 2 )))
}
```

Third entry, `Order`, whose `Asset` dependency sorts before it:

```bash
ASSET=$(cast keccak $(cast abi-encode "f(bytes32,address,uint256)" \
  $(cast keccak "Asset(address token,uint256 id)") 0x3333333333333333333333333333333333333333 7))
ORDER=$(cast keccak $(cast abi-encode "f(bytes32,bytes32,bytes32,uint256)" \
  $(cast keccak "Order(Asset asset,string memo,uint256 amount)Asset(address token,uint256 id)") \
  $ASSET $(cast keccak "hi") 42))
VAULT=$(cast keccak $(cast abi-encode "f(bytes32,bytes32,bytes32,uint256,address)" \
  $(cast keccak "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)") \
  $(cast keccak "Vault") $(cast keccak "1") 8453 0x1111111111111111111111111111111111111111))

wrap $VAULT $ORDER "Asset(address token,uint256 id)Order(Asset asset,string memo,uint256 amount)" Order explicit
```

The other entries follow the same steps with their own domain and struct hashes.
The `Mail` entries sort `Mail` before `Person`, so they leave out `explicit`.
`PermitSingle` takes `explicit`, the sorted type
`PermitDetails(address token,uint160 amount,uint48 expiration,uint48 nonce)PermitSingle(PermitDetails details,address spender,uint256 sigDeadline)`
and the Permit2 domain `EIP712Domain(string name,uint256 chainId,address verifyingContract)`.
The fourth entry hashes its domain with the declared
`EIP712Domain(string name,string version,address verifyingContract)`, leaving
out the `chainId` the domain object carries, which is what the app contract
verifies against.

The fifth and sixth entries give the domain object a salt,
`0xabab...ab` (32 bytes). The fifth declares it first,
`EIP712Domain(bytes32 salt,string name,string version,uint256 chainId,address verifyingContract)`,
out of the canonical order a domain object alone would produce. The sixth
declares the usual four fields and leaves the salt out, so its domain separator
is the same as the first entry's. Together with the fourth, these are the
entries that fail if the app domain is hashed from the domain object instead of
the declared type:

```bash
SALT=0xabababababababababababababababababababababababababababababababab
cast keccak $(cast abi-encode "f(bytes32,bytes32,bytes32,bytes32,uint256,address)" \
  $(cast keccak "EIP712Domain(bytes32 salt,string name,string version,uint256 chainId,address verifyingContract)") \
  $SALT $(cast keccak "Ether Mail") $(cast keccak "1") 31337 0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC)
```

The seventh entry is EIP-7702: the owner EOA is the account, so set
`ACCOUNT=0x70997970C51812dc3A010C7d01b50e0d17dc79C8` and use the raw
`cast wallet sign` output where `wrap` puts the owner tuple. The envelope is
still required: without it the contract takes the `PersonalSign` path and
rejects the signature.

Three ways to derive something that looks right and is not. Listing the primary
type first when a dependency sorts before it, which Solady turns into a different
`TypedDataSign` typehash. Using explicit mode when the primary type already sorts
first: it validates on current Solady, but the bytes differ from what deployed
accounts built on an older Solady accept. And hashing the app domain with the
fields present in the domain object instead of the declared `EIP712Domain`.

## Safe transactions

`safe-tx-hash.json` and `safe-multisend.json` pin `src/safe/safeTx.ts`, which
reads Safe (multisig) transactions for the screens that show an owner what a
Safe will do.

Every `expected` in `safe-tx-hash.json` is the Safe's own answer: Safe's
`getTransactionHash` read on Base Sepolia, from a Safe 1.5.0 account
(`0xCebA5C17E9E57ac4DCbbc14d1304F4d98876bEF0`). Safe 1.5.0 is the only version
supported. The first entry is a transfer
that ran on chain at nonce 0. The struct, from `Safe.sol`:

```solidity
bytes32 private constant SAFE_TX_TYPEHASH = keccak256(
    "SafeTx(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,uint256 nonce)"
);
```

Reading a hash back from the Safe, first entry:

```bash
RPC=https://sepolia.base.org
Z=0x0000000000000000000000000000000000000000
XFER=$(cast calldata "transfer(address,uint256)" 0x65Dca2A2E86e9a02A4169dCb0D6dE0a8a2D921e0 100000)
cast call 0xCebA5C17E9E57ac4DCbbc14d1304F4d98876bEF0 \
  "getTransactionHash(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,uint256)(bytes32)" \
  0x036CbD53842c5426634e7929541eC2318f3dCF7e 0 $XFER 0 0 0 0 $Z $Z 0 --rpc-url $RPC
```

The same hash by hand, which needs no network. The domain has only `chainId`
and `verifyingContract` in Safe 1.5.0:

```bash
SAFE=0xCebA5C17E9E57ac4DCbbc14d1304F4d98876bEF0
DS=$(cast keccak $(cast abi-encode "f(bytes32,uint256,address)" \
  $(cast keccak "EIP712Domain(uint256 chainId,address verifyingContract)") 84532 $SAFE))
SH=$(cast keccak $(cast abi-encode "f(bytes32,address,uint256,bytes32,uint8,uint256,uint256,uint256,address,address,uint256)" \
  $(cast keccak "SafeTx(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,uint256 nonce)") \
  0x036CbD53842c5426634e7929541eC2318f3dCF7e 0 $(cast keccak $XFER) 0 0 0 0 $Z $Z 0))
cast keccak $(cast concat-hex 0x1901 $DS $SH)
```

The fourth entry sets every field a refund uses (`safeTxGas` 50000, `baseGas`
21000, `gasPrice` 1 gwei, USDC as `gasToken`, a `refundReceiver`), so a field
hashed in the wrong place or left out moves it. Its `data` is the first
`safe-multisend.json` input.

`safe-multisend.json` inputs are `cast` output; the expected calls are written
by hand from the values handed to `cast`. Each call is packed as
`uint8 operation ‖ address to ‖ uint256 value ‖ uint256 dataLength ‖ bytes data`,
from `MultiSendCallOnly.sol`. First entry:

```bash
USDC=0x036CbD53842c5426634e7929541eC2318f3dCF7e
R=0x65Dca2A2E86e9a02A4169dCb0D6dE0a8a2D921e0
XFER=$(cast calldata "transfer(address,uint256)" $R 100000)
APPROVE=$(cast calldata "approve(address,uint256)" $R $(cast max-uint))
P1=$(cast abi-encode --packed "(uint8,address,uint256,uint256,bytes)" 0 $USDC 0 68 $XFER)
P2=$(cast abi-encode --packed "(uint8,address,uint256,uint256,bytes)" 0 $USDC 0 68 $APPROVE)
P3=$(cast abi-encode --packed "(uint8,address,uint256,uint256,bytes)" 0 $R 1000000000000000 0 0x)
cast calldata "multiSend(bytes)" $(cast concat-hex $P1 $P2 $P3)
```

Second entry, one call that asks for a delegatecall, which MultiSendCallOnly
refuses on chain and which the reader must still report rather than drop:

```bash
cast calldata "multiSend(bytes)" \
  $(cast abi-encode --packed "(uint8,address,uint256,uint256,bytes)" 1 0x9999999999999999999999999999999999999999 0 4 0x12345678)
```

### Safe proxy code

`SAFE_PROXY_CODE_HASHES` in `src/safe/safeCreation.ts` holds the keccak256 of the
runtime code of the proxies Safe's 1.3.0, 1.4.1 and 1.5.0 factories create. Each is the
same for every proxy that factory creates, on every chain, since the implementation a
proxy runs is in its storage slot 0, not in its code. A 1.3.0 or 1.4.1 Safe moved to
1.5.0 with Safe's SafeMigration keeps its old proxy code, so all three are listed, and
slot 0 decides the version. The 1.5.0 proxy, read from the same Safe on Base and Base
Sepolia, and from a second Safe:

```bash
for RPC in https://mainnet.base.org https://sepolia.base.org; do
  cast keccak $(cast code 0x89E249cAF087c9C69B37917fb944e18Fd8e3d1C4 --rpc-url $RPC)
done
cast keccak $(cast code 0xCebA5C17E9E57ac4DCbbc14d1304F4d98876bEF0 --rpc-url https://sepolia.base.org)
# 0x4e381985ca68b3e5d27b4425fa581c19cf33146d3f887a3cfca96f55528ea46f, three times

cast storage 0xCebA5C17E9E57ac4DCbbc14d1304F4d98876bEF0 0 --rpc-url https://sepolia.base.org
# 0x000000000000000000000000edd160febbd92e350d4d398fb636302fccd67c7e, Safe 1.5.0 L2
```

The 1.4.1 proxy, from a 1.4.1 Safe on Base Sepolia, and the 1.3.0 proxy, as both 1.3.0
factories (canonical and eip155) report it. Creating a proxy through either on a fork
of Base Sepolia gives the same code:

```bash
cast keccak $(cast code 0x6f2D6963921a9294f61EC4C967dF19B44070E69d --rpc-url https://sepolia.base.org)
# 0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c

for F in 0xa6B71E26C5e0845f74c812102Ca7114b6a896AB2 0xC22834581EbC8527d974F8a1c97E1bEA4EF910BC; do
  cast keccak $(cast call $F "proxyRuntimeCode()(bytes)" --rpc-url https://sepolia.base.org)
done
# 0xb89c1b3bdf2cf8827818646bce9a8f6e372885f8c55e5c07acbd307cb133b000, twice
```

## Two things worth knowing

**The offsets point at the keys.** Solady's `WebAuthn.verify` compares the 21
bytes at `typeIndex` against the literal `"type":"webauthn.get"` and the 13
bytes at `challengeIndex` against `"challenge":"`. Pointing either one at the
value that follows the key fails verification on chain and nothing off chain
notices. That is where `challengeIndex ?? 23` and `typeIndex ?? 1` in
`toJustanAccount.ts` come from.

**`ownerIndex` is `uint256`, and used to be `uint8` here.** Reading the struct
is what surfaced it. The bytes are identical for any value that fits in a byte,
so the first three vectors do not move, but the narrower declaration made viem
refuse to encode past 255 for an index the contract accepts.

That ceiling is easier to reach than it looks. `MultiOwnable` hands out indices
from a counter that only goes up (`s_nextOwnerIndex++`), and removing an owner
deletes its slot without reusing the index or compacting the rest. So the limit
is on how many owners the account has ever had, not on how many it has now: an
account that has rotated owners 300 times has whatever owners it has today, and
if one of them sits at index 260 that owner could not sign through this SDK at
all. The fourth vector pins index 300, which the old declaration threw on.

## Changing a vector

Do not regenerate one because a test went red. A red vector means the bytes we
send no longer match the bytes the contract decodes, which is either a bug in
the encoder or a change in the contract. Say which, in the PR description.

## `recovery-calls.json`

The recovery structs live in a separate repository, `jaw-recovery`
(`src/interfaces/IRecoveryManager.sol` and
`src/providers/SignatureRecoveryProvider.sol` @ `7058c23`), not in a submodule
here. Copied verbatim:

```solidity
struct AdminOp {
    uint8 opType;   // ADD_RECOVERY 0, REMOVE_RECOVERY 1, SET_THRESHOLD 2, CANCEL_REQUEST 3
    bytes data;     // ADD_RECOVERY    => abi.encode(address provider, bytes commitment, uint32 delay)
                    // REMOVE_RECOVERY => abi.encode(bytes32 recoveryId)
                    // SET_THRESHOLD   => abi.encode(uint256 threshold)
                    // CANCEL_REQUEST  => abi.encode(bytes32 requestId)
}

function addRecovery(address account, address provider, bytes commitment, uint32 delay) returns (bytes32);
function removeRecovery(address account, bytes32 recoveryId);
function setRecoveryThreshold(address account, uint256 threshold);
function cancelRecoveryRequest(bytes32 requestId);
function recoveryAdminDigest(address account, AdminOp[] ops, bytes32 salt, uint256 expiry) view returns (bytes32);
function computeRecoveryId(address account, address provider, bytes commitment) pure returns (bytes32);
```

and from `src/providers/SignatureRecoveryProvider.sol`:

```solidity
bytes32 public constant RECOVER_TYPEHASH =
    keccak256("Recover(address manager,address account,bytes subject,bytes32 salt,uint256 expiry)");

function recoverDigest(address manager, address account, bytes subject, bytes32 salt, uint256 expiry) view returns (bytes32);
```

`manager` is the recovery manager that submits the approvals. `verify` builds
the digest with `msg.sender` in that place, so a guardian's signature verifies
only when the manager it names calls.

The enrol call is `addOwnerAddress(address)` on the account itself,
`contracts/justanaccount/src/MultiOwnable.sol`.

The op payloads are `cast abi-encode` and the calls `cast calldata`, as above.
Name the shared values once. `MANAGER` and `PROVIDER` are the SDK's
`RECOVERY_MANAGER_ADDRESS` and `SIGNATURE_RECOVERY_PROVIDER_ADDRESS`.
`OP_PROVIDER` is the provider the op and call entries take as input, the
value those entries were first made with. The add encoders accept only the
provider of the deployment they encode for, so `recovery.vectors.test.ts`
names `OP_PROVIDER` as that deployment's (`contracts.provider`) and the bytes
stay as they are.

```bash
MANAGER=0xdC1131981F1679Ab68B3a58F0FD89E210c0ffb57
PROVIDER=0x20E42A7f6ab00fde4d3Ff861f7F30BE37B950dEb
OP_PROVIDER=0xf67C870EF05A5038a4225456Cb08e238fF3B59b8
ACCOUNT=0x1111111111111111111111111111111111111111
C32=0x0000000000000000000000003333333333333333333333333333333333333333
C64=0x$(printf '44%.0s' {1..64})
SALT=0x$(printf 'ab%.0s' {1..32})
REQ=0x$(printf 'cd%.0s' {1..32})
RID=0x$(printf 'ef%.0s' {1..32})

cast abi-encode 'f(address,bytes,uint32)' $OP_PROVIDER $C32 172800     # addRecoveryOp
cast abi-encode 'f(address,bytes,uint32)' $OP_PROVIDER $C64 172800     # addRecoveryOp, 64-byte commitment
cast abi-encode 'f(bytes32)' $RID                                      # removeRecoveryOp
cast abi-encode 'f(uint256)' 2                                         # setThresholdOp
cast abi-encode 'f(bytes32)' $REQ                                      # cancelRequestOp
cast calldata 'addOwnerAddress(address)' $MANAGER                      # buildEnrollRecoveryCall
cast calldata 'addRecovery(address,address,bytes,uint32)' $ACCOUNT $OP_PROVIDER $C32 172800
cast calldata 'removeRecovery(address,bytes32)' $ACCOUNT $RID
cast calldata 'setRecoveryThreshold(address,uint256)' $ACCOUNT 2
cast calldata 'cancelRecoveryRequest(bytes32)' $REQ
```

The digests and ids are not encodings but hashes under the contracts' own
EIP-712 domains, which omit `chainId` and bind `verifyingContract`. Rather than
re-derive the type hashes by hand, they come from the contracts' own view
functions, `cast call` against a local `anvil` where both are deployed at the
addresses the SDK's constants name.

Those addresses are deterministic: each is the CREATE2 address of the
contract's creation code at `7058c23` (`bytecode.object` in
`out/<Contract>.sol/<Contract>.json`), deployed through the Safe singleton
factory with salt 1. Without a chain:

```bash
F=0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7     # Safe singleton factory
SALT1=0x0000000000000000000000000000000000000000000000000000000000000001
cast create2 --deployer $F --salt $SALT1 \
  --init-code-hash 0xf4ad2fb9d569302a00a01b258a87a435355c446fc2d38f3c445d67e9d22438e8   # $MANAGER
cast create2 --deployer $F --salt $SALT1 \
  --init-code-hash 0x6c16371f941e2679e2f1041a46eca6aa314d5a05f505dcb23fee171d2f476d5e   # $PROVIDER
```

and on the `anvil` the views are read from, with `R` a `jaw-recovery` checkout
at `7058c23` whose `out/` holds that build:

```bash
anvil --port 18545 &
RPC=http://127.0.0.1:18545
cast rpc anvil_setCode $F "$(cast code $F --rpc-url https://sepolia.base.org)" --rpc-url $RPC
FROM=$(cast rpc eth_accounts --rpc-url $RPC | jq -r '.[0]')
for c in JustaRecoveryManager SignatureRecoveryProvider; do
  cast send $F "$(cast concat-hex $SALT1 $(jq -r .bytecode.object $R/out/$c.sol/$c.json))" \
    --unlocked --from $FROM --rpc-url $RPC
done
cast code $MANAGER --rpc-url $RPC     # 10063 bytes
cast code $PROVIDER --rpc-url $RPC    # 2384 bytes
```

The digests and ids, against that deployment:

```bash
ADD=$(cast abi-encode 'f(address,bytes,uint32)' $OP_PROVIDER $C32 172800)
THR=$(cast abi-encode 'f(uint256)' 2)

cast call $MANAGER 'recoveryAdminDigest(address,(uint8,bytes)[],bytes32,uint256)(bytes32)' \
  $ACCOUNT "[(0,$ADD),(2,$THR)]" $SALT 2000000000 --rpc-url $RPC
cast call $MANAGER 'recoveryAdminDigest(address,(uint8,bytes)[],bytes32,uint256)(bytes32)' \
  $ACCOUNT '[]' $SALT 2000000000 --rpc-url $RPC
cast call $PROVIDER 'recoverDigest(address,address,bytes,bytes32,uint256)(bytes32)' \
  $MANAGER $ACCOUNT $C32 $SALT 2000000000 --rpc-url $RPC
cast call $PROVIDER 'recoverDigest(address,address,bytes,bytes32,uint256)(bytes32)' \
  $MANAGER $ACCOUNT $C64 $SALT 2000000000 --rpc-url $RPC
cast call $MANAGER 'computeRecoveryId(address,address,bytes)(bytes32)' $ACCOUNT $OP_PROVIDER $C32 --rpc-url $RPC
cast call $MANAGER 'computeRecoveryId(address,address,bytes)(bytes32)' $ACCOUNT $OP_PROVIDER $C64 --rpc-url $RPC
```

The `recoverDigest` entries take no manager as input: the SDK fills in
`RECOVERY_MANAGER_ADDRESS`, which is what `$MANAGER` stands for above. The
64-byte subject entry is the one a passkey new owner signs over.

`computeRequestId` has no view function; the interface states it as
`keccak256(abi.encode(account, subject, salt))`:

```bash
cast keccak $(cast abi-encode 'f(address,bytes,bytes32)' $ACCOUNT $C64 $SALT)
```

Two things follow from where the digests come from. The entries pin
`RECOVERY_MANAGER_ADDRESS` and `SIGNATURE_RECOVERY_PROVIDER_ADDRESS`, because
each domain carries its `verifyingContract` and a guardian's approval carries
the manager: a deployment at another address changes every digest, and
regenerating them against it is the expected move, said so in the PR. And a
digest that moves while the addresses do not is either a change in the
contracts' domain or struct, or an encoder bug; say which.

## `recovery-backend-fixtures.json`

A second source for the recovery encodings, independent of the commands above:
the recovery backend's pinned contract fixtures, copied unedited from
`jan-back-mono` (`apps/recovery/test/external/recovery-contracts/fixtures/contract-fixtures.json`,
branch `feat/recovery-module` @ `2e614f18`). Its `SOURCES.md` says how they
were made: generated on 2026-11-26 from `jaw-recovery` @ `7058c23` with forge
1.5.1 and cast, against both contracts deployed to a local Anvil by the repo's
`forge script`. That deployment is at its own addresses (`deployment` in the
file), so `recovery.fixtures.test.ts` hands them to `recoverTypedData` and
`recoveryAdminTypedData` in place of the SDK's constants.

Every section is kept except `abi`, which the `selectors` section covers item
for item, and `adminBatchId`, which no SDK function computes. To take a newer
copy:

```bash
jq '{contracts, deployment, typehashes, computeRecoveryId, requestId, recoverDigest,
     recoveryAdminDigest, verify, calldata, getRecoveriesReturn, selectors}' \
  <jan-back-mono>/apps/recovery/test/external/recovery-contracts/fixtures/contract-fixtures.json \
  > recovery-backend-fixtures.json
```

## `recovery-passkey-proof.json`

A passkey's proof as the recovery contracts verify it: a WebAuthn assertion
whose challenge is the digest, checked by `SignatureProofLib.isValidPasskeyProof`
in `jaw-recovery` @ `7058c23`. The provider uses it for a passkey guardian's
approval and the manager for a passkey owner's admin batch, so one vector pins
the proof bytes for both. Unlike the entries above, `expected` is not only an
encoding: `SignatureRecoveryProvider.verify` accepted it, called by the manager.

The proof is Solady's struct, `cast abi-encode`d as for `signature-webauthn.json`:

```bash
cast abi-encode "f((bytes,bytes,uint256,uint256,bytes32,bytes32))" \
  "($AUTH,$(cast from-utf8 "$CLIENT_DATA_JSON"),23,1,$R,$S)"
```

with every value from `input`. The key is P-256 private key `0xa1` repeated 32
times; `publicKey` is its `x ‖ y` and the guardian's commitment. The other
inputs are the `recoverDigest` entry of `recovery-calls.json` for a 64-byte
subject, so `digest` equals that entry's `expected`. `authenticatorData` is
`sha256("keys.jaw.id") ‖ 0x05 ‖ 0x00000000` (user present and verified,
counter 0). `clientDataJSON` carries the digest as its challenge in base64url
without padding, the encoding Solady's `WebAuthn.verify` compares against.
`r` and `s` are an ox `P256.sign` (low-s, no extra entropy) over
`sha256(authenticatorData ‖ sha256(clientDataJSON))`. Since `r` and `s` are
inputs, re-deriving the proof needs no key, only the command above.

To see the contract accept it, deploy both contracts on an `anvil` started with
`--hardfork osaka`, as in the `recovery-calls.json` section. Osaka has the
P-256 precompile at `0x100` that Solady's `P256.verifySignature` calls first,
so neither its fallback verifier nor its canary needs code. Then:

```bash
cast call $PROVIDER 'recoverDigest(address,address,bytes,bytes32,uint256)(bytes32)' \
  $MANAGER $ACCOUNT $SUBJECT $SALT 2000000000 --rpc-url $RPC        # digest
cast call $PROVIDER 'verify(address,bytes,bytes32,uint256,bytes,bytes)(bytes4)' \
  $ACCOUNT $SUBJECT $SALT 2000000000 $PUBLIC_KEY $PROOF \
  --from $MANAGER --rpc-url $RPC                                    # 0xc412c92e
```

`--from` matters: the digest binds its caller as the manager, so the same call
from any other address reverts with `SignatureRecoveryProvider_InvalidSignature()`
(`0xb518530a`), as does the proof with one bit of `s` flipped.
