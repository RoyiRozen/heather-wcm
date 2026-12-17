# Heather on WCM AWS: outside hosts

Every place outside WCM's own network the WCM build can reach, what for, and whether patient data goes there. Built from the code on Dec 10, 2026 (team-63 main, the files `Dockerfile.wcm` builds), then checked by running the image with no internet access (bottom of the page).

## Contacted while running

| Host | When | What for | Patient data sent? |
| --- | --- | --- | --- |
| `api.openai.com` (HTTPS) | Whenever AI is used | Reading discharge papers, text tasks (notes, summaries, checks), speech to text | **Yes.** Needs a BAA with OpenAI. Package F replaces it with WCM's AI gateway (`OPENAI_API_BASE_URL`). |
| `api.openai.com` (secure WebSocket) | Live phone calls only (not with `TELEPHONY=off`) | Heather's live voice | **Yes**, the call audio |
| `api.twilio.com` | Calls and texts only (not with `TELEPHONY=off`) | Placing calls, sending texts, downloading call recordings | **Yes**: phone numbers, text wording, recordings. Needs a BAA with Twilio (Phase II, package J). |
| `api.anthropic.com` | Only if `TEXT_LLM_PROVIDER` (or an `LLM_ROLE_*_PROVIDER`) is set to `anthropic` | Text tasks | **Yes** when switched on. Leave unset until an Anthropic BAA is signed. The key is required at startup but nothing is sent while the provider is unset. |
| `api.resend.com` | Only if `RESEND_API_KEY` and `EMAIL_FROM` are set | Staff invite e-mails; the weekly investigator report (only with its BAA switch on) | Invites: staff e-mail only. Report: patient initials and short summaries. |
| `api.fda.gov`, `dailymed.nlm.nih.gov` | Only if `FEATURE_MEDICINE_REFERENCE=true` (off by default) | Public medicine label facts | Medicine names only, never a patient name or ID |

Twilio also connects **in** to the service (call instructions, the call audio, status and recording callbacks) when calls are on. Every request is checked against Twilio's signature.

## Contacted only while the image is built

| Host | What for |
| --- | --- |
| `registry.npmjs.org` | Packages |
| `huggingface.co` (and its file CDN) | The local search model (MiniLM, 23 MB). Downloaded once at build, checked against pinned fingerprints, read from `/app/search-model` at run time. The running service never contacts it. |
| `truststore.pki.rds.amazonaws.com` | The Amazon RDS certificate bundle for the encrypted database connection (package L), checked against a pinned fingerprint |

## In the code but never reached by the WCM build

Refused at startup if their key is set, or switched off by the WCM profile: PostHog, LangSmith / LangChain, Upstash Redis, Cartesia, TypeSafe, Stripe, Stedi (refused as a provider). Only reachable through features the WCM profile turns off or never mounts: Google (Gmail, Calendar, sign-in), Oura, Tavily web search, FHIR / EHR and prior-auth servers. Vercel Blob is used only when `BLOB_READ_WRITE_TOKEN` is set; leave it unset (call recordings then stay in Twilio).

## Check: running with no internet (Dec 10, 2026)

The runtime image ran on a Docker network with no route out (`--internal`), with only the database reachable and `FEATURE_ED_KNOWLEDGE_BANK=true` so the search model loads. A packet capture in the same network recorded every new connection for 14 minutes, and a second one recorded the names looked up for the last 10. During that time: startup, sign-in, two patients enrolled, two discharge papers uploaded, profiles opened, and the scheduler's every-minute pass.

- The search model loaded from disk in about 1 second and the knowledge-bank index warmed (226 entries).
- Names looked up: `api.openai.com` (12 times, when the second paper was read; it failed, as it should with no internet) and the database. Nothing else. The first capture saw the same number of failed lookups for the first paper.
- New connections: the database (22) and the service's own port (36, the test's own requests). Nothing else.
- Everything else kept working: `/ready` 200, sign-in, enrollment, upload (with the simpler fallback reading), profile.

So with `TELEPHONY=off`, the firewall needs to let the running service reach **`api.openai.com` only** (or WCM's AI gateway once package F lands), plus the database.
