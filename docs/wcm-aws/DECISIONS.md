# Heather on WCM AWS: decisions

Choices made while building the packages, and what each one means in practice. Newest first.

## D. Phone off for Phase I (Dec 10, 2026, Purnjay)

**Setting:** `TELEPHONY=off` in the WCM runtime. It is read only when `MEDCOMM_RUNTIME_PROFILE=wcm-pilot`; Railway and Vercel ignore it. Any value other than `on`, `off` or unset stops the service at startup.

**Protocol steps: option B.** When a patient is enrolled with the phone off, their ED protocol is still attached, but every step (all of them are calls or texts) is saved as **skipped**, reason `telephony_off`. The plan shows on the patient profile and never runs. The other choice (A: enroll with no protocol at all) was not taken.

What this means:

- **Turning the phone on later does not bring old steps back.** Steps saved while the phone was off stay skipped. Patients enrolled after the switch get live steps. A patient enrolled during Phase I needs their protocol assigned again (or a journey restart) to get calls and texts.
- **Retries and re-runs are skipped too.** Any step created while the phone is off (a retry, a re-run, a step added by hand) is saved as skipped.
- **Nothing is sent.** Every call, text, recording and call change stops inside the Twilio clients before any network request. No Twilio connection is ever created, and the Twilio settings are not needed.
- **Dashboard.** Call, Message, Text, SMS, Start teach-back, Start Engagement, Trigger Next and Place call are greyed out with "Calls and texts are off for this site." If a request gets through anyway, the server answers 409 with the same sentence.
- **Alerts.** An escalation still appears on the dashboard, but **no text page goes to a clinician**: the page is recorded as not delivered (the alert card shows it). Who is told about a Phase I alert, and how, is package H (waits on Royi and Brock).
- **Incoming Twilio callbacks** are refused (no Twilio token to check their signature against).

## K. First-time setup (Dec 10, 2026, Purnjay)

- **First admin: a direct account**, created from `WCM_SETUP_ADMIN_EMAIL` and `WCM_SETUP_ADMIN_PASSWORD`. It is not an invite, because WCM mode turns sign-up off, so an invite could not be used until WCM single sign-on (G) exists.
- **Empty ED alert list: warn loudly, don't fail.** Setup finishes and prints a warning. The list is filled with real clinician numbers in the Admin console.
