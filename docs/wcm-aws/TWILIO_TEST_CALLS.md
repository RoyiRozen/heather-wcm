# Test calls with Twilio on the WCM build

How to run the WCM image on your own computer with a real Twilio number and have Heather call your phone. For testing only, with made-up patients.

Settings are given by name. Put their values in a local env file that is never committed, and never paste a key into a document, a chat or a ticket.

## What you need

- Docker Desktop, and the two images built from `Dockerfile.wcm` (`--target migration` and `--target runtime`)
- A database the migration and the setup command have already run on (`node dist/packages/storage/src/migrate.js`, then `node dist/wcm-setup.js`)
- A Twilio account with one voice-capable phone number
- Your own mobile phone
- A real `OPENAI_API_KEY` (Heather's voice runs on it; a placeholder key gives a silent call)
- A public `https://` address that reaches your computer (step 2)

**Twilio trial accounts:** they can only call numbers you have verified in the Twilio console, and every call starts with a short Twilio trial message ("press any key"). Verify your mobile number first, or use a paid account.

## 1. Collect the three Twilio values

In the Twilio console:

| Setting | Where to find it |
| --- | --- |
| `TWILIO_ACCOUNT_SID` | Account Info on the console home page (starts with `AC`) |
| `TWILIO_AUTH_TOKEN` | Account Info, next to the SID (click to reveal) |
| `TWILIO_PHONE_FROM` | Phone Numbers > Active numbers, written as `+1` and 10 digits |

## 2. Give Twilio a way to reach your computer

During a call Twilio calls back into the app: to fetch the call script, to stream the audio both ways (a websocket), and to report call status and recordings. It needs a public `https://` address. The WCM runtime also refuses to start with a `localhost` `BASE_URL`.

A Cloudflare quick tunnel is the simplest (no account needed; websockets work):

```
winget install Cloudflare.cloudflared
cloudflared tunnel --url http://localhost:3000
```

It prints an address like `https://some-words.trycloudflare.com`. Keep that window open for the whole test. The address changes every time you start the tunnel, so repeat step 3 each time.

## 3. Settings for the runtime

Start from the settings sheet (`docs/wcm-aws/SETTINGS_SHEET.md`). For test calls these change:

| Setting | Value for test calls |
| --- | --- |
| `TELEPHONY` | Leave unset, or `on`. `off` turns calls and texts off. |
| `BASE_URL` | The tunnel address from step 2, with no trailing slash |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_FROM` | From step 1 |
| `OPENAI_API_KEY` | A real key |
| `PILOT_ORG_SLUG` | `wcm` |

Everything else stays as on the sheet. In particular, `ENABLE_VOICE_STREAMING`, `ENABLE_CALL_RECORDING` and `ENABLE_BACKGROUND_SCHEDULER` stay `true`, and `VOICE_IDENTITY_GATE_DISABLED` stays unset.

**Why `BASE_URL` matters:** the app builds every address it gives Twilio from it (the call script, `wss://…/ws/voice` for the audio, the status and recording callbacks), and it checks each Twilio request's signature against it. A wrong or stale `BASE_URL` means the call rings and then fails, or Twilio's requests are refused with 403.

## 4. Start the app

Run the runtime on port 3000 (the dashboard on `localhost` always calls port 3000):

```
docker run -d --name heather-test -p 3000:3000 --env-file <your local env file> <runtime image>
```

Check that `http://localhost:3000/ready` answers 200 and that `https://<tunnel>/health` answers too (that proves Twilio can reach you).

You do not need to set any webhook on the Twilio number. Outbound calls carry their own addresses. Calls *to* the number are refused in the WCM build on purpose: the caller hears "This number is not accepting live calls yet" (patients do not call Heather in the pilot).

## 5. Make a test patient

Open the dashboard at `http://localhost:3000` (not the tunnel address) and sign in with the setup admin.

Enroll a made-up ED patient:

- **Phone:** your own mobile
- **First and last name, date of birth:** ones you will say on the phone. Heather confirms name and date of birth before she says anything about the patient, and two failed tries end the call.
- **Diagnosis:** one of the ED conditions (for example chest pain, normal workup)

**Enrolling schedules real calls and texts to that phone** (the ED journey, between 9 am and 9 pm). If you only want the calls you start by hand, pause that patient's protocol in Admin > Protocol controls after enrolling. Do not use "Stop all calls & texts" for this: it also stops the calls you start from the dashboard.

## 6. Place the call

On the patient's profile press **Call with Heather** (or **Start teach-back** for the in-ED session). Your phone rings within a few seconds. Answer, confirm the name and date of birth, and talk to Heather.

To hear an alert page on your own phone too, add your number to the WCM ED alert list in the Admin console first.

## If it does not work

| What you see | Likely cause |
| --- | --- |
| Call and Message are greyed out: "Calls and texts are off for this site." | `TELEPHONY=off` is set |
| The service exits at startup listing `TWILIO_*` settings | They are missing while the phone is on |
| The service exits: "BASE_URL must use https" / "must not point to localhost" | `BASE_URL` is not the tunnel address |
| "All calls and texts are stopped" when pressing Call | "Stop all calls & texts" is on in the Admin console |
| The phone rings, then a Twilio error message or silence | `BASE_URL` is stale (the tunnel restarted) or the tunnel is down; Twilio's debugger (Monitor > Logs > Errors) names the failing address |
| Twilio error 21219 / 21210 | Trial account: the number is not verified, or `TWILIO_PHONE_FROM` is not your Twilio number |
| Heather never speaks | `OPENAI_API_KEY` is a placeholder or has no Realtime access |
| The call ends right after the name check | The name or date of birth did not match the patient record |

## When you are done

Stop the tunnel and the container. Delete the local env file, or keep it outside every repository folder. The test patient and its recordings stay in that local database; drop the database when you no longer need it.
