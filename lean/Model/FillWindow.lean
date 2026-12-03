/-
When the wallet reads an Across deposit, any relayer keeps at least ten minutes to fill it.

Follows jaw-mono packages/ui/src/utils/bridgeCalls/across.ts `leavesFillWindow` and
`isPeripheryDeadline` (the constants at lines 78 to 87, the predicate at lines 354 to 373), which
every Across path and LI.FI's AcrossV4 path in lifi.ts call.

The pool side follows Across's SpokePool.sol (contracts/spoke-pools/SpokePool.sol on master):
- `_depositV3`: a deposit lands at `t` only if `quoteTimestamp ≤ t ≤ quoteTimestamp +
  depositQuoteTimeBuffer`. An `exclusivityParameter` of up to MAX_EXCLUSIVITY_PERIOD_SECONDS is
  added to `t`, a larger one is the deadline itself, and zero means no exclusivity.
- `_fillIsExclusive`: the fill is exclusive while `exclusivityDeadline ≥ now`, and
  `_requireExclusiveFiller` then reverts for anyone but the exclusive relayer.
- `fillDeadline < now` reverts a fill (ExpiredFillDeadline).

Assumptions:
- depositQuoteTimeBuffer is 3600 on every pinned pool (read on chain on Base, Arbitrum, Optimism
  and Ethereum). A larger buffer weakens the bound by the difference.
- Times are naturals. Production reads uint32 calldata into JavaScript numbers, which hold every
  sum here exactly. The pool's uint32 `t + exclusivityParameter` reverts on overflow, so a deposit
  that would overflow never lands and needs no window.
- A nonzero parameter with no exclusive relayer reverts the deposit (InvalidExclusiveRelayer), so
  the relayer is not modelled. An exclusive relayer may never fill: the window is measured from the
  end of exclusivity.
- The destination and origin clocks agree. Seconds of drift come out of the ten minutes.
-/
namespace FillWindow

def BUFFER : Nat := 3600
def RELATIVE : Nat := 31536000
def MIN_FILL_WINDOW : Nat := 600

/-- across.ts `leavesFillWindow`. -/
def leavesFillWindow (q f p : Nat) : Bool :=
  let landsBy := q + BUFFER
  let exclusiveUntil := if p > RELATIVE then max landsBy p else landsBy + p
  decide (f > RELATIVE) && decide (f ≥ exclusiveUntil + MIN_FILL_WINDOW)

/-- across.ts `isPeripheryDeadline`: the periphery reads a quote time of up to a year as an age. -/
def isPeripheryDeadline (q f p : Nat) : Bool :=
  decide (q > RELATIVE) && leavesFillWindow q f p

/-- The pool's exclusivity deadline for a deposit that landed at `t`; 0 when there is none. -/
def exclusivityDeadline (t p : Nat) : Nat :=
  if p = 0 then 0 else if p ≤ RELATIVE then t + p else p

/-- The pool lands the deposit at `t`. -/
def lands (q t : Nat) : Prop := q ≤ t ∧ t ≤ q + BUFFER

/-- A relayer other than the exclusive one fills, at destination time `now`, a deposit that landed at `t`. -/
def othersFill (t f p now : Nat) : Prop := now ≤ f ∧ exclusivityDeadline t p < now

instance (t f p now : Nat) : Decidable (othersFill t f p now) := by unfold othersFill; infer_instance
instance (q t : Nat) : Decidable (lands q t) := by unfold lands; infer_instance

/-- Every one of the last MIN_FILL_WINDOW seconds before the deadline comes after the landing and is open to any relayer. -/
def windowOpen (t f p : Nat) : Prop := ∀ k < MIN_FILL_WINDOW, t < f - k ∧ othersFill t f p (f - k)

/-! Bounded search around every boundary: quote times, deadlines and parameters near the edges. -/

def quotes : List Nat := [RELATIVE - 4200, RELATIVE + 1, 1800000000, 4294967296 - 4201]

def deadlines (q : Nat) : List Nat :=
  [0, RELATIVE, RELATIVE + 1, q + 3599, q + 3600, q + 4199, q + 4200, q + 4201, q + 7200]

def params (q f : Nat) : List Nat :=
  [0, 1, 3, f - 600 - (q + 3600), f - 600 - (q + 3600) + 1, RELATIVE, RELATIVE + 1,
    q + 3600, q + 3601, f - 600, f - 599, f, 4294967295]

def cases : List (Nat × Nat × Nat) :=
  quotes.flatMap fun q => (deadlines q).flatMap fun f => (params q f).map fun p => (q, f, p)

/-- Landing times and seconds before the deadline that bound the search: the edges of each range. -/
def landings (q : Nat) : List Nat := [q, q + 1, q + BUFFER - 1, q + BUFFER]
def ks : List Nat := [0, 1, MIN_FILL_WINDOW - 1]

/-- Read, yet some landing leaves a second of the window closed. -/
def unsafeReads : List (Nat × Nat × Nat) := cases.filter fun (q, f, p) =>
  leavesFillWindow q f p &&
    (landings q).any fun t => ks.any fun k => !(decide (t < f - k) && decide (othersFill t f p (f - k)))

/-- Refused, yet a deadline after the relative range leaves the whole window open at the latest landing. -/
def needlessRefusals : List (Nat × Nat × Nat) := cases.filter fun (q, f, p) =>
  !leavesFillWindow q f p && decide (f > RELATIVE) &&
    decide (exclusivityDeadline (q + BUFFER) p < f + 1 - MIN_FILL_WINDOW) && decide (q + BUFFER < f + 1 - MIN_FILL_WINDOW)

#guard unsafeReads.isEmpty
#guard needlessRefusals.isEmpty
-- The search reaches both verdicts, both exclusivity forms and the uint32 edge.
#guard (cases.filter fun (q, f, p) => leavesFillWindow q f p && p > RELATIVE).length > 0
#guard (cases.filter fun (q, f, p) => leavesFillWindow q f p && p > 0 && p ≤ RELATIVE).length > 0
#guard (cases.filter fun (q, f, p) => !leavesFillWindow q f p && f > RELATIVE).length > 0
#guard leavesFillWindow (4294967296 - 4201) 4294967295 0
#guard !leavesFillWindow (4294967296 - 4200) 4294967295 0

/-! Proofs for every quote time, deadline, parameter and landing time. -/

theorem exclusivityDeadline_le (q t p : Nat) (h : lands q t) :
    exclusivityDeadline t p ≤ (if p > RELATIVE then max (q + BUFFER) p else q + BUFFER + p) := by
  unfold exclusivityDeadline lands BUFFER RELATIVE at *
  by_cases h1 : 31536000 < p
  · have h2 : ¬ p ≤ 31536000 := by omega
    have h0 : p ≠ 0 := by omega
    simp only [h0, h1, h2, ite_true, ite_false]
    omega
  · have h2 : p ≤ 31536000 := by omega
    simp only [h1, h2, ite_true, ite_false]
    split <;> omega

/-- A deposit the reader accepts has a deadline after the relative range and leaves every relayer
the last MIN_FILL_WINDOW seconds before it, wherever in the quote buffer it lands. -/
theorem reads_leave_window (q f p t : Nat) (hr : leavesFillWindow q f p = true) (hl : lands q t) :
    f > RELATIVE ∧ windowOpen t f p := by
  have he := exclusivityDeadline_le q t p hl
  unfold leavesFillWindow at hr
  simp only [Bool.and_eq_true, decide_eq_true_eq] at hr
  obtain ⟨hf, hw⟩ := hr
  refine ⟨hf, fun k hk => ?_⟩
  unfold othersFill lands at *
  unfold MIN_FILL_WINDOW at hk hw
  split at he <;> split at hw <;> simp_all [BUFFER, RELATIVE] <;> omega

/-- The reader refuses only what some landing would leave short: a deadline inside the relative
range, or a deposit landing at the end of the buffer whose first open second comes later than
MIN_FILL_WINDOW before the deadline. -/
theorem refusals_needed (q f p : Nat) (hr : leavesFillWindow q f p = false) :
    f ≤ RELATIVE ∨ ¬ (q + BUFFER + MIN_FILL_WINDOW ≤ f ∧ exclusivityDeadline (q + BUFFER) p + MIN_FILL_WINDOW ≤ f) := by
  unfold leavesFillWindow exclusivityDeadline at *
  simp only [Bool.and_eq_false_iff, decide_eq_false_iff_not] at hr
  unfold BUFFER RELATIVE MIN_FILL_WINDOW at *
  split at hr <;> split <;> (try split) <;> omega

/-- The periphery adds the age check and nothing else. -/
theorem periphery_reads (q f p : Nat) :
    isPeripheryDeadline q f p = true ↔ q > RELATIVE ∧ leavesFillWindow q f p = true := by
  simp [isPeripheryDeadline]

/-! Differential vectors: `q f p readable`, one per line, compared with the production function by
packages/ui/src/utils/bridgeCalls/fillWindow.vectors.test.ts. -/

def vectors : List (Nat × Nat × Nat × Bool) := cases.map fun (q, f, p) => (q, f, p, leavesFillWindow q f p)

#guard vectors.length = 468
#eval IO.println (String.intercalate "\n" (vectors.map fun (q, f, p, r) => s!"{q} {f} {p} {r}"))

end FillWindow
