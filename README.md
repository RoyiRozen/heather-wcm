# Heather (MedComm) — WCM pilot build

This repository holds only what is needed to build MedComm's Heather service for
the Weill Cornell Medicine pilot: the API server, the clinician dashboard, the
shared packages, the clinical data tables, and the database migrations.

It changes only when MedComm copies a new release into it. Jenkins builds
whatever is on `main`.

## 1. Build

Use **`Dockerfile.wcm`** (Docker with BuildKit; Node 20 is pulled by the
Dockerfile). It has two targets, built from the same commit:

| Target      | What it is                                                         | Starts with                                  |
| ----------- | ------------------------------------------------------------------ | -------------------------------------------- |
| `migration` | One-shot job that updates the database schema, then exits. Also holds the first-time setup command (section 2). | `node dist/packages/storage/src/migrate.js`  |
| `runtime`   | The long-running service: API, dashboard, scheduler, WebSockets.    | `node dist/apps/api/src/runtime.js`          |

Pass three build arguments (none of them secret):

- `BUILD_SHA`: the full commit SHA
- `BUILD_TIME`: UTC ISO-8601 build time
- `RELEASE_VERSION`: a release name, for example `wcm-pilot-001`

```sh
docker build -f Dockerfile.wcm --target migration \
  --build-arg BUILD_SHA=$GIT_COMMIT \
  --build-arg BUILD_TIME=$(date -u +%Y-%m-%dT%H:%M:%SZ) \
  --build-arg RELEASE_VERSION=wcm-pilot-001 \
  -t medcomm-wcm-migration:wcm-pilot-001 .

docker build -f Dockerfile.wcm --target runtime \
  --build-arg BUILD_SHA=$GIT_COMMIT \
  --build-arg BUILD_TIME=$(date -u +%Y-%m-%dT%H:%M:%SZ) \
  --build-arg RELEASE_VERSION=wcm-pilot-001 \
  -t medcomm-wcm-runtime:wcm-pilot-001 .
```

Never pass secrets as build arguments. Secrets are given to the containers at run
time (section 3).

## 2. Release order: update the database first

For every new version:

1. Build both images from the same commit with the same build arguments.
2. Run the **`migration`** image once. It needs only `DATABASE_URL`. It must exit
   with code 0. **If it fails, stop: do not start or update the service.**
3. Run the first-time setup with the same image: `node dist/wcm-setup.js`
   (settings in section 3). On an empty database it creates the WCM
   organization, the four ED study protocols and the first admin account.
   On later releases it changes nothing, so it is safe to run every time. It
   never creates patients and never changes an existing account. It prints a
   warning while the WCM ED alert list is empty.
4. Start or update the **`runtime`** image with the settings in section 3.
5. Check that `/health` reports the expected `RELEASE_VERSION` and `BUILD_SHA`
   before patient traffic is let in.

Migrations only add (new tables and columns); the service never runs them on
startup. Rolling back means running the previous runtime image; the database
is never rolled back by reversing migrations.

## 3. Settings (names only)

Values are stored in WCM's secret storage and given to the containers at run
time. The image already sets `NODE_ENV=production`, `PORT=3000` and
`MEDCOMM_RUNTIME_PROFILE=wcm-pilot`. In this profile the service checks its
settings at startup and refuses to start if a required one is missing or a
forbidden one is set; the log line names the setting.

**Database address (all three jobs).** Use an encrypted, checked connection.
Both images carry the Amazon RDS certificate bundle:

```
postgresql://USER:PASSWORD@HOST:5432/DATABASE?sslmode=verify-full&sslrootcert=/app/certs/rds-global-bundle.pem
```

A wrong certificate or host name is refused with one clear log line, and the
runtime answers `/ready` 503. Set `rds.force_ssl=1` on the database too.

**Migration job**

- `DATABASE_URL`

**First-time setup** (`node dist/wcm-setup.js`, same image)

| Name                       | What it is                                                                                   |
| -------------------------- | -------------------------------------------------------------------------------------------- |
| `DATABASE_URL`             | Same as the migration                                                                        |
| `WCM_SETUP_ADMIN_EMAIL`    | The first admin's sign-in e-mail                                                             |
| `WCM_SETUP_ADMIN_PASSWORD` | Secret. Needed only until that account exists (at least 12 characters); remove it afterwards |
| `WCM_SETUP_ADMIN_NAME`     | Optional display name                                                                        |

**Service: required**

| Name                          | What it is                                                                 |
| ----------------------------- | -------------------------------------------------------------------------- |
| `DATABASE_URL`                | PostgreSQL connection string, in the encrypted form above                  |
| `BASE_URL`                    | The service's public `https://` address (Twilio calls back to it)          |
| `OPENAI_API_KEY`              | AI key for live calls, speech to text and text tasks                       |
| `ANTHROPIC_API_KEY`           | AI key for text tasks on Anthropic (only used if switched on, see below)   |
| `ANTHROPIC_MODEL`             | Anthropic model name                                                        |
| `TWILIO_ACCOUNT_SID`          | Twilio account (not needed with `TELEPHONY=off`)                           |
| `TWILIO_AUTH_TOKEN`           | Twilio auth token, also checks every Twilio callback's signature (not needed with `TELEPHONY=off`) |
| `TWILIO_PHONE_FROM`           | The pilot phone number (not needed with `TELEPHONY=off`)                   |
| `JWT_SECRET`                  | Signs staff sign-in tokens                                                 |
| `COOKIE_SIGNING_SECRET`       | Signs cookies                                                              |
| `FEATURE_PILOT_MODE`          | Must be `true`                                                             |
| `ENABLE_CALL_RECORDING`       | Must be `true`                                                             |
| `ENABLE_VOICE_STREAMING`      | Must be `true`                                                             |
| `ENABLE_BACKGROUND_SCHEDULER` | Must be `true` (scheduled calls and texts run inside the service)          |
| `PILOT_ORG_SLUG`              | `wcm`. The service starts without it, but then a patient enrolled by an admin gets no organization and no ED protocol |

**Service: optional**

| Name                  | What it is                                                                          |
| --------------------- | ----------------------------------------------------------------------------------- |
| `OPENAI_API_BASE_URL` | Send OpenAI traffic through a gateway instead of `https://api.openai.com/v1`         |
| `ANTHROPIC_BASE_URL`  | Same for Anthropic; must be `https://`                                               |
| `TEXT_LLM_PROVIDER`   | `openai` (default) or `anthropic`. Leave unset until an Anthropic BAA is signed.     |
| `TELEPHONY`           | `on` (default) or `off`. `off` = no calls or texts at all and no Twilio settings needed (Phase I). See `docs/wcm-aws/DECISIONS.md`. |

**Must stay unset or off** (the service refuses to start otherwise):
`VOICE_IDENTITY_GATE_DISABLED`, `TYPESAFE_API_KEY`, `SECOND_READER_MODE` (other
than `off`), `POSTHOG_API_KEY`, `LANGCHAIN_API_KEY`, `LANGSMITH_API_KEY`,
`LANGCHAIN_TRACING_V2`, `CARTESIA_API_KEY`, `UPSTASH_REDIS_REST_URL`,
`UPSTASH_REDIS_REST_TOKEN`, and the non-pilot product switches
(`FEATURE_BILLING`, `FEATURE_B2C_SIGNUP`, `FEATURE_CONSUMER_AGENT`,
`FEATURE_ED_TRANSITIONS`, `FEATURE_DISCHARGE_PHOTOS`, `FEATURE_PATIENT_SUMMARY`,
`FEATURE_TESTER_WORKFLOW`, and the others named in the startup error).

## 4. Health checks

The service listens on port **3000**.

| Address       | Use it for                                                                               |
| ------------- | ---------------------------------------------------------------------------------------- |
| `GET /health` | Liveness: the process is up. Also reports the release version and commit.             |
| `GET /ready`  | Load-balancer admission: returns 503 until the database can be reached.                 |

The runtime image also has a Docker `HEALTHCHECK` that calls `/health`.

## 5. Network notes

- The load balancer must allow WebSocket upgrades on `/ws/voice` (Twilio call
  audio) and `/ws/dashboard` (live updates for clinicians).
- Twilio must reach `BASE_URL` over HTTPS for call and text callbacks.
- The migration job needs database access only: no inbound traffic and no
  service secrets.
- Outbound, the running service needs only the database and `api.openai.com`
  (with `TELEPHONY=off`). The search model is inside the image; nothing is
  downloaded at run time. Full list: `docs/wcm-aws/OUTSIDE_HOSTS.md`.
- Building the images needs Docker Hub (the Node base image), `registry.npmjs.org`, `huggingface.co` and
  `truststore.pki.rds.amazonaws.com` (each download is checked against a pinned
  fingerprint).

## 6. More

- `docs/wcm-aws/SETTINGS_SHEET.md`: every setting, with what a test run showed
- `docs/wcm-aws/DECISIONS.md`: what `TELEPHONY=off` does, and the first-time setup choices
- `docs/wcm-aws/TWILIO_TEST_CALLS.md`: running the build locally with a real Twilio number for test calls
- `docs/wcm-aws/OUTSIDE_HOSTS.md`: every outside host, what for, and whether patient data goes there
