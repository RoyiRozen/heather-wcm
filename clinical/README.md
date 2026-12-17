# Clinician-authored clinical content

Files here are **written and signed by clinicians**, not by engineers, and are
loaded by the product at boot. Nothing in this directory reaches a patient-facing
prompt until a clinician has signed the row (`reviewed_by` / `reviewed_at`).

## `hf_medication_guardrails.json`

Dr. Jawad's table, from the Aug 21 session: *"the 15 most common medicines...
what are symptoms associated with missing that med... missing one day of
Entresto is not a huge deal... missing your water pill with weight gain, you're
about to tank."* And, on why one drug must never stand in for the class:
*"singling out Entresto as the heart failure drug is probably inaccurate;
GDMT is four or five classes."*

### Why JSON and not YAML

The plan asked for YAML. This repo has **no YAML parser** — not as a dependency,
not even transitively — and adding one to read a file a clinician hand-edits was
the worse trade. JSON is already parsed everywhere here, the schema is identical,
and a comment field carries anything a YAML comment would have. If a YAML parser
ever lands for another reason, converting is mechanical.

### Filling it in

One object per medication in `rows`. Fields:

| field | meaning |
|---|---|
| `generic` | generic name, lowercase (`furosemide`) |
| `brands` | brand names patients actually say (`["Lasix"]`) |
| `rxnorm_cui` | RxNorm concept id, or `null` — resolved automatically at enrollment |
| `class` | one of: `loop_diuretic`, `arni`, `ace_arb`, `beta_blocker`, `mra`, `sglt2`, `antiplatelet`, `anticoagulant`, `antiarrhythmic`, `statin`, `other` |
| `plain_name` | what the patient calls it (`"water pill"`) |
| `plain_purpose` | ONE sentence, 8th-grade reading level |
| `class_phrase` | how Heather refers to it by class — **never** "the heart failure pill" |
| `missed_dose.one_day` | `low` / `moderate` / `high` |
| `missed_dose.several_days` | `low` / `moderate` / `high` |
| `missed_dose.watch_for` | symptoms to listen for |
| `missed_dose.probes` | 1–2 follow-up questions Heather may ask |
| `escalation_hint` | free text for the Wave 4 reasoner (`"missed + weight gain → escalate one tier"`) |
| `reviewed_by` | **null until a clinician signs it.** A row with null here is invisible to the prompt. |
| `reviewed_at` | ISO date of the signature |

### The review gate

`reviewed_by: null` means the row is loaded, validated, and shown in the admin
UI with a "not reviewed" badge — and **never** sent to the model. This is
enforced in the loader and pinned by test, so a half-finished table can be
committed safely at any point.

Who may sign a row is Royi and Brock's call (approval gate item 6): Nadine
alone, or Nadine plus a Brock co-sign.

### After editing

```
npm run check:ts        # validates the file at build time
npx vitest run packages/triage/src/__tests__/medication-guardrails.test.ts
```

The loader fails loudly on a schema error rather than skipping the bad row —
a silently dropped medication is how a patient stops being asked about their
blood thinner.
