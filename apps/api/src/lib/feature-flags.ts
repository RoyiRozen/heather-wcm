/**
 * Feature flags (P0 commercial foundations).
 *
 * Env-driven so P0/P1 work can merge dark. All flags default OFF — existing
 * pilot behavior is untouched until a flag is explicitly enabled per environment.
 *
 * Flags:
 * - FEATURE_BILLING             Stripe webhook processing + billing endpoints
 * - FEATURE_B2C_SIGNUP          public self-serve signup funnel (P1)
 * - FEATURE_FAMILY_ESCALATIONS  route escalations to escalation_targets (P1)
 * - FEATURE_CAREGIVER_ROUTING   notify a patient's active family_seat escalation
 *                               targets IN ADDITION to the clinician/org page for
 *                               org-routed patients (family routing for B2C
 *                               'individual' orgs is FEATURE_FAMILY_ESCALATIONS
 *                               and replaces the page; this one is additive and
 *                               never affects the escalation's notificationStatus).
 * - FEATURE_REASONING_JOBS      post-call/nightly reasoning pipeline (P3)
 * - FEATURE_DEV_PATIENT_TOOLS   expose patient time-travel/checkpoint routes outside local dev
 * - FEATURE_PILOT_MODE          IRB study posture (pilot P0-9): disables demo/seed
 *                               surfaces (trial refresh/reset), blocks ad-hoc
 *                               protocol auto-creation, and forces deterministic
 *                               protocol execution (adaptation rules off).
 * - FEATURE_THIRD_PARTY_GATE    CC-7 caregiver permission gate: non-patient callers
 *                               are asked relationship + patient permission before
 *                               any PHI (record_third_party_permission tool +
 *                               prompt branch). Flip only after D-1 wording sign-off.
 * - FEATURE_CALL_TRANSFER       CC-9 consent-gated live call transfer (reroute_call
 *                               in the production tool set). Flip after D-2 approvals.
 * - FEATURE_NURSE_LIVE_CALLS    Nurse line (2026-11-08): for patients with "Nurse takes
 *                               the calls" on, an answered scheduled call puts the
 *                               patient on a short hold while the org's nurse numbers
 *                               ring; the first nurse to press 1 joins, else Heather
 *                               takes the call after NURSE_LINE_HOLD_SECONDS (30).
 * - FEATURE_MISSED_CALL_SMS     CC-9 one-per-episode "sorry I missed you" SMS on a
 *                               retryable call outcome (TCPA + opt-out gated).
 * - FEATURE_APPT_CONFIRM        CC-14 update_appointment voice tool: Heather confirms
 *                               a patient-reported appointment change and writes a
 *                               pending-review change (nothing auto-commits).
 * - FEATURE_CADENCE_AUTOPILOT   auto-apply post-call cadence recommendations within
 *                               hard scheduling guardrails, with audit + revert.
 * - FEATURE_CALL_RUBRICS        CC-15 per-patient learned outreach rubric: GPT-5.6
 *                               Sol synthesizes best-time windows / channel
 *                               preference / approach notes from call history into
 *                               patient_call_rubrics; approach notes are injected
 *                               into voice context. Generation + surfacing only —
 *                               scheduling is untouched. Needs OPENAI_API_KEY.
 * - FEATURE_ORG_ISOLATION      doc 12: multi-tenant org separation. OFF =
 *                               today's behavior (users without org
 *                               memberships are unscoped and see everything).
 *                               ON = deny-by-default: non-platform users
 *                               (everyone except role admin/developer) see
 *                               ONLY their orgs' patients/escalations/
 *                               protocols; users with no org assignment see
 *                               nothing until an admin assigns them. Flip
 *                               only after seed-organizations +
 *                               backfill-org-separation have run and the
 *                               admin Organizations tab shows no unassigned
 *                               users.
 * - FEATURE_PROTOCOL_EVENT_INSERTS doc 11 PR-4: deterministic event-driven
 *                               touchpoint inserts — a GDMT medication change
 *                               books a med_change_safety call at +7 days
 *                               (re-tagging a call already on day 6–8), and a
 *                               yellow-zone escalation books a next-day
 *                               recheck call (deduped against any call within
 *                               36h). GDMT classes configurable via
 *                               GDMT_SAFETY_CLASSES.
 * - FEATURE_CALL_VARIANT_MODULES doc 11 PR-3: touchpoint callVariant injects a
 *                               focus module (onboarding, fill_check,
 *                               teach_back, appointment_support, gdmt_check,
 *                               med_change_safety, recheck, graduation) plus
 *                               per-class GDMT medication probing into the
 *                               realtime voice prompt. Module wording (EN+ES)
 *                               pending Dr. Daniels sign-off (§5 item 4).
 * - FEATURE_PROTOCOL_SCHEDULING_V2 doc 11 PR-2: protocol touchpoints scheduled
 *                               on the patient-local calendar (call-rubric
 *                               timezone, default America/New_York), clamped
 *                               to the 9am–8pm calling window, with a ≤2
 *                               calls/patient/local-day ceiling enforced at
 *                               enrollment and again at executor runtime
 *                               (retries of the same contact exempt). Read
 *                               inline by packages/storage + packages/scheduler.
 * - FEATURE_APPOINTMENTS_CONTEXT appointments as the 5th protocol component: load
 *                               the patient's upcoming appointments, approved
 *                               scheduled appointments (incl. CM-entered home
 *                               visits) and scheduled_visit protocol anchors into
 *                               voice context, and render an UPCOMING
 *                               APPOINTMENTS block in the identity-gated bucket.
 *                               OFF = zero prompt diff; the only appointment
 *                               information Heather sees stays the discharge
 *                               paperwork's followUpsStructured.
 * - FEATURE_APPOINTMENT_LOOP    the follow-up appointment loop on HF calls:
 *                               advertises record_followup_appointment_status on
 *                               HF (not just ED) calls and, when NOTHING is on
 *                               the team's calendar, nudges Heather to ask
 *                               whether a follow-up is scheduled and record the
 *                               status (booked | needs_booking | barrier). A
 *                               needs_booking / barrier observation raises ONE
 *                               open care-team 'appointment' pending item (the
 *                               care team books it — Heather never books or tells
 *                               the patient to call and book themselves). Implies
 *                               FEATURE_APPOINTMENTS_CONTEXT for the calendar read
 *                               (the loader loads appointments when either flag is
 *                               on). OFF = zero prompt diff and no pending items.
 * - FEATURE_COORDINATOR_BOOKING autonomous coordinator/navigator booking. When a
 *                               patient has no follow-up scheduled, Heather probes
 *                               them for availability on the check-in call
 *                               (record_appointment_availability); after the call
 *                               a placement sweep dials the patient's coordinator
 *                               (patients.coordinator_phone) with the clinic-call
 *                               scheduler persona to book it, then writes the slot
 *                               as a scheduled_appointment and texts the patient
 *                               the confirmation. Reuses the clinic-call bridge
 *                               patterns; needs OPENAI_API_KEY + a voice client.
 *                               Builds on FEATURE_APPOINTMENT_LOOP. OFF = the tool
 *                               is dark, no requests are created, nothing dials.
 * - FEATURE_SDOH_CODE_CAPTURE    the SDOH code bank. After each reached voice call
 *                               (and each SMS conversation once it goes quiet) a
 *                               reasoning pass proposes ICD-10-CM Z-codes from the
 *                               closed catalog clinical/sdoh_code_catalog.v1.json,
 *                               each quoting the patient verbatim; a deterministic
 *                               cross-check applies clinical/sdoh_coding_rules.v1.json.
 *                               Survivors land as SUGGESTIONS on My Patients →
 *                               "SDOH code bank" with copy-paste documentation; a
 *                               named care-team member accepts or dismisses each
 *                               (packages/triage/src/sdoh-code-review.ts is the
 *                               single writer). Nothing touches a claim. Needs
 *                               migration 0112 + OPENAI_API_KEY. OFF = no runs
 *                               queued, no model calls, tab hidden.
 * - FEATURE_APPOINTMENT_FOLLOWUP the closed appointment loop. Every appointment on
 *                               the calendar gets one appointment_followups row
 *                               (packages/triage/src/appointment-followup.ts is
 *                               the single writer): confirmation text → day-before
 *                               reminder → morning-of reminder → "how did it go?"
 *                               → attended | missed | unconfirmed. Replies are
 *                               answered in context over SMS, an unanswered
 *                               attendance text is picked up by the next check-in
 *                               call (or one short capped call), and the care team
 *                               sees the whole loop on the dashboard with ONE
 *                               pending item at most per loop. Rides the
 *                               every-minute pass; respects opt-out + the outreach
 *                               hold. Supersedes the once-daily day-of reminder
 *                               (which stands down when this is on). OFF = no
 *                               rows armed, no texts, board hidden.
 * - FEATURE_CARE_LOOPS         close the loop: the loop planner, the loop worker
 *                               (every-minute pass), the patient agenda block, the
 *                               two care-loop tools, the daily receipt text and the
 *                               Discharge plan card. Also needs the per-org setting
 *                               care_loops_enabled:<orgId> (only the demo org).
 *                               Lane check: packages/storage/src/lib/care-loops-lane.ts
 *                               (isCareLoopsOrg / isCareLoopsLanePatient). The
 *                               wcm-pilot runtime refuses it. OFF = no loops
 *                               planned or worked, prompts/tools byte-identical.
 * - FEATURE_CALL_THINKING       what steered Heather on a call (2026-12-11): the
 *                               prompt she started with, every change to it, each
 *                               tool she ran with its answer and each system nudge,
 *                               stored per call (call_thinking_events, 0135) and
 *                               shown beside each of her lines in the transcript.
 *                               Listen-only. OFF = no listener, no row. The
 *                               wcm-pilot runtime refuses it.
 * - FEATURE_TESTER_REPLY_RETRY  /try page (2026-12-14): after a tester call ends,
 *                               "Try a different reply" on any of Heather's lines:
 *                               chips or a direction rewrite it from what she had
 *                               at that line (needs FEATURE_CALL_THINKING rows), or
 *                               the tester writes it. Never sent; saved as feedback
 *                               (tester_reply_retries, 0136). "Better" tries can be
 *                               tried on up to 3 coached re-calls (tester_calls
 *                               coached_from_call_id, 0137). OFF = routes 404 and
 *                               no coaching lookup on any call.
 * - FEATURE_LIVE_CALL_HINTS     live hints in the Patient summary card while a
 *                               call runs (2026-09-29): fixed-wording facts from
 *                               router events (identity, topics covered, alerts,
 *                               wrap-up) plus a model-written "right now" gist
 *                               every 2 patient turns (CALL_HINTS_GIST=false
 *                               turns the gist off). Listen-only, in memory,
 *                               nothing stored. OFF = no listener, card unchanged.
 * - FEATURE_CALL_TASK_CHECKLIST live task checklist on the patient profile
 *                               (2026-09-27): every action tool Heather calls on
 *                               a voice/web call becomes a row, green (done),
 *                               yellow (running or waiting on someone) or red
 *                               (failed, or failed and being retried). Alerts
 *                               stay yellow until notificationStatus says the
 *                               page/notice landed. Listen-only on the call's
 *                               LLMStreamRouter; table call_tasks (0114). OFF =
 *                               no listener, no row, no event, card hidden;
 *                               prompts/tools byte-identical either way.
 * - FEATURE_LIVE_CALL_SUPERVISION live supervision of third-party calls
 *                               (2026-11-08): speaker-labelled live transcript
 *                               with replay, truthful call status and an
 *                               authorized End Call on the patient profile;
 *                               one typed ask_care_manager tool with a durable
 *                               deadline and safe fallback; observed outcome,
 *                               next owner, acknowledgement and human closure.
 *                               Runs only for workflows that pass the
 *                               enablement gate (today: the synthetic demo; a
 *                               coordinator request is never supervised).
 *                               Tables 0125; sweep on the every-minute pass.
 *                               OFF = bridge tools, prompts and TwiML
 *                               byte-identical, no hub, routes 404, no sweep I/O.
 * - FEATURE_EHR_FHIR          EHR connections over FHIR R4: polling, ingest and
 *                               write-back (per-connection write_mode; writes only
 *                               to EHR_WRITE_ALLOWED_HOSTS). wcm-pilot refuses it.
 *                               OFF = no EHR reads or writes, admin tab hidden.
 * - FEATURE_PRIOR_AUTH         the prior_auth loop kind and the Da Vinci PAS client
 *                               (mock payer only; PRIOR_AUTH_ALLOWED_HOSTS).
 *                               wcm-pilot refuses it. OFF = no PA loops planned.
 * - FEATURE_ED_TRANSITIONS     registers the ED transitions data model dark.
 *                               Default OFF: the new preset stays hidden, new
 *                               tools are not advertised, routes 404, sweeps
 *                               no-op, and the tab stays hidden. In this PR no
 *                               product path reads the flag yet; only this flag
 *                               registry knows its name while migration 0105
 *                               and the storage/state seams land inert.
 * - FEATURE_WOUND_CARE_PROTOCOL the ED "Wound care" protocol variant (2026-09-27):
 *                               preset ed_wound_care, a next-morning call whose
 *                               wound check (medicines -> new or worse redness,
 *                               swelling, pain -> fever) is decided by a pure
 *                               evaluator over clinical/wound_first_contact_tree.v1.json,
 *                               with follow-up calls scheduled from the outcome.
 *                               Sites: config/wound-care-sites.json (demo only;
 *                               unsigned content allowed there only). Lane check:
 *                               packages/storage/src/lib/wound-care-lane.ts. The
 *                               wcm-pilot runtime refuses it. OFF = preset unseeded,
 *                               assignment refused, every prompt/tool byte-identical.
 * - FEATURE_ED_COMPREHENSION   the 2026-09-21 ED protocol revision: elicit the
 *                               patient's understanding BEFORE teaching, keep the
 *                               baseline answer as its own attempt row (migration
 *                               0107), carry unresolved gaps across the episode,
 *                               guarantee a next-day CALL (preset 8), then adapt
 *                               contact to symptoms/comprehension/medications.
 *                               A SEPARATE flag from FEATURE_ED_TRANSITIONS on
 *                               purpose: that one is on the wcm-pilot deny-list,
 *                               so anything hung off it can never run there.
 *                               OFF = no attempt rows, preset 8 unseeded, the
 *                               education language/conflict gates inert, every
 *                               existing prompt and schedule byte-identical.
 * - FEATURE_ED_KNOWLEDGE_BANK  Brock's structured ED knowledge bank (2026-09-22):
 *                               on an ED call/SMS, patient questions are answered
 *                               only from their discharge instructions → the bank →
 *                               the medication reference, every answer's source ids
 *                               are logged, unanswered questions become content
 *                               gaps, red flags are checked before any "is this
 *                               normal?", and assess_ed_symptom tiers a symptom
 *                               RED/YELLOW/GREEN. Allowed in wcm-pilot. OFF = the
 *                               existing approved-content path, prompts and tool
 *                               lists byte-identical.
 * - FEATURE_ED_TEACHBACK_V2    teach-back v2 (Brock call 2026-09-21/22): the in-ED
 *                               session assesses FIRST (open ask, per-topic 0–3
 *                               pre score), teaches only topics ≤2 in safety
 *                               order, re-asks (post score, one re-teach), and
 *                               at-home calls reinforce the top open gap once.
 *                               Scores live on teach_back_attempts (0111). A
 *                               post ≤1 on return precautions / medications
 *                               raises one YELLOW care-team task. English only.
 *                               Allowed in wcm-pilot. OFF = prompts, tools and
 *                               ledger writes byte-identical.
 * - FEATURE_ED_EPISODE_TRACKING the WCM ED episode record (Brock call, Wave 3):
 *                               the follow-up tracker on followup_requirements,
 *                               billing-READY activity fields on heather_actions
 *                               (recorded, never billed), and the adaptive-cadence
 *                               plan + closure note a human approves in one click
 *                               (ed_episode_closures, 0111). Pilot-allowed, and
 *                               independent of FEATURE_ED_TRANSITIONS (which the
 *                               wcm-pilot runtime refuses). OFF = no rows written.
 * - FEATURE_ED_CALL_PLAN      papers-first call plan (ED pilot program 2026-10-16,
 *                               WS-D): the condition is read from the papers, and
 *                               a checked plan (caseContext.callPlan) replaces the
 *                               keyed module on ED calls and texts, only for orgs in
 *                               ED_CALL_PLAN_ORG_SLUGS (default demo,clinical-studio).
 *                               OFF = the picker and keyed modules, byte-identical,
 *                               plus a deterministic papers-vs-pick warning on the
 *                               enrollment page. Go/no-go week of Oct 26 (O9).
 * - FEATURE_SYMPTOM_CHECK      "Heather asks before she alarms" (ED pilot program
 *                               2026-10-16, WS-E, sibling 2): for a chest pain
 *                               (every lane), breathing or heartbeat (non-ED
 *                               lanes) mention with no immediate-911 sign, Heather
 *                               asks a few fixed questions and the data tables in
 *                               clinical/symptom_checks.v1.json decide RED, YELLOW
 *                               or GREEN; unfinished checks escalate. Decided per
 *                               patient and conversation by isSymptomCheckActiveFor
 *                               (apps/api/src/lib/symptom-check/activation.ts),
 *                               only for orgs in SYMPTOM_CHECK_ORG_SLUGS (default
 *                               demo,clinical-studio). NOT on the wcm-pilot deny
 *                               list on purpose: WCM ED, Lenox Hill and CTP study
 *                               patients need Brock's sign-off first (it changes
 *                               the escalation pathway the IRB protocol describes).
 *                               OFF = byte-identical prompts, tools, pages, texts.
 * - FEATURE_JUDGE_AT_VOLUME    the CS6 judge scores REAL patient calls, not just
 *                               the heldout studio labels a clinician sat
 *                               through (migration 0109). Read-only: it reads
 *                               transcripts and writes verdicts to
 *                               judge_production_scores -- never a patient
 *                               record, never a message, never an escalation,
 *                               and never clinical_labels (a model verdict must
 *                               not be mistakable for a human one).
 *                               ON is NOT sufficient: the sweep also refuses to
 *                               run until the studio agreement report shows a
 *                               per-dimension kappa at or above
 *                               JUDGE_VOLUME_MIN_KAPPA (default 0.4), because
 *                               an unmeasured judge scoring hundreds of real
 *                               calls produces confident numbers that mean
 *                               nothing and are hard to retract.
 *                               OFF = no sweep, no rows, the dashboard reads
 *                               empty and the cron returns disabled:true.
 * - FEATURE_PATIENT_PHOTOS     a patient may text Heather a PHOTO (inbound MMS,
 *                               migration 0108). Two handlings and only two:
 *                               discharge paperwork is read with the existing
 *                               vision OCR; a photo of their BODY is stored,
 *                               acknowledged with a fixed string and routed to
 *                               a human -- never interpreted, never sent to a
 *                               model. Which one is decided from the patient's
 *                               own words, never from the pixels. OFF = media
 *                               fields are parsed only to stop the old 400 on a
 *                               caption-less photo; no row is written and no
 *                               image is fetched.
 * - FEATURE_DISCHARGE_PHOTOS   Heather reads the patient's discharge papers from
 *                               a texted photo (migration 0117). Needs
 *                               FEATURE_PATIENT_PHOTOS too. She asks once for a
 *                               photo when a question would be on the papers,
 *                               reads each page in the background (worker on
 *                               the every-minute pass + one in-process
 *                               interval), checks every fact against the page
 *                               words, the name on the papers and the chart,
 *                               then answers by text or on the live call as
 *                               "the paperwork you sent says". Facts live only
 *                               in discharge_photo_packets, labeled
 *                               patient-sent, never in the chart. Only orgs in
 *                               DISCHARGE_PHOTOS_ORG_SLUGS (default demo).
 *                               wcm-pilot refuses it. OFF = byte-identical.
 * - FEATURE_PATIENT_SUMMARY    After a reached call, Heather texts the patient a
 *                               short plain-language summary (what we talked
 *                               about, what to do next, watch out for, who to
 *                               contact), migration 0124. Built only from the
 *                               transcript and the patient's papers; every item
 *                               cites its turns and facts and is checked by code
 *                               (packages/triage/src/patient-summary/verify.ts).
 *                               Per-org mode `patient_summary_mode:<orgId>`:
 *                               review (default, a person approves each one in
 *                               "Visit summaries") or auto (only drafts with no
 *                               check code go out). Only orgs in
 *                               PATIENT_SUMMARY_ORG_SLUGS (default demo).
 *                               wcm-pilot refuses it (IRB amendment). OFF = no
 *                               row, no model call, byte-identical everything.
 * - FEATURE_BEST_TIME_SCHEDULING CC-15 scheduling application: the call-retry
 *                               ladder clamps to 8am-9pm patient-local and snaps
 *                               attempts 4-5 into the learned answer window.
 *                               Flip FEATURE_CALL_RUBRICS first so rubrics exist.
 * - FEATURE_MEDICINE_REFERENCE  Gather US FDA (openFDA) drug-label data for a
 *                               patient's medications at enrollment and cache it
 *                               (medicine_reference, 0074), so Heather can later
 *                               reference a drug's purpose/mechanism/safety from
 *                               an indexed row instead of a live API call. OFF =
 *                               no external fetch at enrollment; the cache stays
 *                               empty and nothing reads it. Set OPENFDA_API_KEY
 *                               (optional) to raise the openFDA rate limit.
 * - FEATURE_DISPOSITION_ROUTING Laura's units W4: recommend WHERE within the
 *                               severity band (site care map); recommendation
 *                               only, appended to the notice; zone + paging
 *                               unchanged. RED → 911 with no model call.
 * - FEATURE_VERIFICATION_CALLBACK Laura's units W5: after a one-tap disposition
 *                               confirm, wait the per-severity action window,
 *                               then Heather calls back to confirm it happened
 *                               (confirm_escalation_outcome tool). Exceptions
 *                               are the only thing that adds to the care-team
 *                               queue. Single state writer:
 *                               packages/triage/src/escalation-verification.ts.
 * - FEATURE_WEEKLY_EVIDENCE_EMAIL Laura's units W6: weekly de-identified
 *                               evidence pack e-mail per org (rollup only).
 * - FEATURE_WEEKLY_INVESTIGATOR_REPORT weekly investigator report
 *                               (2026-10-06): every Monday at 7:00 AM Eastern
 *                               each site's investigators (Admin -> Investigators)
 *                               get one e-mail about last week per org and patient
 *                               group: at a glance, one entry per patient spoken
 *                               with (tag from escalation rows, two-sentence AI
 *                               summary checked by rules) and patients not reached.
 *                               Sending is held unless
 *                               INVESTIGATOR_REPORT_EMAIL_BAA_CONFIRMED=true AND
 *                               INVESTIGATOR_EMAIL_ALLOWED_DOMAINS is set; held
 *                               reports are still built and previewable. Single
 *                               writer of run/delivery status:
 *                               apps/api/src/reporting/investigator-report-sender.ts.
 *                               Needs migration 0116. OFF = no pass runs, routes
 *                               404, tab hidden.
 * - FEATURE_CONSUMER_AGENT     Consumer Heather (2026-08-17 plan): the
 *                               direct-to-consumer "personal health agent" —
 *                               phone-first signup at /api/consumer, Gmail /
 *                               Calendar / Oura connections, agent goals
 *                               (find the referral → research → book → calendar)
 *                               and the SMS approval gate. OFF (default) =
 *                               every consumer route 503s, no consumer branch
 *                               in the SMS webhook, no orchestrator ticks; the
 *                               consumer_navigator_v1 protocol is inert. Pilot
 *                               orgs are never affected either way — consumer
 *                               sessions run a separate prompt module
 *                               (packages/models/src/consumer-system-prompt.ts)
 *                               with no care-team identity.
 * - FEATURE_VOICE_DEV_MODE      voice debugging: lets a developer enter a hidden
 *                               "developer mode" on a live/Test-Lab call by
 *                               speaking an exact override phrase. In that mode
 *                               Heather advertises a dev_inspect tool and answers
 *                               debugging questions with real, grounded data
 *                               (context sources, DB values, agenda, escalations)
 *                               for the CURRENT patient only. Two-factor by
 *                               design: OFF (default) = the phrase is inert, the
 *                               tool is never advertised, and dev_inspect refuses,
 *                               so a real patient can never trigger it or hear
 *                               internals. Enable ONLY in a test environment.
 * - FEATURE_CLINICAL_STUDIO     Clinical Studio: the in-app judge-training tab
 *                               in the Admin dashboard (scenario library →
 *                               one-tap test call → turn-by-turn review →
 *                               labels feed the judge pipeline). OFF (default)
 *                               = studio routes 404 and the tab is hidden.
 *                               Data is test-org only by construction; on only
 *                               where Royi enables it.
 * - FEATURE_BILLING_SIMULATION  Billing simulation: a fictional HF archetype
 *                               walked from discharge through the TCM window
 *                               into monthly navigation, with generated
 *                               documentation and evaluated codes, as a
 *                               care-team-visible dashboard section. Pure and
 *                               DB-free (lib/billing-simulation.ts). OFF
 *                               (default) = routes 404 and the tab is hidden.
 * - FEATURE_WOUND_PATHWAY_SIM   Wound pathway demo surfaces (routes and the
 *                               dashboard tab). Nothing on a patient call:
 *                               it gates no voice, SMS, scheduling or
 *                               escalation path, and today it gates nothing at
 *                               all — only the optional Wave 5 in-app routes.
 *                               The wound CLIs and the demo pack need no flag.
 *                               Default OFF. Disallowed in the pilot runtime.
 *
 * Not a FEATURE_* flag, listed here so it can be found:
 * - SECOND_READER_MODE          Jev second reader (TypeSafe System One): off |
 *                               shadow | live, default off. The mode reader
 *                               lives with the feature, like the safety audit:
 *                               packages/triage/src/second-reader.ts. Blocked
 *                               in wcm-pilot (no BAA/ZDR).
 *
 * CTP #3 execution waves (2026-08-22) — all default OFF, flipped per org by
 * Royi after the wave ships. One-line summaries; full paragraphs in
 * .env.example and docs/FLAGS.md:
 * - FEATURE_CLINICAL_STUDIO_SOLO  studio usable by a reviewer with no engineer
 *                               present; dials refuse numbers not in
 *                               STUDIO_ALLOWED_PHONES.
 * - DEMO_ALLOWED_PHONES         (inline VALUE, not a boolean flag) comma-
 *                               separated E.164 allowlist for outbound calls
 *                               and texts to patients in a DEMO organization.
 *                               Empty = every demo-org target refused, so a
 *                               seeded demo patient can never ring a real
 *                               person. Real orgs are unaffected. Value-parsed
 *                               in packages/storage/src/lib/
 *                               outbound-dial-target.ts.
 * - FEATURE_PROBE_SPECIFICS     dig under vague answers: fluids in ounces,
 *                               weight measurement quality, missed-dose
 *                               reason, supplies/discharge-confusion probes.
 * - FEATURE_MED_GUARDRAILS      clinician-reviewed HF medication guardrail
 *                               table (clinical/hf_medication_guardrails.yaml)
 *                               in the prompt.
 * - FEATURE_ESCALATION_REASONER post-call compound-signal pass; correlated
 *                               signals escalate one tier, rationale logged.
 * - FEATURE_ORANGE_TIER         on-call-MD tier between urgent and 911; inert
 *                               until the org's MD contact is configured.
 * - FEATURE_CARE_TEAM_DIGEST    daily digest email/PDF for the care team.
 * - FEATURE_REFILL_ROUTING      ran-out / never-picked-up missed doses raise a
 *                               prescriber refill request, one-tap approve.
 * - FEATURE_CALL_SCREENING_HANDLER  answer iPhone/carrier screening by name;
 *                               never voicemail-script a live person.
 * - FEATURE_CONTACT_CARD        vCard by MMS + enrollment QR so patients save
 *                               Heather's number.
 *
 * QR discharge onboarding (2026-09-27) — both default OFF, both refused in
 * wcm-pilot:
 * - FEATURE_QR_ONBOARDING       public /api/join behind /signup/quick (the
 *                               discharge-handout QR): recognize a number on
 *                               file, or save a new one as a pending patient.
 *                               OFF = 503.
 * - FEATURE_QR_ONBOARDING_SEND  also text the heads-up and schedule one
 *                               Heather call at +5 min, for every submission.
 * - QR_ONBOARDING_ORG_SLUG      (value) org the pending patient is attached
 *                               to; unset or unknown slug = no org (null).
 *
 * Tester workflow (2026-11-22), default OFF, refused in wcm-pilot:
 * - FEATURE_TESTER_WORKFLOW     public /api/tester behind /try: a no-login
 *                               tester plays one synthetic ED chest pain
 *                               patient through two Heather calls and gives
 *                               feedback. OFF = 404 on every /api/tester path.
 * - TESTER_INVITE_CODES         (value) comma-separated codes the /try link
 *                               must carry. Unset = nobody can start.
 * - TESTER_MAX_SESSIONS         (value) total sessions allowed (default 300).
 *
 * Value flags (string-valued, default unset = OFF):
 * - PILOT_ORG_SLUG              CC-2 pilot escalation routing. When set to an
 *                               org slug (e.g. "wcm-ctp", seeded by
 *                               scripts/seed-wcm-ctp-org.ts), patients enrolled
 *                               via POST /api/patients by org-UNSCOPED staff are
 *                               attached to that organization, which routes
 *                               their escalations to the org's tiered on-call
 *                               roster instead of the single global clinician.
 *                               Unset → enrollment behavior exactly as before.
 */

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

export type FeatureFlag =
    | 'FEATURE_BILLING'
    | 'FEATURE_B2C_SIGNUP'
    | 'FEATURE_FAMILY_ESCALATIONS'
    | 'FEATURE_CAREGIVER_ROUTING'
    | 'FEATURE_REASONING_JOBS'
    | 'FEATURE_DEV_PATIENT_TOOLS'
    | 'FEATURE_PILOT_MODE'
    | 'FEATURE_THIRD_PARTY_GATE'
    | 'FEATURE_CALL_TRANSFER'
    | 'FEATURE_NURSE_LIVE_CALLS'
    | 'FEATURE_MISSED_CALL_SMS'
    | 'FEATURE_APPT_CONFIRM'
    | 'FEATURE_APPOINTMENTS_CONTEXT'
    | 'FEATURE_APPOINTMENT_LOOP'
    | 'FEATURE_COORDINATOR_BOOKING'
    | 'FEATURE_APPOINTMENT_FOLLOWUP'
    | 'FEATURE_SDOH_CODE_CAPTURE'
    | 'FEATURE_CARE_LOOPS'
    | 'FEATURE_CALL_TASK_CHECKLIST'
    | 'FEATURE_LIVE_CALL_HINTS'
    | 'FEATURE_CALL_THINKING'
    | 'FEATURE_TESTER_REPLY_RETRY'
    | 'FEATURE_LIVE_CALL_SUPERVISION'
    | 'FEATURE_EHR_FHIR'
    | 'FEATURE_PRIOR_AUTH'
    | 'FEATURE_ED_TRANSITIONS'
    | 'FEATURE_WOUND_CARE_PROTOCOL'
    | 'FEATURE_ED_COMPREHENSION'
    | 'FEATURE_ED_KNOWLEDGE_BANK'
    | 'FEATURE_ED_TEACHBACK_V2'
    | 'FEATURE_ED_EPISODE_TRACKING'
    | 'FEATURE_ED_CALL_PLAN'
    | 'FEATURE_SYMPTOM_CHECK'
    | 'FEATURE_PATIENT_PHOTOS'
    | 'FEATURE_DISCHARGE_PHOTOS'
    | 'FEATURE_PATIENT_SUMMARY'
    | 'FEATURE_MEDICINE_REFERENCE'
    | 'FEATURE_CADENCE_AUTOPILOT'
    | 'FEATURE_CALL_RUBRICS'
    | 'FEATURE_BEST_TIME_SCHEDULING'
    | 'FEATURE_PROTOCOL_SCHEDULING_V2'
    | 'FEATURE_CALL_VARIANT_MODULES'
    | 'FEATURE_PROTOCOL_EVENT_INSERTS'
    | 'FEATURE_ORG_ISOLATION'
    | 'FEATURE_DISPOSITION_ROUTING'
    | 'FEATURE_VERIFICATION_CALLBACK'
    | 'FEATURE_WEEKLY_EVIDENCE_EMAIL'
    | 'FEATURE_WEEKLY_INVESTIGATOR_REPORT'
    | 'FEATURE_CONSUMER_AGENT'
    | 'FEATURE_VOICE_DEV_MODE'
    | 'FEATURE_CLINICAL_STUDIO'
    | 'FEATURE_JUDGE_AT_VOLUME'
    | 'FEATURE_CLINICAL_STUDIO_SOLO'
    | 'FEATURE_BILLING_SIMULATION'
    | 'FEATURE_WOUND_PATHWAY_SIM'
    | 'FEATURE_PROBE_SPECIFICS'
    | 'FEATURE_MED_GUARDRAILS'
    | 'FEATURE_ESCALATION_REASONER'
    | 'FEATURE_ORANGE_TIER'
    | 'FEATURE_CARE_TEAM_DIGEST'
    | 'FEATURE_REFILL_ROUTING'
    | 'FEATURE_CALL_SCREENING_HANDLER'
    | 'FEATURE_CONTACT_CARD'
    | 'FEATURE_QR_ONBOARDING'
    | 'FEATURE_QR_ONBOARDING_SEND'
    | 'FEATURE_TESTER_WORKFLOW';

/** IRB study posture — see flag doc above. */
export function isPilotMode(): boolean {
    return isFeatureEnabled('FEATURE_PILOT_MODE');
}

/**
 * PILOT_ORG_SLUG — see the flag doc above. Returns the trimmed slug, or null
 * when unset/blank (OFF: enrollment org-stamping behaves exactly as before).
 */
export function getPilotOrgSlug(): string | null {
    const raw = process.env.PILOT_ORG_SLUG?.trim();
    return raw ? raw : null;
}

export function isFeatureEnabled(flag: FeatureFlag): boolean {
    const raw = process.env[flag];
    if (!raw) return false;
    return TRUE_VALUES.has(raw.trim().toLowerCase());
}

/**
 * ED_DISCHARGE_PROTOCOL_ENABLED: conditionRoute 'general' patients run the ED
 * discharge protocol. Not a FEATURE_* name, so it gets its own reader with the
 * same semantics as isFeatureEnabled (trim, lowercase, accepts 1/true/yes/on).
 * Until 2026-09-28 every call site compared `=== 'true'` exactly, so " true" or
 * "TRUE" silently meant OFF. Production's value is exactly "true", so behavior
 * there is unchanged. The ONE reader: resolveVoiceProtocol, isEdPatientRecord
 * and the dev prompt preview all go through it.
 */
export function isEdDischargeProtocolEnabled(): boolean {
    const raw = process.env.ED_DISCHARGE_PROTOCOL_ENABLED;
    if (!raw) return false;
    return TRUE_VALUES.has(raw.trim().toLowerCase());
}

/** Snapshot of all flags — handy for /health-style debugging and logs. */
export function featureFlagSnapshot(): Record<FeatureFlag, boolean> {
    return {
        FEATURE_BILLING: isFeatureEnabled('FEATURE_BILLING'),
        FEATURE_B2C_SIGNUP: isFeatureEnabled('FEATURE_B2C_SIGNUP'),
        FEATURE_FAMILY_ESCALATIONS: isFeatureEnabled('FEATURE_FAMILY_ESCALATIONS'),
        FEATURE_CAREGIVER_ROUTING: isFeatureEnabled('FEATURE_CAREGIVER_ROUTING'),
        FEATURE_REASONING_JOBS: isFeatureEnabled('FEATURE_REASONING_JOBS'),
        FEATURE_DEV_PATIENT_TOOLS: isFeatureEnabled('FEATURE_DEV_PATIENT_TOOLS'),
        FEATURE_PILOT_MODE: isFeatureEnabled('FEATURE_PILOT_MODE'),
        FEATURE_THIRD_PARTY_GATE: isFeatureEnabled('FEATURE_THIRD_PARTY_GATE'),
        FEATURE_CALL_TRANSFER: isFeatureEnabled('FEATURE_CALL_TRANSFER'),
        FEATURE_NURSE_LIVE_CALLS: isFeatureEnabled('FEATURE_NURSE_LIVE_CALLS'),
        FEATURE_MISSED_CALL_SMS: isFeatureEnabled('FEATURE_MISSED_CALL_SMS'),
        FEATURE_APPT_CONFIRM: isFeatureEnabled('FEATURE_APPT_CONFIRM'),
        FEATURE_APPOINTMENTS_CONTEXT: isFeatureEnabled('FEATURE_APPOINTMENTS_CONTEXT'),
        FEATURE_APPOINTMENT_LOOP: isFeatureEnabled('FEATURE_APPOINTMENT_LOOP'),
        FEATURE_COORDINATOR_BOOKING: isFeatureEnabled('FEATURE_COORDINATOR_BOOKING'),
        FEATURE_APPOINTMENT_FOLLOWUP: isFeatureEnabled('FEATURE_APPOINTMENT_FOLLOWUP'),
        FEATURE_SDOH_CODE_CAPTURE: isFeatureEnabled('FEATURE_SDOH_CODE_CAPTURE'),
        FEATURE_CARE_LOOPS: isFeatureEnabled('FEATURE_CARE_LOOPS'),
        FEATURE_CALL_TASK_CHECKLIST: isFeatureEnabled('FEATURE_CALL_TASK_CHECKLIST'),
        FEATURE_LIVE_CALL_HINTS: isFeatureEnabled('FEATURE_LIVE_CALL_HINTS'),
        FEATURE_CALL_THINKING: isFeatureEnabled('FEATURE_CALL_THINKING'),
        FEATURE_TESTER_REPLY_RETRY: isFeatureEnabled('FEATURE_TESTER_REPLY_RETRY'),
        FEATURE_LIVE_CALL_SUPERVISION: isFeatureEnabled('FEATURE_LIVE_CALL_SUPERVISION'),
        FEATURE_EHR_FHIR: isFeatureEnabled('FEATURE_EHR_FHIR'),
        FEATURE_PRIOR_AUTH: isFeatureEnabled('FEATURE_PRIOR_AUTH'),
        FEATURE_ED_TRANSITIONS: isFeatureEnabled('FEATURE_ED_TRANSITIONS'),
        FEATURE_WOUND_CARE_PROTOCOL: isFeatureEnabled('FEATURE_WOUND_CARE_PROTOCOL'),
        FEATURE_ED_COMPREHENSION: isFeatureEnabled('FEATURE_ED_COMPREHENSION'),
        FEATURE_ED_KNOWLEDGE_BANK: isFeatureEnabled('FEATURE_ED_KNOWLEDGE_BANK'),
        FEATURE_ED_TEACHBACK_V2: isFeatureEnabled('FEATURE_ED_TEACHBACK_V2'),
        FEATURE_ED_EPISODE_TRACKING: isFeatureEnabled('FEATURE_ED_EPISODE_TRACKING'),
        FEATURE_ED_CALL_PLAN: isFeatureEnabled('FEATURE_ED_CALL_PLAN'),
        FEATURE_SYMPTOM_CHECK: isFeatureEnabled('FEATURE_SYMPTOM_CHECK'),
        FEATURE_PATIENT_PHOTOS: isFeatureEnabled('FEATURE_PATIENT_PHOTOS'),
        FEATURE_DISCHARGE_PHOTOS: isFeatureEnabled('FEATURE_DISCHARGE_PHOTOS'),
        FEATURE_PATIENT_SUMMARY: isFeatureEnabled('FEATURE_PATIENT_SUMMARY'),
        FEATURE_MEDICINE_REFERENCE: isFeatureEnabled('FEATURE_MEDICINE_REFERENCE'),
        FEATURE_CADENCE_AUTOPILOT: isFeatureEnabled('FEATURE_CADENCE_AUTOPILOT'),
        FEATURE_CALL_RUBRICS: isFeatureEnabled('FEATURE_CALL_RUBRICS'),
        FEATURE_BEST_TIME_SCHEDULING: isFeatureEnabled('FEATURE_BEST_TIME_SCHEDULING'),
        FEATURE_PROTOCOL_SCHEDULING_V2: isFeatureEnabled('FEATURE_PROTOCOL_SCHEDULING_V2'),
        FEATURE_CALL_VARIANT_MODULES: isFeatureEnabled('FEATURE_CALL_VARIANT_MODULES'),
        FEATURE_PROTOCOL_EVENT_INSERTS: isFeatureEnabled('FEATURE_PROTOCOL_EVENT_INSERTS'),
        FEATURE_ORG_ISOLATION: isFeatureEnabled('FEATURE_ORG_ISOLATION'),
        FEATURE_DISPOSITION_ROUTING: isFeatureEnabled('FEATURE_DISPOSITION_ROUTING'),
        FEATURE_VERIFICATION_CALLBACK: isFeatureEnabled('FEATURE_VERIFICATION_CALLBACK'),
        FEATURE_WEEKLY_EVIDENCE_EMAIL: isFeatureEnabled('FEATURE_WEEKLY_EVIDENCE_EMAIL'),
        FEATURE_WEEKLY_INVESTIGATOR_REPORT: isFeatureEnabled('FEATURE_WEEKLY_INVESTIGATOR_REPORT'),
        FEATURE_CONSUMER_AGENT: isFeatureEnabled('FEATURE_CONSUMER_AGENT'),
        FEATURE_VOICE_DEV_MODE: isFeatureEnabled('FEATURE_VOICE_DEV_MODE'),
        FEATURE_CLINICAL_STUDIO: isFeatureEnabled('FEATURE_CLINICAL_STUDIO'),
        FEATURE_JUDGE_AT_VOLUME: isFeatureEnabled('FEATURE_JUDGE_AT_VOLUME'),
        FEATURE_CLINICAL_STUDIO_SOLO: isFeatureEnabled('FEATURE_CLINICAL_STUDIO_SOLO'),
        FEATURE_BILLING_SIMULATION: isFeatureEnabled('FEATURE_BILLING_SIMULATION'),
        FEATURE_WOUND_PATHWAY_SIM: isFeatureEnabled('FEATURE_WOUND_PATHWAY_SIM'),
        FEATURE_PROBE_SPECIFICS: isFeatureEnabled('FEATURE_PROBE_SPECIFICS'),
        FEATURE_MED_GUARDRAILS: isFeatureEnabled('FEATURE_MED_GUARDRAILS'),
        FEATURE_ESCALATION_REASONER: isFeatureEnabled('FEATURE_ESCALATION_REASONER'),
        FEATURE_ORANGE_TIER: isFeatureEnabled('FEATURE_ORANGE_TIER'),
        FEATURE_CARE_TEAM_DIGEST: isFeatureEnabled('FEATURE_CARE_TEAM_DIGEST'),
        FEATURE_REFILL_ROUTING: isFeatureEnabled('FEATURE_REFILL_ROUTING'),
        FEATURE_CALL_SCREENING_HANDLER: isFeatureEnabled('FEATURE_CALL_SCREENING_HANDLER'),
        FEATURE_CONTACT_CARD: isFeatureEnabled('FEATURE_CONTACT_CARD'),
        FEATURE_QR_ONBOARDING: isFeatureEnabled('FEATURE_QR_ONBOARDING'),
        FEATURE_QR_ONBOARDING_SEND: isFeatureEnabled('FEATURE_QR_ONBOARDING_SEND'),
        FEATURE_TESTER_WORKFLOW: isFeatureEnabled('FEATURE_TESTER_WORKFLOW'),
    };
}

/**
 * CTP #3 wave flags on /health, next to voiceDevMode: `curl /health` answers
 * "which of the Aug-22 wave switches actually reach this process?" without
 * dumping every legacy flag into the payload.
 */
export function ctpWaveFlagSnapshot(): Record<string, boolean> {
    const flags: FeatureFlag[] = [
        'FEATURE_CLINICAL_STUDIO_SOLO',
        'FEATURE_PROBE_SPECIFICS',
        'FEATURE_MED_GUARDRAILS',
        'FEATURE_ESCALATION_REASONER',
        'FEATURE_ORANGE_TIER',
        'FEATURE_CARE_TEAM_DIGEST',
        'FEATURE_REFILL_ROUTING',
        'FEATURE_CALL_SCREENING_HANDLER',
        'FEATURE_CONTACT_CARD',
    ];
    return Object.fromEntries(flags.map((flag) => [flag, isFeatureEnabled(flag)]));
}
