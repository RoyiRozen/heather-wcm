import {
  runWithLogContext,
  runWithVoiceCallContext,
  type LogContext,
} from '../../../../packages/common/src/logger';
import { streamingSessionRepository } from '../../../../packages/storage/src/repositories/streaming-session-repository';

export async function resolveVoiceCallLogContext(params: {
  sessionId?: string;
  callSid?: string;
}): Promise<LogContext> {
  if (params.sessionId) {
    return {
      channel: 'voice',
      sessionId: params.sessionId,
      ...(params.callSid ? { callSid: params.callSid } : {}),
    };
  }

  if (params.callSid) {
    const session = await streamingSessionRepository.findByCallSid(params.callSid);
    if (session) {
      return { channel: 'voice', sessionId: session.id, callSid: params.callSid };
    }
    return { channel: 'voice', callSid: params.callSid };
  }

  return { channel: 'voice' };
}

export async function withVoiceCallLogs<T>(
  params: { sessionId?: string; callSid?: string },
  fn: () => T | Promise<T>
): Promise<T> {
  const context = await resolveVoiceCallLogContext(params);
  return runWithLogContext(context, fn);
}

export { runWithVoiceCallContext };
