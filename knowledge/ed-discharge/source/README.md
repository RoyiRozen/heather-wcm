# ED discharge source files (Sept 2026)

Partner-authored source material for the WCM ED discharge pilot. No PHI: Brock's
files are distilled from public sources, Dele's are templates. Server-side only —
nothing under `knowledge/` is imported by any browser build.

| Folder | File | From | What it is |
|---|---|---|---|
| `brock_rag/` | `AI Agent Red Flag Symptom Recognition Guide.docx` (+ `.md`) | Brock Daniels MD, email 2026-09-22 "ED Discharge follow up RAG files" | Per-condition red-flag concepts and assessment questions for 11 conditions; Green/Yellow/Red tier table; cross-cutting red flags; contextual risk modifiers |
| `brock_rag/` | `Patient Discharge Instructions for AI Agent Training.docx` (+ `.md`) | same email | Per-condition plain explanation, expected course, on-track vs worsening signs, home care; universal medication + follow-up advice; "when to call 911 (any condition)" |
| `brock_rag/` | `Common Medication Classes by Condition.docx` (+ `.md`) | same email | Medication classes used in the ED per condition |
| `brock_rag/` | `Medication Reference Guide.xlsx` → `medication_reference.csv` | same email | One row per drug: class, dosage, side effects, key interactions, food/OTC interactions, how to take. CSV is flattened across the 11 sheets (`condition_sheet` column) |
| `dele_instructions/` | `Provider Discharge Instructions.docx` (+ `.md`) | Dele (hkc9002@nyp.org), ED thread "ED Discharge Instructions" 2026-09-21 | **Latest** provider discharge text for the 5 pilot conditions (chest pain, abdominal pain, UTI, pneumonia, cellulitis), antibiotics filled in |
| `dele_instructions/` | `Discharge Instructions.docx` (+ `.md`) | same thread, 2026-09-16 | Earlier template with `***` placeholders (fill only in synthetic fixtures) |
| `billing_reference/` | `Are there examples of EDs using CCM, PIN codes.pdf` | Brock, email 2026-09-22 "ED billing for CCM/TCM/PIN codes" | Research thread on CCM/TCM/PIN for post-ED navigation. Reference only — nothing bills |

The `.md` / `.csv` text versions are generated, not hand-edited:

```bash
python3 scripts/ed-knowledge/docx-to-md.py knowledge/ed-discharge/source
```

Not here yet: Brock's teach-back "Perplexity document" from the 2026-09-21 call (not in email).

Clinical status: Brock's authorship is the sign-off for WCM ED testing (Royi, 2026-09-22).
ED-clinician review is tracked as `edClinicianReview: pending` and does not block.
