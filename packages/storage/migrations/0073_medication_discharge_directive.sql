-- 0073: What the discharge document said to DO with each medication (MED-21)
--
-- Today a medication row is either present or absent, active or inactive. That
-- loses the single most important distinction on a discharge summary: whether a
-- drug is NEW, CONTINUING unchanged, CHANGED in dose, or STOPPED. On the Aug 7
-- re-test Heather introduced a medication the patient had been taking for years
-- as though it were new — because nothing in the data said otherwise.
--
--   start    = newly prescribed at discharge
--   continue = already taking it, unchanged
--   change   = already taking it, dose or frequency altered
--   stop     = discontinued at discharge
--
-- NULL means the directive is unknown (every pre-existing row, and anything the
-- parser could not classify). Unknown is NOT the same as 'start' — a med with a
-- null directive must never be introduced to the patient as new.
--
-- varchar(16) rather than a pg enum: the reconciliation parser is heuristic and
-- an enum would make adding a category a migration rather than a code change.
--
-- Additive + idempotent, per migration conventions.

ALTER TABLE medications
  ADD COLUMN IF NOT EXISTS discharge_directive varchar(16);
