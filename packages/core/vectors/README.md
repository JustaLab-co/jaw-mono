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

## Call rules

`call-rules.json` pins the SDK's offline copy of CallRules, the contract that
makes call checkers from rule bytes: `predictRuleChecker`, `validateRule`, and
the `create` call the grant batch makes. CallRules is at
`0xc2aca3D292Ef9d322bf82DdC79db16399B6F1c7d` on every chain, and every expected
value here was read from it on Base Sepolia (chain 84532). The rule format and
the contract's checks are in the
[call-checkers README](https://github.com/JustaLab-co/call-checkers) and
`src/CallRules.sol`.

The `rule` bytes are inputs, written by hand, and the README's own examples
are copied from it: the landlord, swap-recipient, signed, plain-send and
"or" rules. Each `valid` entry holds what the contract says about its rule:

- `checker`, from `cast call <CallRules> 'predict(bytes)(address)' <rule>`
- `createCalldata`, from `cast calldata 'create(bytes)' <rule>`

Each `invalid` entry holds `at`, the argument of the
`CallRules_InvalidRule(uint256 at)` that `predict` reverts with: the byte of
the rule where reading it failed. `validateRule` must return the same `at`,
not only refuse the rule.

Re-deriving the whole file against the chain, with no output when every entry
matches:

```bash
RPC=https://sepolia.base.org
CR=0xc2aca3D292Ef9d322bf82DdC79db16399B6F1c7d

jq -r '.valid[] | "\(.rule) \(.checker) \(.createCalldata)"' call-rules.json | while read RULE CHECKER CALLDATA; do
  [ "$(cast call $CR 'predict(bytes)(address)' $RULE --rpc-url $RPC)" = "$CHECKER" ] || echo "predict differs: $RULE"
  [ "$(cast calldata 'create(bytes)' $RULE)" = "$CALLDATA" ] || echo "calldata differs: $RULE"
done

# 0x5aaa1e39 is CallRules_InvalidRule(uint256)
jq -r '.invalid[] | "\(.rule) \(.at)"' call-rules.json | while read RULE AT; do
  DATA=$(cast call $CR 'predict(bytes)(address)' $RULE --rpc-url $RPC 2>&1 | grep -o '0x5aaa1e39[0-9a-f]*')
  [ "$(cast to-dec 0x${DATA:10})" = "$AT" ] || echo "at differs: $RULE"
done
```

The checker address is CREATE2 from CallRules with salt 0 over the init code
`61 ‖ uint16(45 + rule length) ‖ 3d81600a3d39f3 ‖ 363d3d373d3d3d363d73 ‖ CallRules ‖ 5af43d82803e903d91602b57fd5bf3 ‖ rule`,
which `cast create2` confirms with no network, for the swap-recipient rule:

```bash
cast create2 --deployer 0xc2aca3D292Ef9d322bf82DdC79db16399B6F1c7d --salt $(cast to-uint256 0) \
  --init-code 0x6100343d81600a3d39f3363d3d373d3d3d363d73c2aca3d292ef9d322bf82ddc79db16399b6f1c7d5af43d82803e903d91602b57fd5bf304e45aaf080300
# 0xaB0f0F2277fAf50fdCe8AAD70eDDa0e70618B4a7
```

Two limits that are easy to get wrong:

- **The cap lets 8,192 bytes through, but no valid rule is that long.** The
  contract refuses a rule over `MAX_RULE_BYTES` (8,192) with `at` 0, before
  reading it. A valid rule is 4 bytes of selector, 3 for each line and "or"
  line, and 32 for each value, with at most 19 lines in all (16 conditions and
  3 "or" lines). No mix of them comes to 8,192: 255 values leave 28 bytes for
  lines, not a multiple of 3, and 254 leave 60, which takes 20. So the 8,192-byte
  entry is the longest valid rule with one stray byte added, which fails at
  byte 8,191 and not at 0, and only the 8,193-byte entry is refused by the cap.
- **Groups are ordered by the keccak256 of their bytes, each "or" line not
  included.** The "or" entries were written in that order, and `predict`
  accepting them is the proof. The two group-order entries fail at the first
  byte of the second group.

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

## v2 accounts

`v2-account.json`, `v2-permissions.json` and `v2-signatures.json` pin what the SDK sends to the
v2 contracts. The contracts are in a private repo, `jaw-v2-contracts`, and are not final: every
file names the commit its values come from, and every address moves when the contracts change.
The addresses are from a test deployment on Base Sepolia. The SDK uses the same ones on the `v2`
branch, and gets the final ones before v2 is released (ENGR-1924).

The structs, copied verbatim:

```solidity
struct Execution {
    address target;
    uint256 value;
    bytes callData;
}

struct Guardian {
    address verifier;
    bytes signer;
    uint32 delay;
}

enum PeriodUnit { Minute, Hour, Day, Week, Month, Forever }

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

struct PaymentLimit {
    address token;
    uint160 cap;
    uint16 count;
    PeriodUnit unit;
    uint16 multiplier;
    PaymentStandard standard;
}

struct Grant {
    address verifier;
    bytes grantee;
    uint48 start;
    uint48 end;
    CallPermission[] calls;
    SpendLimit[] spends;
    address[] feePaymasters;
    PaymentLimit[] payments;
}
```

### Accounts

Addresses, `initCodeHash` and the nonce are read from the deployed contracts, and the calldata is
`cast calldata`. The first account:

```bash
RPC=https://sepolia.base.org
FACTORY=0x12102c3B973f1513183bE2EC360a5B9024875fE1
OWNER=0x89222a38a3eec23d8578038bef27829b5d5bdecde9001236a2b39799657315e823b37ecd21a69898712b91b25fdd17aa5c073542cc3edb13bb7aba9e4314a40e
ZERO=0x0000000000000000000000000000000000000000

cast call $FACTORY "initCodeHash()(bytes32)" --rpc-url $RPC
cast call $FACTORY "getAddress(bytes[],uint256)(address)" "[$OWNER]" 0 --rpc-url $RPC
cast calldata "createAccount(bytes[],uint256,address,bytes)" "[$OWNER]" 0 $ZERO 0x
```

An `execute` with one call packs it. Two or more are an array of `Execution`, with a mode that
starts with `01`:

```bash
ONE=0x$(printf '11%.0s' {1..20}); TWO=0x$(printf '22%.0s' {1..20})
SINGLE=0x$(printf '00%.0s' {1..32}); BATCH=0x01$(printf '00%.0s' {1..31})

cast calldata "execute(bytes32,bytes)" $SINGLE \
  $(cast abi-encode --packed "f(address,uint256,bytes)" $ONE 1 0xdeadbeef)
cast calldata "execute(bytes32,bytes)" $BATCH \
  $(cast abi-encode "f((address,uint256,bytes)[])" "[($ONE,1,0xdeadbeef),($TWO,0,0x)]")
```

`operation.hash` is `getUserOpHash` of the EntryPoint v0.8
(`0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108`) on Base Sepolia. `recoveryInstall` is
`installModule` with the module type `uint256(keccak256("jaw.module.recovery"))` and
`cast abi-encode "f((address,bytes,uint32)[],uint256)" "[]" 0`. `addGuardian.install` is the same with
the one guardian and a threshold of 1, and `addGuardian.add` is
`cast calldata "addGuardian((address,bytes,uint32))"`.

### Permissions

A grant's `hash` is `hashGrant` of the deployed permission module, and equals the keccak256 of
`encoded`. The ids:

```bash
cast keccak $(cast abi-encode "f(uint64,bytes32)" $GRANT_NONCE $GRANT_HASH)                       # ids[].grantId
cast keccak $(cast abi-encode "f(uint256,address,address,bytes32)" $CHAIN_ID $MODULE $ACCOUNT $GRANT_ID) # permissionIds[].expected
```

`calls` are `cast calldata` of the account's `installModule`, `revokeAllGrants`, `grant` and `revoke`,
and of the module's `executeAs`, all for the first grant.

### Signatures

An operation signature is `cast abi-encode "f((uint256,bytes))"` of the owner index and the
owner's own signature, with no validator address in front. A message signature has the
OwnerValidator's 20 bytes first.

`verifySignature(owner, hash, signature)` of the deployed OwnerValidator takes the owner's own
signature, not `expected`, and returned true for each. So it says nothing about the wrapper, the
owner index or the 20 bytes: those come from `cast abi-encode` alone. To get the inner signature:

```bash
cast decode-abi "f()((uint256,bytes))" $EXPECTED             # an operation
cast decode-abi "f()((uint256,bytes))" 0x$(echo $EXPECTED | cut -c43-)  # a message, without the first 20 bytes
```

A message's `hash` is the ERC-7739 PersonalSign hash of its `appHash` under the account's domain:
name `JawAccount`, version `2`, the vector's `chainId`, and its `account` as `verifyingContract`.

```bash
DOMAIN_TYPE=$(cast keccak "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")
DOMAIN=$(cast keccak $(cast abi-encode "f(bytes32,bytes32,bytes32,uint256,address)" \
  $DOMAIN_TYPE $(cast keccak JawAccount) $(cast keccak 2) $CHAIN_ID $ACCOUNT))
STRUCT=$(cast keccak $(cast abi-encode "f(bytes32,bytes32)" $(cast keccak "PersonalSign(bytes prefixed)") $APP_HASH))
cast keccak $(cast concat-hex 0x1901 $DOMAIN $STRUCT)        # hash
```

The two private keys are test keys made for these files.
