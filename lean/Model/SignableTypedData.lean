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
  fields' names and types. Which of these the envelope's sort and viem's hash get wrong is
  checked by the vitest suites (toJustanAccount.envelope.test.ts, which replays `vectors`
  below from signableTypedData.vectors.json), not here.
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

def hasParen (s : List Nat) : Bool := s.contains 41

/-- toJustanAccount.ts `unsignableReason` returns undefined. -/
def signable (primary : List Nat) (types : Types) : Bool :=
  isSignablePrimaryType primary &&
    types.all fun (t, fs) => !hasParen t && fs.all fun f => !hasParen f.name && !hasParen f.type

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
   ("Foo$", "value", false), ("Émail", "value", false), ("Mail", "a)b", false),
   ("Mail", ")", false)]

#guard vectors.all fun (p, f, ok) => let (pt, ts) := request p f; signable pt ts == ok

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
  exact accepted_passes_solady p h.1

/-- A ')' in any struct name, field name or field type is refused. -/
theorem paren_refused (p : List Nat) (ts : Types) (t : List Nat) (fs : List Field)
    (hmem : (t, fs) ∈ ts)
    (hp : hasParen t = true ∨ ∃ f ∈ fs, hasParen f.name = true ∨ hasParen f.type = true) :
    signable p ts = false := by
  cases hs : signable p ts
  · rfl
  · simp only [signable, Bool.and_eq_true, List.all_eq_true] at hs
    have := hs.2 _ hmem
    simp only [Bool.not_eq_true'] at this
    rcases hp with hp | ⟨f, hf, hp⟩
    · simp [hp] at this
    · have := this.2 f hf
      rcases hp with hp | hp <;> simp [hp] at this

theorem eip712domain_refused (ts : Types) : signable (codes "EIP712Domain") ts = false := by
  simp [signable, isSignablePrimaryType]

end SignableTypedData
