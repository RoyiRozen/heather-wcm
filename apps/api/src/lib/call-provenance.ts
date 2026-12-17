/**
 * Per-call provenance (Nov 17, 2026, architecture review: "store model, prompt
 * hash, release and flag snapshot on every call; today none of it is
 * recorded"; blind spot #3: "an IRB study whose intervention changes daily
 * with no record is a protocol-deviation risk").
 *
 * One record per call, kept on `streaming_sessions.provenance` (0126):
 *  - release: the deployed git commit (Railway / Vercel set it);
 *  - runtime profile, pipeline, realtime model, voice, transcription model;
 *  - every DISTINCT prompt the call was sent (sha256 + length + what triggered
 *    it + when): the realtime prompt is rewritten during a call (identity,
 *    enrichment, phase), and each version is what the patient heard from then;
 *  - the tool set's sha256 and names;
 *  - the switches that shape prompts and behavior (FEATURE_*, ED_*, VOICE_* and
 *    a short list of others), with a hash of the whole snapshot.
 *
 * Never stored: prompt text, tool descriptions, patient data, or any setting
 * whose name looks like a secret, address or contact. Values are capped.
 *
 * Writes are fire-and-forget and never throw into the call: provenance is a
 * record, never a dependency. PROVENANCE_RECORDING=false turns it off.
 */
import { createHash } from 'node:crypto';
import { createLogger } from '../../../../packages/common/src/logger';

const logger = createLogger('call-provenance');

export function isCallProvenanceEnabled(): boolean {
  const v = process.env.PROVENANCE_RECORDING?.trim().toLowerCase();
  return !(v === 'false' || v === '0' || v === 'off');
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** The deployed commit, from whichever host set it. */
export function currentRelease(env: NodeJS.ProcessEnv = process.env): string | null {
  return (
    env.RAILWAY_GIT_COMMIT_SHA?.trim() ||
    env.VERCEL_GIT_COMMIT_SHA?.trim() ||
    env.GIT_COMMIT_SHA?.trim() ||
    env.SOURCE_VERSION?.trim() ||
    null
  );
}

/** Setting names that shape prompts or call behavior. */
const SNAPSHOT_NAME = /^(FEATURE_|ED_|VOICE_|SYMPTOM_CHECK|RUBRIC_|REALTIME_|OPENAI_REALTIME_)|^(PAPER_FACTS|ENROLLMENT_SCAN|HEATHER_ESCALATION_MODE|MEDCOMM_RUNTIME_PROFILE|PRIVATE_AUDIO_STORAGE|COVERAGE_HOURS)$/;
/** Never recorded, whatever the prefix: secrets, addresses, contacts. */
const NEVER_NAME = /KEY|SECRET|TOKEN|PASSWORD|PASS\b|URL|URI|HOST|PHONE|NUMBER|EMAIL|DSN|CREDENTIAL|ACCOUNT|SID\b|ALLOWED|RECIPIENT|SLUGS?$|ROSTER/i;
const MAX_VALUE_CHARS = 80;

/** The switch snapshot: sorted, capped, secret-free. */
export function settingsSnapshot(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of Object.keys(env).sort()) {
    if (!SNAPSHOT_NAME.test(name) || NEVER_NAME.test(name)) continue;
    const value = env[name];
    if (value === undefined || value === '') continue;
    out[name] = value.length > MAX_VALUE_CHARS ? `${value.slice(0, MAX_VALUE_CHARS)}…` : value;
  }
  return out;
}

export interface CallProvenance {
  v: 1;
  startedAt: string;
  release: string | null;
  runtimeProfile: string | null;
  channel: 'phone' | 'web';
  pipeline: string | null;
  model: string | null;
  voice: string | null;
  transcriptionModel: string | null;
  callVariant: string | null;
  voiceProtocol: string | null;
  /** Distinct prompts in the order first sent (capped). */
  prompts: Array<{ sha256: string; chars: number; trigger: string; at: string }>;
  promptsDropped: number;
  tools: { sha256: string; names: string[] } | null;
  settings: Record<string, string>;
  settingsSha256: string;
}

const MAX_PROMPTS = 25;

/** A call's provenance, built up in memory and persisted on each change. */
export class CallProvenanceRecorder {
  private readonly record: CallProvenance;
  private readonly seenPrompts = new Set<string>();
  private lastToolsSha: string | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly now: () => Date;

  constructor(
    private readonly sessionId: string,
    init: {
      channel: 'phone' | 'web';
      pipeline?: string | null;
      callVariant?: string | null;
      voiceProtocol?: string | null;
      identity?: { model?: string | null; voice?: string | null; transcriptionModel?: string | null } | null;
    },
    private readonly persist: (sessionId: string, record: Record<string, unknown>) => Promise<void>,
    env: NodeJS.ProcessEnv = process.env,
    now: () => Date = () => new Date()
  ) {
    this.now = now;
    const settings = settingsSnapshot(env);
    this.record = {
      v: 1,
      startedAt: now().toISOString(),
      release: currentRelease(env),
      runtimeProfile: env.MEDCOMM_RUNTIME_PROFILE?.trim() || null,
      channel: init.channel,
      pipeline: init.pipeline ?? null,
      model: init.identity?.model ?? null,
      voice: init.identity?.voice ?? null,
      transcriptionModel: init.identity?.transcriptionModel ?? null,
      callVariant: init.callVariant ?? null,
      voiceProtocol: init.voiceProtocol ?? null,
      prompts: [],
      promptsDropped: 0,
      tools: null,
      settings,
      settingsSha256: sha256(JSON.stringify(settings)),
    };
  }

  /** Note a session configuration. Persists only when something new was sent. */
  noteConfig(input: {
    trigger: string;
    instructions?: string | null;
    tools?: Array<{ name: string; description?: string; parameters?: unknown }> | null;
    callVariant?: string | null;
    voiceProtocol?: string | null;
  }): void {
    let changed = false;
    if (input.callVariant && input.callVariant !== this.record.callVariant) {
      this.record.callVariant = input.callVariant;
      changed = true;
    }
    if (input.voiceProtocol && input.voiceProtocol !== this.record.voiceProtocol) {
      this.record.voiceProtocol = input.voiceProtocol;
      changed = true;
    }
    if (input.instructions) {
      const hash = sha256(input.instructions);
      if (!this.seenPrompts.has(hash)) {
        this.seenPrompts.add(hash);
        if (this.record.prompts.length < MAX_PROMPTS) {
          this.record.prompts.push({
            sha256: hash,
            chars: input.instructions.length,
            trigger: input.trigger.slice(0, 60),
            at: this.now().toISOString(),
          });
        } else {
          this.record.promptsDropped += 1;
        }
        changed = true;
      }
    }
    if (input.tools) {
      const canonical = JSON.stringify(
        input.tools.map((t) => ({ name: t.name, description: t.description ?? '', parameters: t.parameters ?? null }))
      );
      const hash = sha256(canonical);
      if (hash !== this.lastToolsSha) {
        this.lastToolsSha = hash;
        this.record.tools = { sha256: hash, names: input.tools.map((t) => t.name).sort() };
        changed = true;
      }
    }
    if (changed) this.flush();
  }

  /** The current record (a copy), for tests and logs. */
  snapshot(): CallProvenance {
    return JSON.parse(JSON.stringify(this.record)) as CallProvenance;
  }

  /** Persist the current record; writes are serialized and never throw. */
  flush(): Promise<void> {
    if (!isCallProvenanceEnabled()) return Promise.resolve();
    const copy = this.snapshot() as unknown as Record<string, unknown>;
    this.writeChain = this.writeChain
      .then(() => this.persist(this.sessionId, copy))
      .catch((error) => {
        logger.warn('Could not save call provenance (the call is unaffected)', {
          sessionId: this.sessionId,
          error: error instanceof Error ? error.message : 'unknown error',
        });
      });
    return this.writeChain;
  }
}
