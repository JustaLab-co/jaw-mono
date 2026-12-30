/-
When the signing screen refuses a batch for a bridge, among those the wallet can read, that mixes a
real and a test network.

Follows jaw-mono packages/ui/src:
- utils/bridgeCalls/mixedNetworks.ts `mixedRefusal`, `withForwarded`, `routeOf`, `mixIn` and `kindOf`;
- hooks/useBridgeBatch.ts `refusal` and components/TransactionDialog/index.tsx `canConfirm`.

Assumptions:
- A call gives a list of routes: its own and the ones of the calls that a bridge contract forwards for
  it. The list is empty for a call that is not a deposit, cannot be decoded, or whose order is not
  proven. A route holds only networks, so it is there whether or not the screen can show the terms.
  Which calldata gives which routes is checked by networkKind.test.ts, not here.
- A destination that cannot be read gives no route and keeps today's notice. The model covers the
  routes it is given.
- The origin of a deposit is a chain of the bridge table, and core lists every one of them as real or
  test (`originsKnown`). networkKind.test.ts checks it for the table of the build, and a live table adds
  no chain.
- Every other term of `canConfirm`, LI.FI's gate included, is the Boolean `others`. `owner` is the
  account `useBridgeBatch` reads the batch for, which the rule must not depend on.
- `held` is the refusal the dialog already showed.
-/
namespace MixedBridge

inductive Kind where
  | real
  | test
  | unknown
deriving DecidableEq, Repr

structure Route where
  origin : Nat
  destination : Nat
  refunds : List Nat
deriving DecidableEq, Repr

abbrev Kinds := Nat → Kind
abbrev Call := List Route

/-- mixedNetworks.ts `mixed`: one of each kind. -/
def mixed (a b : Kind) : Bool := (a == .real && b == .test) || (a == .test && b == .real)

/-- mixedNetworks.ts `mixIn`: the origin against the destination, then against each refund. -/
def mixIn (k : Kinds) (r : Route) : Bool :=
  mixed (k r.origin) (k r.destination) || r.refunds.any fun c => mixed (k r.origin) (k c)

/-- mixedNetworks.ts `mixedRefusal`: the first route that mixes. -/
def refusal (k : Kinds) (calls : List Call) : Option Route :=
  calls.flatten.find? (mixIn k)

structure Dialog where
  others : Bool
  owner : Option Nat
  held : Bool
deriving DecidableEq, Repr

/-- TransactionDialog/index.tsx `canConfirm`. -/
def canConfirm (k : Kinds) (d : Dialog) (calls : List Call) : Bool :=
  d.others && !(d.held || (refusal k calls).isSome)

/-! What counts as a mix, stated without the order in which the code compares. -/

def networks (r : Route) : List Nat := r.origin :: r.destination :: r.refunds

/-- The networks of the route hold a real one and a test one. -/
def Mixes (k : Kinds) (r : Route) : Prop :=
  (∃ a ∈ networks r, k a = .real) ∧ ∃ b ∈ networks r, k b = .test

def originsKnown (k : Kinds) (calls : List Call) : Prop :=
  ∀ r ∈ calls.flatten, k r.origin ≠ .unknown

instance (k : Kinds) (r : Route) : Decidable (Mixes k r) := by unfold Mixes; infer_instance

/-! Bounded search: chains 0 and 1 are real, 2 and 3 are test, 4 is not known. -/

def kinds : Kinds := fun id => if id ≤ 1 then .real else if id ≤ 3 then .test else .unknown

def routes : List Route :=
  [0, 1, 2, 3].flatMap fun o => [0, 1, 2, 3, 4].flatMap fun d =>
    ([[]] ++ [0, 1, 2, 3, 4].flatMap fun a => [[a], [4, a]]).map fun refunds => ⟨o, d, refunds⟩

#guard routes.all fun r => mixIn kinds r == decide (Mixes kinds r)
-- The search reaches both answers, a mix only in the refund, and a mix beside an unknown network.
#guard mixIn kinds ⟨0, 2, []⟩ && mixIn kinds ⟨2, 0, []⟩ && !mixIn kinds ⟨0, 1, [0]⟩ && !mixIn kinds ⟨2, 3, []⟩
#guard mixIn kinds ⟨0, 1, [0, 2]⟩ && mixIn kinds ⟨0, 4, [2]⟩ && !mixIn kinds ⟨0, 4, [4]⟩
#guard canConfirm kinds ⟨true, none, false⟩ [[], [⟨0, 1, [0]⟩]]
#guard !canConfirm kinds ⟨true, none, false⟩ [[], [⟨0, 1, []⟩, ⟨0, 2, []⟩]]

/-! Proofs for every list of networks, dialog and batch. -/

/-- With a known origin, comparing each network with it finds exactly the routes that mix. -/
theorem mixIn_iff (k : Kinds) (r : Route) (h : k r.origin ≠ .unknown) :
    mixIn k r = true ↔ Mixes k r := by
  unfold mixIn Mixes networks mixed
  cases ho : k r.origin with
  | unknown => exact absurd ho h
  | real => simp [ho]
  | test => simp [ho]

theorem refusal_some (k : Kinds) (calls : List Call) :
    (refusal k calls).isSome = true ↔ ∃ r ∈ calls.flatten, mixIn k r = true := by
  unfold refusal
  simp only [List.find?_isSome]

/-- One mixed route anywhere in the batch, of a call or of one it forwards, keeps Confirm off,
whatever the other calls are, the account, or the rest of the dialog. -/
theorem mixed_never_confirms (k : Kinds) (d : Dialog) (calls : List Call) (r : Route)
    (c : Call) (hc : c ∈ calls) (hr : r ∈ c) (hk : k r.origin ≠ .unknown) (hm : Mixes k r) :
    canConfirm k d calls = false := by
  have : (refusal k calls).isSome = true :=
    (refusal_some k calls).mpr ⟨r, List.mem_flatten.mpr ⟨c, hc, hr⟩, (mixIn_iff k r hk).mpr hm⟩
  unfold canConfirm
  rw [this]
  simp

/-- The order of the calls does not change the answer. -/
theorem order_free (k : Kinds) (a b : List Call) (h : a.Perm b) :
    (refusal k a).isSome = (refusal k b).isSome := by
  rw [Bool.eq_iff_iff, refusal_some, refusal_some]
  constructor
  · rintro ⟨r, hr, hm⟩
    exact ⟨r, h.flatten.mem_iff.mp hr, hm⟩
  · rintro ⟨r, hr, hm⟩
    exact ⟨r, h.flatten.mem_iff.mpr hr, hm⟩

/-- With no mixed route the rule changes nothing. Confirm depends on the rest. -/
theorem others_unchanged (k : Kinds) (d : Dialog) (calls : List Call) (hd : d.held = false)
    (hk : originsKnown k calls) (h : ∀ r ∈ calls.flatten, ¬ Mixes k r) :
    canConfirm k d calls = d.others := by
  have : (refusal k calls).isSome = false := by
    rw [Bool.eq_false_iff, ne_eq, refusal_some]
    rintro ⟨r, hr, hm⟩
    exact h r hr ((mixIn_iff k r (hk r hr)).mp hm)
  unfold canConfirm
  rw [this, hd]
  simp

/-- Networks that are all real, or all test, are not a mix. -/
theorem same_kind_not_mixed (k : Kinds) (r : Route) (x : Kind) (h : ∀ c ∈ networks r, k c = x) :
    ¬ Mixes k r := by
  rintro ⟨⟨a, ha, hr⟩, b, hb, ht⟩
  rw [h a ha] at hr
  rw [h b hb] at ht
  exact absurd (hr.symm.trans ht) (by decide)

/-- A network that is not known never makes the mix. Without it, the answer is the same. -/
theorem unknown_never_mixes (k : Kinds) (r : Route) (c : Nat) (h : k c = .unknown) :
    Mixes k { r with refunds := c :: r.refunds } ↔ Mixes k r := by
  unfold Mixes networks
  simp [h]

end MixedBridge
