/-
When the signing screen lets the owner confirm a batch that calls LI.FI's diamond.

Follows jaw-mono packages/ui/src:
- utils/bridgeCalls/lifi.ts `readLifiCall` (the pinned-diamond check) and `lifiBlocks`;
- utils/bridgeCalls/overlay.ts `overlay` and utils/bridgeCalls/load.ts `accept` (a live table is
  merged onto the build's, never used alone);
- hooks/useBridgeBatch.ts `lifiBlocked` and components/TransactionDialog/index.tsx `canConfirm`.

Assumptions:
- Addresses and chain ids are numbers, compared for equality: `isAddressEqual` ignores case.
- What `swapOf` reads is one Boolean per call. Which calldata it reads is checked by the vitest
  suites (lifi.test.ts, lifi.property.test.ts), not here.
- A chain's keys other than the LI.FI diamond are one number, `synced`, standing for the Across and
  Relay keys `overlay` copies from the live table. The live table may name any diamond: `parse`
  drops the key, and the model does not rely on that.
- Every other term of `canConfirm` is a Boolean the gate does not read. `owner` is the account
  `useBridgeBatch` reads the batch for; it feeds the summary, not the gate.
-/
namespace LifiGate

/-- One call of the batch: its chain, its target, and whether `swapOf` reads its calldata. -/
structure Call where
  chain : Nat
  to : Nat
  reads : Bool
deriving DecidableEq, Repr

/-- contracts.ts `BridgeChain`, reduced to the LI.FI diamond and the keys a live table may set. -/
structure Chain where
  diamond : Option Nat
  synced : Nat
deriving DecidableEq, Repr

abbrev Table := Nat → Option Chain

/-- overlay.ts `overlay`: each chain of the build, with only the synced keys taken from the live table. -/
def overlay (snap live : Table) : Table := fun id =>
  match snap id with
  | none => none
  | some c => some { c with synced := match live id with
      | some l => l.synced
      | none => c.synced }

inductive Read where
  | swap
  | unreadable
deriving DecidableEq, Repr

/-- lifi.ts `readLifiCall`: none unless the call goes to the chain's pinned diamond. -/
def readLifiCall (t : Table) (c : Call) : Option Read :=
  match t c.chain with
  | none => none
  | some ch =>
    match ch.diamond with
    | none => none
    | some d => if c.to = d then some (if c.reads then .swap else .unreadable) else none

/-- lifi.ts `lifiBlocks`. -/
def lifiBlocks (t : Table) (calls : List Call) : Bool :=
  calls.any fun c => readLifiCall t c == some .unreadable

/-- What `canConfirm` reads. `live` is the table load.ts accepted, if any. -/
structure Dialog where
  processing : Bool
  feePending : Bool
  verdictPending : Bool
  blockReason : Bool
  erc20CannotPay : Bool
  permissionBlocks : Bool
  settled : Bool
  tokensChecked : Bool
  owner : Option Nat
  live : Option Table

/-- useBridgeContracts: the build's table until a live one is accepted, then the two merged. -/
def contractsOf (snap : Table) (d : Dialog) : Table :=
  match d.live with
  | none => snap
  | some live => overlay snap live

/-- useBridgeBatch.ts `lifiBlocked`: read from the calls alone. -/
def lifiBlocked (snap : Table) (d : Dialog) (calls : List Call) : Bool :=
  lifiBlocks (contractsOf snap d) calls

/-- TransactionDialog/index.tsx `canConfirm`. -/
def canConfirm (snap : Table) (d : Dialog) (calls : List Call) : Bool :=
  !d.processing && !d.feePending && !d.verdictPending && !d.blockReason && !d.erc20CannotPay &&
    !d.permissionBlocks && d.settled && d.tokensChecked && !lifiBlocked snap d calls

/-- Some call goes to a diamond the build pins, and the reader does not read it. -/
def unreadLifi (snap : Table) (calls : List Call) : Prop :=
  ∃ c ∈ calls, (snap c.chain).bind (·.diamond) = some c.to ∧ c.reads = false

instance (snap : Table) (calls : List Call) : Decidable (unreadLifi snap calls) := by
  unfold unreadLifi; infer_instance

/-! Bounded search: chains 0 and 3 pin diamonds 5 and 6, chain 1 pins none, chain 2 is outside the table. -/

def snap : Table := fun id =>
  if id = 0 then some ⟨some 5, 0⟩ else if id = 1 then some ⟨none, 0⟩ else if id = 3 then some ⟨some 6, 0⟩ else none

/-- A live table that names another diamond, one that drops the LI.FI key, and one that drops the chain. -/
def lives : List (Option Table) :=
  [none, some fun id => if id ≤ 3 then some ⟨some 7, 1⟩ else none,
    some fun id => if id = 0 then some ⟨none, 1⟩ else none, some fun _ => none]

def callSet : List Call :=
  [0, 1, 2, 3].flatMap fun chain => [5, 6, 7].flatMap fun to => [true, false].map fun reads => ⟨chain, to, reads⟩

def batches : List (List Call) := [[]] ++ callSet.map ([·]) ++ callSet.flatMap fun a => callSet.map fun b => [a, b]

def bools : List Bool := [false, true]

def dialogs : List Dialog :=
  bools.flatMap fun p => bools.flatMap fun f => bools.flatMap fun s => bools.flatMap fun t =>
    bools.flatMap fun pb => [none, some 7].flatMap fun owner => lives.map fun live =>
      ⟨p, f, false, false, false, pb, s, t, owner, live⟩

/-- A batch with an unread diamond call that the dialog would still let through. -/
def openings : List (Dialog × List Call) :=
  dialogs.flatMap fun d => (batches.filter fun cs => decide (unreadLifi snap cs) && canConfirm snap d cs).map (d, ·)

#guard openings.isEmpty

-- The search reaches the states the theorems are about.
#guard (batches.filter fun cs => decide (unreadLifi snap cs)).length > 0
#guard (dialogs.filter fun d => d.owner.isNone && d.live.isSome && !d.processing && !d.feePending &&
  !d.permissionBlocks && d.settled && d.tokensChecked).length > 0
-- A batch whose diamond call is read, or that never reaches a pinned diamond, is not blocked.
#guard canConfirm snap ⟨false, false, false, false, false, false, true, true, none, none⟩ [⟨0, 5, true⟩, ⟨1, 5, false⟩]
#guard !canConfirm snap ⟨false, false, false, false, false, false, true, true, some 7, lives[1]!⟩ [⟨0, 5, false⟩]

/-! Proofs for every table, live table, dialog and batch. -/

/-- A live table never changes which diamond a chain pins. -/
theorem overlay_keeps_diamond (snap live : Table) (id : Nat) :
    (overlay snap live id).map (·.diamond) = (snap id).map (·.diamond) := by
  unfold overlay
  cases snap id <;> rfl

theorem read_overlay (snap live : Table) (c : Call) :
    readLifiCall (overlay snap live) c = readLifiCall snap c := by
  unfold readLifiCall overlay
  cases snap c.chain <;> rfl

theorem read_contractsOf (snap : Table) (d : Dialog) (c : Call) :
    readLifiCall (contractsOf snap d) c = readLifiCall snap c := by
  unfold contractsOf
  cases d.live with
  | none => rfl
  | some live => exact read_overlay snap live c

/-- The reader calls a call unreadable exactly when it goes to the pinned diamond and is not read. -/
theorem read_unread (t : Table) (c : Call) :
    readLifiCall t c = some .unreadable ↔ (t c.chain).bind (·.diamond) = some c.to ∧ c.reads = false := by
  unfold readLifiCall
  cases t c.chain with
  | none => simp
  | some ch =>
    obtain ⟨_ | d, s⟩ := ch
    · simp
    · by_cases h : c.to = d <;> cases c.reads <;> simp [h] <;> omega

/-- Confirm stays closed for a batch with an unread diamond call, whatever the account, the
permission, the live table or the loading state. -/
theorem gate_sound (snap : Table) (d : Dialog) (calls : List Call) (h : unreadLifi snap calls) :
    canConfirm snap d calls = false := by
  obtain ⟨c, hc, hr⟩ := h
  have hb : lifiBlocked snap d calls = true := by
    unfold lifiBlocked lifiBlocks
    rw [List.any_eq_true]
    exact ⟨c, hc, by rw [read_contractsOf, (read_unread snap c).mpr hr]; rfl⟩
  unfold canConfirm
  rw [hb]
  simp

/-- A LI.FI read happens only for a call to the diamond its chain pins. -/
theorem no_alias (t : Table) (c : Call) (h : readLifiCall t c ≠ none) :
    ∃ ch, t c.chain = some ch ∧ ch.diamond = some c.to := by
  unfold readLifiCall at h
  split at h
  · contradiction
  · rename_i ch hch
    split at h
    · contradiction
    · rename_i d hd
      split at h
      · rename_i heq
        exact ⟨ch, hch, by rw [hd, heq]⟩
      · contradiction

/-- The gate blocks only for an unread diamond call: a batch without one is not held by it. -/
theorem blocks_only_unread (snap : Table) (d : Dialog) (calls : List Call) (h : ¬ unreadLifi snap calls) :
    lifiBlocked snap d calls = false := by
  unfold lifiBlocked lifiBlocks
  rw [Bool.eq_false_iff]
  intro hany
  rw [List.any_eq_true] at hany
  obtain ⟨c, hc, hr⟩ := hany
  rw [read_contractsOf] at hr
  exact h ⟨c, hc, (read_unread snap c).mp (by simpa using hr)⟩

end LifiGate
