/-
Which EIP-712 typed data the account agrees to sign, against the contents-name rule of the
contract that checks the signature.

Follows jaw-mono packages/core/src/account/toJustanAccount.ts `isSignablePrimaryType` and
`unsignableReason`, which `signTypedData` and signer/SignerUtils.ts `assertSignableTypedData`
both call, and Solady v0.1.10 (pinned by the justanaccount submodule)
src/accounts/ERC1271.sol `_erc1271IsValidSignatureViaNestedEIP712`, lines 261 to 265.

Assumptions:
- A name is the list of its code points. Solady reads UTF-8 bytes: an ASCII character is
  one byte with its own code, and every byte of a non-ASCII character is 0x80 or more, which
  neither mask flags and which is never '('. So the rule over code points flags exactly the
  names the rule over bytes flags.
- `\w` without the `u` flag is ASCII: digits, letters and '_'.
- Typed data is reduced to its primary type and its struct definitions, each a name and its
  fields' names and types, all well formed: viem's hash has checked the shape of every type
  the primary type reaches, the only ones the rule reads. Whether the hash the passkey signs
  matches the one the contract rebuilds is checked by the vitest suites
  (toJustanAccount.envelope.test.ts, which replays `vectors` below from
  signableTypedData.vectors.json with the rule on and off), not here.
- JavaScript sorts strings by UTF-16 code unit, which is code point order for the characters
  below U+10000 that names here are made of.
-/
namespace SignableTypedData

/-- ERC1271.sol line 262: the first byte of the contents name is in [a-z(]. -/
def startMask : Nat := 0x7fffffe000000000000010000000000

/-- ERC1271.sol line 265: a byte in ", )\x00" before the first '('. -/
def bodyMask : Nat := 0x120100000001

def flagged (mask n : Nat) : Bool := (mask >>> n) % 2 == 1

/-- Solady's check. It appends a '(' to the name, so the first byte it reads is '(' for an
empty name, and its scan stops at the first '(' of the name. -/
def soladyAccepts (name : List Nat) : Bool :=
  !flagged startMask (name.headD 40) && (name.takeWhile (· != 40)).all (!flagged bodyMask ·)

def isLower (n : Nat) : Bool := 97 ≤ n && n ≤ 122

/-- `\w`: an ASCII digit, letter or '_'. -/
def isWord (n : Nat) : Bool := (48 ≤ n && n ≤ 57) || (65 ≤ n && n ≤ 90) || isLower n || n == 95

def codes (s : String) : List Nat := s.toList.map Char.toNat

/-- toJustanAccount.ts `isSignablePrimaryType`: `name !== 'EIP712Domain' && /^(?![a-z])\w+$/`. -/
def isSignablePrimaryType (name : List Nat) : Bool :=
  name != codes "EIP712Domain" &&
    (match name with
     | [] => false
     | c :: _ => !isLower c) &&
    name.all isWord

structure Field where
  name : List Nat
  type : List Nat

abbrev Types := List (List Nat × List Field)

def lookup (ts : Types) (n : List Nat) : Option (List Field) := (ts.find? (·.1 == n)).map (·.2)

/-- ox `findTypeDependencies`: the types reached from `t`, following the word prefix of each
field type. Every new name is a type of `ts`, so `ts.length + 1` rounds reach them all. -/
def deps (ts : Types) : Nat → List Nat → List (List Nat) → List (List Nat)
  | 0, _, acc => acc
  | fuel + 1, t, acc =>
    let n := t.takeWhile isWord
    if acc.contains n then acc
    else match lookup ts n with
      | none => acc
      | some fs => fs.foldl (fun acc f => deps ts fuel f.type acc) (acc ++ [n])

def lexLe : List Nat → List Nat → Bool
  | [], _ => true
  | _ :: _, [] => false
  | a :: as, b :: bs => a < b || (a == b && lexLe as bs)

def insert (x : List Nat) : List (List Nat) → List (List Nat)
  | [] => [x]
  | y :: ys => if lexLe x y then x :: y :: ys else y :: insert x ys

/-- `Array.prototype.sort` on strings, as an insertion sort the kernel can run. -/
def sort : List (List Nat) → List (List Nat)
  | [] => []
  | x :: xs => insert x (sort xs)

/-- A type's name, then its fields as `type name`, the way `encodeType` writes it. -/
def text (ts : Types) (n : List Nat) : List Nat :=
  n ++ [40] ++ [44].intercalate (((lookup ts n).getD []).map fun f => f.type ++ [32] ++ f.name) ++ [41]

def reached (p : List Nat) (ts : Types) : List (List Nat) := deps ts (ts.length + 1) p []

/-- ox `encodeType`: the primary type, then the others it reaches in sorted order. -/
def encodeType (p : List Nat) (ts : Types) : List Nat :=
  text ts p ++ ((sort ((reached p ts).erase p)).map (text ts)).flatten

/-- Every type the primary type reaches in sorted order, as the signed hash encodes them. -/
def eip712 (p : List Nat) (ts : Types) : List Nat := ((sort (reached p ts)).map (text ts)).flatten

/-- `split(/(?<=\))/)`: cut after each ')'. -/
def splitAfterParen : List Nat → List Nat → List (List Nat)
  | [], cur => if cur.isEmpty then [] else [cur]
  | c :: cs, cur => if c == 41 then (cur ++ [c]) :: splitAfterParen cs [] else splitAfterParen cs (cur ++ [c])

/-- toJustanAccount.ts `sortContentsType`, how the envelope sorts the contents type. -/
def sortContentsType (s : List Nat) : List Nat := (sort (splitAfterParen s [])).flatten

/-- viem's `encodeField`: a type ending in ']' is an array of what comes before its last '[',
or of the type less its last character when it has no '['. -/
def unwrap (t : List Nat) : List Nat :=
  if t.contains 91 then (t.reverse.dropWhile (· != 91)).reverse.dropLast else t.dropLast

/-- The struct viem's hash reads a field type as, if any. Like its `encodeField`, a type that
is a key of `ts` is that struct, and otherwise a type ending in ']' is an array of `unwrap` of it.
Each step drops a character, so `t.length` rounds reach the end. -/
def structRead (ts : Types) : Nat → List Nat → Option (List Nat)
  | 0, t => if (lookup ts t).isSome then some t else none
  | fuel + 1, t =>
    if (lookup ts t).isSome then some t
    else if t.getLast? == some 93 then structRead ts fuel (unwrap t) else none

/-- A field type names the type `k`, or an array of it, the way viem's hash reads it. -/
def names (ts : Types) (ft k : List Nat) : Bool := structRead ts ft.length ft == some k

/-- toJustanAccount.ts `unsignableReason`: no type named outside \w+ is named by a field type
of a reached type. ox follows a field type only up to its first non-word character, so it would
leave such a struct out of the hash, which then is not EIP-712. -/
def structNamesWord (p : List Nat) (ts : Types) : Bool :=
  let fieldTypes := (reached p ts).flatMap fun t => ((lookup ts t).getD []).map (·.type)
  ts.all fun (k, _) => (!k.isEmpty && k.all isWord) || !fieldTypes.any (names ts · k)

def isDigit (n : Nat) : Bool := 48 ≤ n && n ≤ 57

/-- One EIP-712 array suffix off the end, `[n]` or `[]`, if the type ends in one. -/
def dropSuffix (t : List Nat) : Option (List Nat) :=
  match t.reverse with
  | 93 :: rest =>
    match rest.dropWhile isDigit with
    | 91 :: pre => some pre.reverse
    | _ => none
  | _ => none

/-- Every EIP-712 array suffix off the end. Each step drops a character, so `t.length` rounds do. -/
def dropSuffixes : Nat → List Nat → List Nat
  | 0, t => t
  | fuel + 1, t => match dropSuffix t with
    | some p => dropSuffixes fuel p
    | none => t

/-- toJustanAccount.ts `isWellFormedStructType`: a field type viem's hash reads as a struct, or an
array of one, is that struct's name or a name then `[n]` or `[]` suffixes only, `/^[^[\]]+(\[\d*\])+$/`. -/
def wellFormedStructType (ts : Types) (t : List Nat) : Bool :=
  (lookup ts t).isSome || (structRead ts t.length t).isNone ||
    (let b := dropSuffixes t.length t
     b != t && !b.isEmpty && !b.contains 91 && !b.contains 93)

/-- toJustanAccount.ts `unsignableReason`: every field type of a reached type that viem's hash
reads as a struct says so the way EIP-712 does (ENGR-1588). -/
def structTypesWellFormed (p : List Nat) (ts : Types) : Bool :=
  (reached p ts).all fun t => ((lookup ts t).getD []).all fun f => wellFormedStructType ts f.type

/-- toJustanAccount.ts `unsignableReason` returns undefined. -/
def signable (primary : List Nat) (types : Types) : Bool :=
  structNamesWord primary types && structTypesWellFormed primary types &&
  isSignablePrimaryType primary && sortContentsType (encodeType primary types) == eip712 primary types

/-! Vectors, the same as packages/core/src/account/signableTypedData.vectors.json. Each is a
primary type with a `Holder` dependency and one more field. -/

def request (primary field : String) : List Nat × Types :=
  (codes primary,
    [(codes primary, [⟨codes "p", codes "Holder"⟩, ⟨codes field, codes "uint256"⟩]),
     (codes "Holder", [⟨codes "wallet", codes "address"⟩])])

def vectors : List (String × String × Bool) :=
  [("Permit", "value", true), ("Mail", "contents", true), ("Zed", "a", true),
   ("_Order", "amount", true), ("0x", "v", true), ("Permit2", "a b", true),
   ("Permit", "a(b", true), ("Pizza", "value", true),
   ("permit", "value", false), ("mail", "contents", false), ("", "value", false),
   ("EIP712Domain", "value", false), ("Per mit", "value", false),
   ("Per,mit", "value", false), ("Per(mit", "value", false), ("Per)mit", "value", false),
   ("Permit\x00", "value", false), ("HyperliquidTransaction:UsdSend", "value", false),
   ("Foo$", "value", false), ("Émail", "value", false), ("Mail", "a)b", true),
   ("Mail", ")", false)]

#guard vectors.all fun (p, f, ok) => let (pt, ts) := request p f; signable pt ts == ok

def mail (field dep : String) : Types :=
  [(codes "Mail", [⟨codes "p", codes dep⟩, ⟨codes field, codes "uint256"⟩]),
   (codes dep, [⟨codes "n", codes "string"⟩])]

-- The envelope's contents type and the signed order agree for implicit and explicit mode.
#guard encodeType (codes "Mail") (mail "a" "Person") = codes "Mail(Person p,uint256 a)Person(string n)"
#guard eip712 (codes "Mail") (mail "a" "Holder") = codes "Holder(string n)Mail(Holder p,uint256 a)"
-- "Mail(Person p,uint256 a)b)Person(string n)" sorts "b)" last, so that ')' is refused.
#guard !signable (codes "Mail") (mail "a)b" "Person")
-- A reached struct named outside \w+, the hash would leave its definition out.
#guard !signable (codes "Mail") (mail "a" "Per$son")
#guard ["Per$son[2][]", "Per$son[x]", "Per$son]", "Per$son]]", "Per$son[2]x]"].all fun t => !signable (codes "Mail")
  [(codes "Mail", [⟨codes "p", codes t⟩]), (codes "Per$son", [⟨codes "n", codes "string"⟩])]
-- viem hashes a type that is a key as that struct before it reads the type as an array.
#guard ["Foo]", "Foo][]"].all fun t => !signable (codes "Mail")
  [(codes "Mail", [⟨codes "p", codes t⟩]), (codes "Foo]", [⟨codes "n", codes "string"⟩])]
#guard !signable (codes "Mail") (mail "a" "")
-- ENGR-1588: viem reads a type ending in ']' as an array even when it is no EIP-712 array.
#guard [("0]", "0"), ("Person]", "Person"), ("Person]]", "Person"), ("Person[2]x]", "Person")].all
  fun (t, k) => !signable (codes "Mail")
    [(codes "Mail", [⟨codes "p", codes t⟩]), (codes k, [⟨codes "n", codes "string"⟩])]
-- In a dependency, not only in the primary type's own fields.
#guard !signable (codes "Mail")
  [(codes "Mail", [⟨codes "h", codes "Holder"⟩]), (codes "Holder", [⟨codes "p", codes "0]"⟩]),
   (codes "0", [⟨codes "n", codes "string"⟩])]
#guard ["Person[]", "Person[2]", "Person[2][]"].all fun t => signable (codes "Mail")
  [(codes "Mail", [⟨codes "p", codes t⟩]), (codes "Person", [⟨codes "n", codes "string"⟩])]
#guard !signable (codes "Mail")
  [(codes "Mail", [⟨codes "p", codes "Person"⟩]), (codes "Person", [⟨codes "q", codes "Per$son"⟩]),
   (codes "Per$son", [⟨codes "n", codes "string"⟩])]
-- A non-word field type that names no type, or such a type nothing names, signs.
#guard signable (codes "Mail") [(codes "Mail", [⟨codes "p", codes "Per$son"⟩])]
-- A type with a '[' but no closing ']' is no array, and viem's hash refuses it.
#guard signable (codes "Mail")
  [(codes "Mail", [⟨codes "p", codes "Per$son[x"⟩]), (codes "Per$son", [⟨codes "n", codes "string"⟩])]
#guard signable (codes "Mail")
  [(codes "Mail", [⟨codes "p", codes "Per$son"⟩]), (codes "Per$", [⟨codes "n", codes "string"⟩])]
#guard signable (codes "Permit")
  [(codes "Permit", [⟨codes "value", codes "uint256"⟩]), (codes "Per$son", [⟨codes "n", codes "string"⟩])]
-- A ')' in a dependency the sort keeps in place signs.
#guard signable (codes "Mail")
  [(codes "Mail", [⟨codes "p", codes "Person"⟩]), (codes "Person", [⟨codes "a)b", codes "string"⟩])]

-- Solady itself refuses the lowercase and malformed names among them.
#guard ["permit", "", "Per mit", "Per,mit", "Per)mit", "Permit\x00", "(P"].all
  fun s => !soladyAccepts (codes s)
#guard ["Permit", "Mail", "HyperliquidTransaction:UsdSend", "Émail", "Per(mit"].all
  fun s => soladyAccepts (codes s)

/-! Proofs. -/

theorem word_lt (n : Nat) (h : isWord n = true) : n < 128 := by
  simp [isWord, isLower] at h
  omega

theorem start_clear : ∀ n, n < 128 → isWord n = true → isLower n = false →
    flagged startMask n = false := by decide

theorem body_clear : ∀ n, n < 128 → isWord n = true →
    flagged bodyMask n = false ∧ n ≠ 40 := by decide

theorem all_takeWhile (p q : Nat → Bool) :
    ∀ l : List Nat, l.all q = true → (l.takeWhile p).all q = true
  | [] => fun _ => rfl
  | a :: l => by
    intro h
    simp only [List.all_cons, Bool.and_eq_true] at h
    simp only [List.takeWhile_cons]
    split
    · simp [h.1, all_takeWhile p q l h.2]
    · rfl

/-- Every primary type the account accepts passes Solady's contents-name check. -/
theorem accepted_passes_solady (name : List Nat) (h : isSignablePrimaryType name = true) :
    soladyAccepts name = true := by
  unfold isSignablePrimaryType at h
  simp only [Bool.and_eq_true] at h
  obtain ⟨⟨_, hfirst⟩, hall⟩ := h
  match name, hfirst, hall with
  | c :: rest, hfirst, hall =>
    have hw : ∀ x ∈ c :: rest, isWord x = true := List.all_eq_true.mp hall
    have hc := hw c (List.mem_cons_self ..)
    have hstart := start_clear c (word_lt c hc) hc (by simpa using hfirst)
    have hbody : (c :: rest).all (!flagged bodyMask ·) = true := by
      apply List.all_eq_true.mpr
      intro x hx
      simp [(body_clear x (word_lt x (hw x hx)) (hw x hx)).1]
    simp [soladyAccepts, hstart, all_takeWhile _ _ _ hbody]

/-- Every name Solady's check rejects, the account refuses as a primary type. -/
theorem solady_rejected_refused (name : List Nat) (h : soladyAccepts name = false) :
    isSignablePrimaryType name = false := by
  cases hs : isSignablePrimaryType name
  · rfl
  · simp [accepted_passes_solady name hs] at h

/-- So typed data the account signs always has a primary type Solady accepts. -/
theorem signable_primary (p : List Nat) (ts : Types) (h : signable p ts = true) :
    soladyAccepts p = true := by
  simp only [signable, Bool.and_eq_true] at h
  exact accepted_passes_solady p h.1.2

/-- The account refuses typed data exactly when a reached struct is named outside \w+, its
primary type is unsignable or the envelope's sort reorders the contents type, so a ')' that
leaves the order alone signs. -/
theorem signable_iff (p : List Nat) (ts : Types) :
    signable p ts = true ↔
      structNamesWord p ts = true ∧ structTypesWellFormed p ts = true ∧ isSignablePrimaryType p = true ∧
        sortContentsType (encodeType p ts) = eip712 p ts := by
  simp [signable, Bool.and_assoc]

def permit : Types := [(codes "Permit", [⟨codes "value", codes "uint256"⟩])]

/-- Whatever a type nothing reaches holds, a ')' or any other field, the request signs. -/
theorem unreached_ignored (fs : List Field) :
    signable (codes "Permit") (permit ++ [(codes "Unused", fs)]) = true := by
  rfl

theorem eip712domain_refused (ts : Types) : signable (codes "EIP712Domain") ts = false := by
  simp [signable, isSignablePrimaryType]

end SignableTypedData
