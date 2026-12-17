# Heather on WCM AWS: settings sheet

Names only. Values go in WCM's secret storage and are given to the containers when they run. Never pass them as build arguments.

Source: a local run of both images built from `Dockerfile.wcm` (release `wcm-local-test`, commit `ff4acbf`, Dec 10, 2026) against an empty PostgreSQL 17 database. Every line below was seen in that run.

## Already set inside the image

`NODE_ENV=production`, `PORT=3000`, `MEDCOMM_RUNTIME_PROFILE=wcm-pilot`, and in the runtime image `LOCAL_EMBEDDING_MODEL_DIR=/app/search-model` (the search model is read from disk, never downloaded). Do not override them.

## Migration image

| Setting | Notes |
| --- | --- |
| `DATABASE_URL` | The only setting the migration reads. Same encrypted form as the runtime (see [Database encryption](#database-encryption-rds)). Run it before every new runtime version; it must exit 0. Running it twice is safe. |

## Migration image: first-time setup

A second command in the same image: `node dist/wcm-setup.js`. Run it after the migration, on the first deploy and again on any later one (it only adds what is missing). It creates the WCM organization, the four ED study protocols and the first admin account. It never creates patients and never changes an existing account.

| Setting | Notes |
| --- | --- |
| `DATABASE_URL` | Same as the migration |
| `WCM_SETUP_ADMIN_EMAIL` | Required. The first admin's sign-in e-mail |
| `WCM_SETUP_ADMIN_PASSWORD` | Secret. Needed only until that account exists; later runs work without it. At least 12 characters. Remove it from the task after the first run. |
| `WCM_SETUP_ADMIN_NAME` | Optional. Defaults to "WCM Administrator" |

It exits 1 with one `wcm-setup: FAILED.` line if a setting is missing or the password is too weak, before writing anything. It prints a `WARNING` while the WCM ED alert list is empty: nobody is paged for an ED alert until a clinician's number is added in the Admin console.

## Runtime image: required

If any of these is missing, the service exits at startup with one log line per missing setting (`Invalid wcm-pilot runtime configuration: ...`).

| Setting | What it is |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string, in the encrypted form below |
| `BASE_URL` | The service's public `https://` address |
| `OPENAI_API_KEY` | AI key (live calls, speech to text, reading discharge papers) |
| `ANTHROPIC_API_KEY` | AI key for text tasks on Anthropic |
| `ANTHROPIC_MODEL` | Anthropic model name |
| `TWILIO_ACCOUNT_SID` | Twilio account. Not needed with `TELEPHONY=off`. |
| `TWILIO_AUTH_TOKEN` | Twilio token. Not needed with `TELEPHONY=off`. |
| `TWILIO_PHONE_FROM` | Pilot phone number. Not needed with `TELEPHONY=off`. |
| `JWT_SECRET` | Signs staff sign-in tokens |
| `COOKIE_SIGNING_SECRET` | Signs cookies |
| `FEATURE_PILOT_MODE` | Must be `true` |
| `ENABLE_CALL_RECORDING` | Must be `true` |
| `ENABLE_VOICE_STREAMING` | Must be `true` |
| `ENABLE_BACKGROUND_SCHEDULER` | Must be `true` |
| `PILOT_ORG_SLUG` | Set to `wcm`. The service starts without it, but then a patient enrolled by an admin gets no organization and no ED protocol (seen in the Dec 10 test). |

## Runtime image: optional

| Setting | What it does when unset |
| --- | --- |
| `OPENAI_API_BASE_URL` | AI traffic goes to `https://api.openai.com/v1` |
| `ANTHROPIC_BASE_URL` | Anthropic traffic goes to Anthropic directly |
| `TEXT_LLM_PROVIDER` | `openai`. Leave unset until an Anthropic BAA is signed. |
| `TELEPHONY` | `on`. Set to `off` for Phase I: no calls or texts, and no Twilio settings needed. Any other value stops the service at startup. See [DECISIONS.md](DECISIONS.md). |
| `RESEND_API_KEY`, `EMAIL_FROM` | No e-mail is sent. The log shows one warning at startup: `Failed to initialize email client`. |

## Database encryption (RDS)

Both images carry the Amazon RDS certificate bundle at `/app/certs/rds-global-bundle.pem`. Write `DATABASE_URL` like this (same for the migration, the setup command and the runtime):

```
postgresql://USER:PASSWORD@HOST:5432/DATABASE?sslmode=verify-full&sslrootcert=/app/certs/rds-global-bundle.pem
```

- `verify-full` encrypts the connection and checks both the certificate and the host name. No code change is needed: the database driver reads these two settings from the address.
- Tested Dec 10 against a PostgreSQL that refuses unencrypted connections: with the right certificate the migration, the setup command and the runtime all worked (every app connection encrypted). With the wrong certificate authority, or a host name the certificate does not name, each refuses to connect and logs one clear line (`unable to verify the first certificate`, `Hostname/IP does not match certificate's altnames`); the runtime stays up, reports `/ready` 503, and does not run out of memory.
- Without `sslmode` the connection is not encrypted. Set the RDS parameter `rds.force_ssl=1` so the database itself refuses that.

**Connections:** each runtime task opens at most 20 (it keeps 2 open). The migration and the setup command each use a few for a moment. During a rolling deploy two tasks overlap, so plan for about 45 at peak. RDS's default limit grows with memory: about 80 to 110 on a 1 GB instance (`db.t4g.micro`), about 200 on 2 GB, about 400 on 4 GB. Any of these is enough for one runtime task; a 1 GB instance leaves the least room for admin tools.

## Must stay unset

The service refuses to start if any of these is set: `VOICE_IDENTITY_GATE_DISABLED`, `TYPESAFE_API_KEY`, `SECOND_READER_MODE` (other than `off`), `POSTHOG_API_KEY`, `LANGCHAIN_API_KEY`, `LANGSMITH_API_KEY`, `LANGCHAIN_TRACING_V2`, `CARTESIA_API_KEY`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, and the non-pilot product switches named in the startup error.

## What the test run showed

- **First-time setup (Dec 10, migration image built from team-63 with package K):** on an empty database the migration, then `node dist/wcm-setup.js` made 8 changes; a second run (without the password) changed nothing; with no settings it exited 1. The setup admin signed in to the app and enrolled a made-up ED patient, who got the WCM organization and the `ed_discharge_3day` protocol with its scheduled steps.

- **Health checks:** `/health` and `/ready` answered 200. `/health` reported the release version and commit given at build time. The Docker health check reported "healthy".
- **Dashboard:** served by the same container on port 3000. `/` redirects to `/login`.
- **Expected warnings:** three `Studio profiles file not found` lines (a test-only feature not shipped in this image) and the e-mail warning above. Nothing else was logged at warning or error level, and the every-minute scheduler pass ran clean.
- **AI keys are needed for the discharge paper:** with placeholder keys, uploading a discharge paper still saves it, but the AI reading step fails and a simpler fallback reading is used. That reading put the follow-up and return-precaution lines under medicines.
- **Outside host contacted:** `api.openai.com`, when the discharge paper was read. Full list, and a run with no internet: [OUTSIDE_HOSTS.md](OUTSIDE_HOSTS.md).

## Still open (not settings, but needed before go-live)

- **AI keys:** still required at startup (Twilio keys are not, with `TELEPHONY=off`).
