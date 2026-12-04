/-
Whether an ERC-20 fee token can still pay once the calls have run, and what the signing dialog
does with that answer.

This models the code once the asset preview is display only:
- packages/core src/account/erc20Paymaster.ts `withApprovalMargin` (:190) and
  `calculateTokenEstimatesFromGas` (:560), whose `hasSufficientBalance` also reads a new
  per-token `feeAfterCalls` verdict;
- packages/ui src/utils/feePreselect.ts `provenErc20` and `preselectFeeToken`, unchanged, fed
  with tokens whose `isSelectable` comes from that `hasSufficientBalance`;
- packages/ui src/hooks/useGasEstimation.ts `handleEthSuccess` (:577), the owner's pick
  (:228) and the effect that swaps in the updated record of the selected token (:315);
- packages/ui src/components/TransactionDialog/index.tsx `canConfirm` (:187), once the asset
  preview no longer reaches it.

The preview edges the design deletes, and which the model therefore leaves out: the selection's
`paysAfterOutflow`, `previewFailed` and `unseenSpends`; the dialog's `outflowPending` and
`verdictPending`; and the preview's `revertCause` and `callsSimulated` in `resolveFeeBlock`.

Assumptions:
- A token is reduced to the facts the choice reads: its address, whether it is the coin, its
  balance before the calls, `tokenCostMax`, the balance the simulation read after the calls
  (none when it did not run), and whether the paymaster quoted it. `tokenCostApproved` is
  derived from the max. Addresses are distinct within a list.
- The verdict exists only for ERC-20 tokens; the coin's `sim` is ignored.
- A simulation that did not run fails open: the token is judged by its balance before the
  calls. The safety net is the paymaster's `pm_getPaymasterData`, which simulates the calls
  itself and refuses when the fee balance after them is short.
- `need` is the coin fee plus the value the calls send, as in FeePreselect.
- The asset preview is a value the dialog receives. The model gives it the fields production
  reads today, so a step that reads one is expressible, and every theorem holds for all values.
- Gates that read neither the preview nor the fee token (processing, permission, bridge, LiFi)
  are one Boolean, `otherBlock`. The "likely to fail" warning is not a gate and is not modelled.
- The effect that refreshes the selected ERC-20 runs before the step reads it, and always swaps
  in the listed record. Production swaps only when a fee field or `isSelectable` changed; a
  verdict that turns short flips `hasSufficientBalance`, and with it `isSelectable`, so the
  record that matters is always swapped in.
- An empty token list is not special-cased here; FeePreselect covers that path.
- A selected coin is the listed coin. Production blocks a coin that falls short through the
  funds error `handleEthSuccess` sets, which FeePreselect models.
- The owner's pick follows a policy. `keep` is what production does today; `handBack` gives a
  held pick that cannot pay back to the preselection. Both are proved.
-/
namespace FeeAfterCalls

/-- erc20Paymaster.ts `withApprovalMargin`: 1.25x, rounded up. -/
def withApprovalMargin (max : Nat) : Nat := (max * 12500 + 9999) / 10000

/-- The per-token verdict: the balance after the calls covers the approved fee, falls short of
it, or was not read. -/
inductive AfterCalls where
  | covered (b : Nat)
  | short (b : Nat)
  | unchecked
deriving DecidableEq, Repr

def AfterCalls.isShort : AfterCalls → Bool
  | .short _ => true
  | _ => false

structure Tok where
  addr : Nat
  isNative : Bool
  balance : Nat
  max : Nat
  sim : Option Nat
  priced : Bool
deriving DecidableEq, Repr

/-- `tokenCostApproved`: what the approve grants and the balance check compares with. -/
def approved (t : Tok) : Nat := withApprovalMargin t.max

/-- `feeAfterCalls`: a balance exists only when the simulation ran. -/
def afterCalls (t : Tok) : AfterCalls :=
  match t.sim with
  | some b => if approved t ≤ b then .covered b else .short b
  | none => .unchecked

/-- `hasSufficientBalance`: the balance before the calls covers the approved fee, and the
balance after them is not short. -/
def hasSufficientBalance (t : Tok) : Bool :=
  decide (approved t ≤ t.balance) && !(afterCalls t).isShort

/-- feePreselect.ts `provenErc20`, with `isSelectable` from `hasSufficientBalance`. -/
def provenErc20 (t : Tok) : Bool := !t.isNative && hasSufficientBalance t && t.priced

/-- feePreselect.ts `preselectFeeToken`. -/
def preselect (ts : List Tok) (need : Nat) : Option Tok :=
  match ts.find? (·.isNative) with
  | some c => if need ≤ c.balance then some c else ts.find? provenErc20
  | none => ts.find? provenErc20

/-- What the asset preview reports. Display only. -/
structure Preview where
  loading : Bool
  failed : Bool
  willRevert : Bool
  revertCause : Bool
  simulated : Bool
  outflow : Nat
deriving DecidableEq, Repr

inductive OwnerPolicy where
  | keep
  | handBack
deriving DecidableEq, Repr

/-- The selection, and the address the owner picked. -/
structure State where
  sel : Option Tok
  ownerPick : Option Nat
deriving DecidableEq, Repr

/-- The owner's pick is still the one selected, by address. -/
def ownerHolds (s : State) : Bool :=
  match s.sel, s.ownerPick with
  | some t, some a => t.addr == a
  | _, _ => false

/-- The effect that swaps in the listed record of the selected ERC-20, when the list has one. -/
def refresh (ts : List Tok) : Option Tok → Option Tok
  | some t => if t.isNative then some t else some ((ts.find? (·.addr == t.addr)).getD t)
  | none => none

/-- The selected token can pay: the coin covering its need, or a proven ERC-20. -/
def pays (need : Nat) : Option Tok → Bool
  | some t => if t.isNative then decide (need ≤ t.balance) else provenErc20 t
  | none => false

/-- Whether a round keeps the selection instead of preselecting. -/
def keepsPick (pol : OwnerPolicy) (s : State) (need : Nat) : Bool :=
  match pol with
  | .keep => ownerHolds s
  | .handBack => ownerHolds s && pays need s.sel

/-- useGasEstimation.ts `handleEthSuccess`, selection only, after the refresh. -/
def step (pol : OwnerPolicy) (s : State) (ts : List Tok) (need : Nat) (_p : Preview) : State :=
  let s := { s with sel := refresh ts s.sel }
  let pick := preselect ts need
  { s with sel := if keepsPick pol s need then s.sel else pick }

structure Gates where
  feePending : Bool
  otherBlock : Bool
deriving DecidableEq, Repr

/-- TransactionDialog `canConfirm`. -/
def canConfirm (g : Gates) (s : State) (need : Nat) (_p : Preview) : Bool :=
  !g.feePending && !g.otherBlock && pays need s.sel

/-! Release order. Each flag says a slice is released and deployed. -/

structure Release where
  check : Bool
  uiReads : Bool
  keysGatesGone : Bool
  uiGatesGone : Bool
deriving DecidableEq, Repr

inductive Ship where
  | check
  | uiReads
  | keysGates
  | uiGates
deriving DecidableEq, Repr

def start : Release := ⟨false, false, false, false⟩

/-- Core reports the verdict; the ui reads it once that core is out; keys drops its preview hold
after the ui release is deployed; the ui drops its own gates after keys. -/
def ship (r : Release) : Ship → Option Release
  | .check => some { r with check := true }
  | .uiReads => if r.check then some { r with uiReads := true } else none
  | .keysGates => if r.uiReads then some { r with keysGatesGone := true } else none
  | .uiGates => if r.keysGatesGone then some { r with uiGatesGone := true } else none

inductive Reachable : Release → Prop where
  | start : Reachable start
  | ship {r r' : Release} (a : Ship) : Reachable r → ship r a = some r' → Reachable r'

/-- No preview gate is gone before the estimate's check is out and read by the ui. -/
def safe (r : Release) : Bool :=
  !(r.keysGatesGone || r.uiGatesGone) || (r.check && r.uiReads)

/-- Each slice ships only after the one it needs. -/
def ordered (r : Release) : Prop :=
  (r.uiReads = true → r.check = true) ∧ (r.keysGatesGone = true → r.uiReads = true) ∧
    (r.uiGatesGone = true → r.keysGatesGone = true)

/-! Bounded search. `max` up to 4 gives an approved fee of 5, so `max ≤ b < approved` and
`b = approved` both occur. -/

def toks : List Tok := Id.run do
  let mut out := []
  for n in [false, true] do
    for b in [0, 1, 2, 3, 4, 5] do
      for m in [0, 1, 2, 3, 4] do
        for s in [none, some 0, some 1, some 2, some 3, some 4, some 5] do
          for p in [false, true] do
            out := ⟨0, n, b, m, s, p⟩ :: out
  return out

/-- A smaller set for lists of two tokens: the coin, empty or holding 5, and ERC-20 tokens. -/
def few : List Tok := Id.run do
  let mut out := [⟨0, true, 0, 0, none, false⟩, ⟨0, true, 5, 0, none, false⟩]
  for b in [0, 5] do
    for s in [none, some 4, some 5] do
      for p in [false, true] do
        out := ⟨0, false, b, 4, s, p⟩ :: out
  return out

def lists : List (List Tok) :=
  [[]] ++ few.map ([·]) ++ few.flatMap fun a => few.map fun b => [a, { b with addr := 1 }]

def p₀ : Preview := ⟨false, false, false, false, false, 0⟩

def previews : List Preview :=
  [p₀, ⟨true, false, false, false, false, 0⟩, ⟨false, true, false, false, false, 0⟩,
   ⟨false, false, true, true, true, 5⟩, ⟨false, false, false, false, true, 5⟩]

/-- Selections include stale records of listed tokens, and owner picks by address. -/
def states (ts : List Tok) : List State :=
  let sels := none :: ts.flatMap fun a => [some a, some { a with sim := none }]
  let picks := none :: ts.map (some ·.addr)
  sels.flatMap fun s => picks.map fun o => ⟨s, o⟩

def gates : List Gates := [⟨false, false⟩, ⟨true, false⟩, ⟨false, true⟩]

def rounds : List (OwnerPolicy × State × List Tok × Nat) :=
  lists.flatMap fun ts => (states ts).flatMap fun s =>
    [OwnerPolicy.keep, .handBack].flatMap fun pol => [0, 5].map fun n => (pol, s, ts, n)

def payableSound (t : Tok) : Bool :=
  !hasSufficientBalance t ||
    match afterCalls t with
    | .covered b => decide (approved t ≤ b) && decide (approved t ≤ t.balance)
    | .short _ => false
    | .unchecked => decide (approved t ≤ t.balance)

def payableComplete (t : Tok) : Bool :=
  hasSufficientBalance t ==
    (decide (approved t ≤ t.balance) && t.sim.all fun b => decide (approved t ≤ b))

def notShort (t : Tok) : Bool := t.isNative || !(afterCalls t).isShort

/-- The listed record for a selected ERC-20 is not short. -/
def freshNotShort (ts : List Tok) (t : Tok) : Bool :=
  t.isNative || (ts.find? (·.addr == t.addr)).all notShort

/-- The owner's pick, read independently of `ownerHolds`: the selected address is the picked one. -/
def held (s : State) : Bool := s.sel.any fun t => s.ownerPick == some t.addr

def ownerRule (pol : OwnerPolicy) (s : State) (ts : List Tok) (n : Nat) : Bool :=
  let r := { s with sel := refresh ts s.sel }
  let sel := (step pol s ts n p₀).sel
  match pol with
  | .keep => if held r then sel == r.sel else sel == preselect ts n
  | .handBack =>
    if held r && pays n r.sel then sel == r.sel else sel == preselect ts n

/-- Every preview gives the same outcome as the quiet one, so any two give the same. -/
def quiet (pol : OwnerPolicy) (s : State) (ts : List Tok) (n : Nat) : Bool :=
  let a := step pol s ts n p₀
  gates.all fun g => previews.all fun p =>
    let b := step pol s ts n p
    a.sel == b.sel && canConfirm g a n p₀ == canConfirm g b n p

def confirmsFresh (pol : OwnerPolicy) (s : State) (ts : List Tok) (n : Nat) : Bool :=
  let s' := step pol s ts n p₀
  !canConfirm ⟨false, false⟩ s' n p₀ || s'.sel.all (freshNotShort ts)

#guard [0, 1, 3, 4, 20, 80].map withApprovalMargin == [0, 2, 4, 5, 25, 100]
#guard toks.all fun t => payableSound t && payableComplete t
#guard lists.all fun ts => [0, 5].all fun n => (preselect ts n).all notShort
#guard rounds.all fun (pol, s, ts, n) =>
  ownerRule pol s ts n && quiet pol s ts n && confirmsFresh pol s ts n

-- The search reaches each verdict, a stale pick refreshed, and a pick handed back.
#guard toks.any fun t => !t.isNative && hasSufficientBalance t && (afterCalls t matches .covered _)
#guard toks.any fun t => !t.isNative && hasSufficientBalance t && afterCalls t == .unchecked
#guard toks.any fun t => !t.isNative && t.max ≤ t.balance && (afterCalls t matches .short _)
#guard toks.any fun t => afterCalls t == .short t.max && approved t ≤ t.balance
#guard toks.any fun t => afterCalls t == .covered (approved t) && approved t ≤ t.balance
#guard lists.any fun ts => (preselect ts 5).any (!·.isNative)
#guard rounds.any fun (_, s, ts, _) => refresh ts s.sel != s.sel
#guard rounds.any fun (pol, s, ts, n) =>
  pol == .handBack && ownerHolds s && (step pol s ts n p₀).sel != refresh ts s.sel

def releases : Nat → List Release
  | 0 => [start]
  | k + 1 =>
    let rs := releases k
    rs ++ rs.flatMap fun r => [Ship.check, .uiReads, .keysGates, .uiGates].filterMap (ship r)

#guard (releases 4).all safe
#guard (releases 4).contains ⟨true, true, true, true⟩

/-! Proofs for every token, list, preview and release. -/

theorem find_holds {p : Tok → Bool} {ts : List Tok} {t : Tok} (h : ts.find? p = some t) :
    p t = true := List.find?_some h

/-- The approved fee is the max with the margin, rounded up. -/
theorem approved_rounds_up (t : Tok) :
    t.max * 12500 ≤ approved t * 10000 ∧ approved t * 10000 < t.max * 12500 + 10000 := by
  simp only [approved, withApprovalMargin]
  omega

/-- A token pays exactly when its balance before the calls, and any balance read after them,
cover the approved fee. -/
theorem payable_iff (t : Tok) :
    hasSufficientBalance t = true ↔
      approved t ≤ t.balance ∧ ∀ b, t.sim = some b → approved t ≤ b := by
  unfold hasSufficientBalance afterCalls
  cases hs : t.sim with
  | none => simp [AfterCalls.isShort]
  | some b =>
    by_cases hb : approved t ≤ b
    · simp [hb, AfterCalls.isShort]
    · simp [hb, AfterCalls.isShort]

/-- Theorem 1. A token that pays has an after-call balance covering the approved fee, or was
not checked and its balance before the calls covers it. -/
theorem payable_after_calls (t : Tok) (h : hasSufficientBalance t = true) :
    (∃ b, afterCalls t = .covered b ∧ approved t ≤ b ∧ approved t ≤ t.balance) ∨
      (afterCalls t = .unchecked ∧ approved t ≤ t.balance) := by
  obtain ⟨hb, hsim⟩ := (payable_iff t).1 h
  cases hs : t.sim with
  | none => exact Or.inr ⟨by simp [afterCalls, hs], hb⟩
  | some b =>
    have hc := hsim b hs
    exact Or.inl ⟨b, by simp [afterCalls, hs, hc], hc, hb⟩

/-- Theorem 2, payability. A token short after the calls cannot pay. -/
theorem short_not_payable (t : Tok) (b : Nat) (h : afterCalls t = .short b) :
    hasSufficientBalance t = false := by
  cases hh : hasSufficientBalance t
  · rfl
  · rcases payable_after_calls t hh with ⟨c, hc, _⟩ | ⟨hc, _⟩ <;> simp [h] at hc

theorem provenErc20_iff (t : Tok) :
    provenErc20 t = true ↔
      t.isNative = false ∧ hasSufficientBalance t = true ∧ t.priced = true := by
  simp [provenErc20, and_assoc]

theorem proven_not_short {t : Tok} {b : Nat} (hp : provenErc20 t = true)
    (hs : afterCalls t = .short b) : False := by
  have h2 := ((provenErc20_iff t).1 hp).2.1
  rw [short_not_payable t b hs] at h2
  cases h2

/-- The preselection opens on the coin only when it covers its need, and on an ERC-20 only
when the paymaster quoted it and it pays. -/
theorem preselect_pays (ts : List Tok) (need : Nat) (t : Tok) (h : preselect ts need = some t) :
    pays need (some t) = true := by
  unfold preselect at h
  split at h
  · rename_i c hc
    split at h
    · cases h; simp [pays, find_holds hc]; omega
    · have hp := find_holds h
      simp [pays, ((provenErc20_iff t).1 hp).1, hp]
  · have hp := find_holds h
    simp [pays, ((provenErc20_iff t).1 hp).1, hp]

/-- Nothing is preselected exactly when the coin does not cover its need and no listed ERC-20 is
proven, so a payable ERC-20 is always offered. -/
theorem preselect_none_iff (ts : List Tok) (need : Nat) :
    preselect ts need = none ↔
      (∀ c, ts.find? (·.isNative) = some c → c.balance < need) ∧
        ∀ t ∈ ts, provenErc20 t = false := by
  unfold preselect
  cases hc : ts.find? (·.isNative) with
  | none => simp [List.find?_eq_none]
  | some c =>
    by_cases hn : need ≤ c.balance
    · simp [hn]; omega
    · simp [hn, List.find?_eq_none]; omega

/-- Without a coin that covers its need, the preselection is the first proven ERC-20. -/
theorem preselect_first_proven (ts : List Tok) (need : Nat)
    (h : ∀ c, ts.find? (·.isNative) = some c → c.balance < need) :
    preselect ts need = ts.find? provenErc20 := by
  unfold preselect
  cases hc : ts.find? (·.isNative) with
  | none => rfl
  | some c =>
    simp [show ¬need ≤ c.balance by have := h c hc; omega]

theorem pays_coin (need : Nat) (t : Tok) (h : t.isNative = true) :
    pays need (some t) = true ↔ need ≤ t.balance := by
  simp [pays, h]

theorem pays_erc20 (need : Nat) (t : Tok) (h : t.isNative = false) :
    pays need (some t) = true ↔ provenErc20 t = true := by
  simp [pays, h]

/-- Theorem 2, preselection. The preselection never opens on an ERC-20 short after the calls. -/
theorem preselect_not_short (ts : List Tok) (need : Nat) (t : Tok) (b : Nat)
    (h : preselect ts need = some t) (hs : afterCalls t = .short b) : t.isNative = true := by
  cases hn : t.isNative
  · have hp := (pays_erc20 need t hn).1 (preselect_pays ts need t h)
    exact (proven_not_short hp hs).elim
  · rfl

/-- Confirm opens exactly when nothing else holds it and the selection pays. -/
theorem canConfirm_iff (g : Gates) (s : State) (need : Nat) (p : Preview) :
    canConfirm g s need p = true ↔
      g.feePending = false ∧ g.otherBlock = false ∧ pays need s.sel = true := by
  simp [canConfirm, and_assoc]

/-- Confirm never opens on an ERC-20 short after the calls, under either owner policy. -/
theorem confirm_not_short (g : Gates) (s : State) (need : Nat) (p : Preview) (t : Tok) (b : Nat)
    (h : canConfirm g s need p = true) (hsel : s.sel = some t) (hs : afterCalls t = .short b) :
    t.isNative = true := by
  have hp := ((canConfirm_iff g s need p).1 h).2.2
  rw [hsel] at hp
  cases hn : t.isNative
  · exact (proven_not_short ((pays_erc20 need t hn).1 hp) hs).elim
  · rfl

theorem find_addr {ts : List Tok} {a : Nat} {u : Tok} (h : ts.find? (·.addr == a) = some u) :
    u.addr = a := by
  simpa using find_holds h

theorem find_unique {ts : List Tok} (hnd : (ts.map (·.addr)).Nodup) {t : Tok} (ht : t ∈ ts) :
    ts.find? (·.addr == t.addr) = some t := by
  induction ts with
  | nil => cases ht
  | cons x xs ih =>
    simp only [List.map_cons, List.nodup_cons, List.mem_map] at hnd
    rcases List.mem_cons.1 ht with rfl | hx
    · simp
    · have hne : x.addr ≠ t.addr := fun he => hnd.1 ⟨t, hx, he.symm⟩
      simp [hne, ih hnd.2 hx]

theorem preselect_mem {ts : List Tok} {need : Nat} {t : Tok} (h : preselect ts need = some t) :
    t ∈ ts := by
  unfold preselect at h
  split at h
  · rename_i c hc
    split at h
    · cases h; exact List.mem_of_find?_eq_some hc
    · exact List.mem_of_find?_eq_some h
  · exact List.mem_of_find?_eq_some h

/-- After a round, Confirm never opens on an ERC-20 whose listed record is short, even when the
selection held a stale record of it. -/
theorem step_confirm_fresh (pol : OwnerPolicy) (g : Gates) (s : State) (ts : List Tok)
    (need : Nat) (p : Preview) (hnd : (ts.map (·.addr)).Nodup) (t u : Tok) (b : Nat)
    (h : canConfirm g (step pol s ts need p) need p = true)
    (hsel : (step pol s ts need p).sel = some t) (hn : t.isNative = false)
    (hu : ts.find? (·.addr == t.addr) = some u) (hs : afterCalls u = .short b) : False := by
  have hp := ((canConfirm_iff g _ need p).1 h).2.2
  rw [hsel] at hp
  have hpt := (pays_erc20 need t hn).1 hp
  suffices htu : u = t by subst htu; exact proven_not_short hpt hs
  simp only [step] at hsel
  split at hsel
  · cases hs0 : s.sel with
    | none => simp [refresh, hs0] at hsel
    | some t0 =>
      simp only [refresh, hs0] at hsel
      split at hsel
      · cases hsel; simp_all
      · cases hf : ts.find? (·.addr == t0.addr) with
        | none => simp [hf] at hsel; subst hsel; simp [hf] at hu
        | some v =>
          simp [hf] at hsel; subst hsel
          have hva := find_addr hf
          rw [hva, hf] at hu
          exact (Option.some.inj hu).symm
  · have := find_unique hnd (preselect_mem hsel)
    rw [this] at hu
    exact (Option.some.inj hu).symm

/-- Theorem 3. The preview changes neither the selection nor whether Confirm opens. -/
theorem noninterference (pol : OwnerPolicy) (g : Gates) (s : State) (ts : List Tok) (need : Nat)
    (p₁ p₂ : Preview) :
    (step pol s ts need p₁).sel = (step pol s ts need p₂).sel ∧
      canConfirm g (step pol s ts need p₁) need p₁ =
        canConfirm g (step pol s ts need p₂) need p₂ := by
  exact ⟨rfl, rfl⟩

/-- The owner's pick holds exactly when the selected token has the address the owner picked. -/
theorem ownerHolds_iff (s : State) :
    ownerHolds s = true ↔ ∃ t, s.sel = some t ∧ s.ownerPick = some t.addr := by
  rcases s with ⟨_ | t, _ | a⟩ <;> simp [ownerHolds] <;> exact ⟨Eq.symm, Eq.symm⟩

/-- Without a held owner pick, the round opens on the preselection. -/
theorem step_takes_preselect (pol : OwnerPolicy) (s : State) (ts : List Tok) (need : Nat)
    (p : Preview) (h : ownerHolds { s with sel := refresh ts s.sel } = false) :
    (step pol s ts need p).sel = preselect ts need := by
  cases pol <;> simp [step, keepsPick, h]

/-- Theorem 4, current behavior. The owner's pick is kept while it is held. -/
theorem keep_holds (s : State) (ts : List Tok) (need : Nat) (p : Preview)
    (h : ownerHolds { s with sel := refresh ts s.sel } = true) :
    (step .keep s ts need p).sel = refresh ts s.sel := by
  simp [step, keepsPick, h]

/-- Theorem 4, the alternative. The pick is kept while it is held and pays. -/
theorem handBack_holds (s : State) (ts : List Tok) (need : Nat) (p : Preview)
    (h : ownerHolds { s with sel := refresh ts s.sel } = true)
    (hp : pays need (refresh ts s.sel) = true) :
    (step .handBack s ts need p).sel = refresh ts s.sel := by
  simp [step, keepsPick, h, hp]

/-- Theorem 4, the alternative. A pick that cannot pay goes back to the preselection. -/
theorem handBack_returns (s : State) (ts : List Tok) (need : Nat) (p : Preview)
    (hp : pays need (refresh ts s.sel) = false) :
    (step .handBack s ts need p).sel = preselect ts need := by
  simp [step, keepsPick, hp]

theorem ordered_step (r r' : Release) (a : Ship) (h : ordered r) (hs : ship r a = some r') :
    ordered r' := by
  rcases r with ⟨c, u, k, g⟩
  cases a <;> cases c <;> cases u <;> cases k <;> cases g <;> simp [ship] at hs <;> subst hs <;>
    simp_all [ordered]

/-- Every reachable release shipped each slice after the one it needs. -/
theorem reachable_ordered (r : Release) (h : Reachable r) : ordered r := by
  induction h with
  | start => simp [ordered, start]
  | ship a _ hs ih => exact ordered_step _ _ a ih hs

/-- Theorem 5. No reachable release has a preview gate removed while the estimate's check is
missing or unread. -/
theorem reachable_safe (r : Release) (h : Reachable r) : safe r = true := by
  have ho := reachable_ordered r h
  rcases r with ⟨c, u, k, g⟩
  obtain ⟨h1, h2, h3⟩ := ho
  cases c <;> cases u <;> cases k <;> cases g <;> simp_all [safe]

/-! Differential vectors for the fast-check tests. Per token: balance, max, sim, then approved,
the verdict and `hasSufficientBalance`. -/

def tokenVectors : List Tok :=
  [ ⟨1, false, 5, 4, some 5, true⟩, ⟨1, false, 5, 4, some 4, true⟩, ⟨1, false, 5, 4, none, true⟩,
    ⟨1, false, 4, 4, some 5, true⟩, ⟨1, false, 5, 4, some 6, true⟩, ⟨1, false, 0, 0, some 0, true⟩,
    ⟨1, false, 4, 3, some 3, true⟩, ⟨1, false, 25, 20, some 24, true⟩,
    ⟨1, false, 100, 80, some 99, true⟩, ⟨1, false, 100, 80, some 100, true⟩,
    ⟨1, false, 100, 80, none, true⟩, ⟨1, false, 99, 80, none, true⟩ ]

#eval tokenVectors.map fun t => (t.balance, t.max, t.sim, approved t, afterCalls t,
  hasSufficientBalance t)

#guard tokenVectors.map hasSufficientBalance ==
  [true, false, true, false, true, true, false, false, false, true, true, false]

/-- Per list: the preselection with need 5. Coin short, USDC drained by the batch, DAI covered. -/
def selectionVectors : List (List Tok × Nat) :=
  [ ([⟨0, true, 1, 0, none, false⟩, ⟨1, false, 5, 4, some 4, true⟩, ⟨2, false, 5, 4, some 5, true⟩], 5),
    ([⟨0, true, 1, 0, none, false⟩, ⟨1, false, 5, 4, some 4, true⟩], 5),
    ([⟨0, true, 1, 0, none, false⟩, ⟨1, false, 5, 4, none, true⟩], 5),
    ([⟨0, true, 5, 0, none, false⟩, ⟨1, false, 5, 4, some 4, true⟩], 5),
    ([⟨1, false, 4, 4, some 5, true⟩, ⟨2, false, 5, 4, some 5, false⟩], 5),
    ([⟨1, false, 5, 4, some 5, true⟩, ⟨2, false, 5, 4, some 5, true⟩], 5) ]

#eval selectionVectors.map fun (ts, n) => (preselect ts n).map Tok.addr

#guard selectionVectors.map (fun (ts, n) => (preselect ts n).map Tok.addr) ==
  [some 2, none, some 1, some 0, none, some 1]

end FeeAfterCalls
