/**
 * THE push policy for Claude sessions: one function decides which events may
 * reach Devon's phone. Every Claude push goes through ClaudeHub.pushAll(),
 * which asks `claudePushAllowed`; nothing else may send one.
 *
 * Push ONLY when Devon is needed:
 *   ask     a pending tool approval, question or plan awaiting his answer
 *   notify  a manager's explicit notify_devon (Needs-you card, urgent flag)
 *   fault   a session stopped by the billing guard, or one that could not start: it needs his action
 * Quiet by default (still visible as unread/Needs badges and notes in the UI):
 *   done    an ordinary turn / team batch finished
 *   reply   a manager's first words after he wrote to it
 *   error   a session stopped with an error or lost (limit hits included)
 * The quiet kinds push only for a user who turned on "Also notify when a chat
 * finishes" (Push.chatDonePref, default OFF).
 * Never pushed, whatever the kind: workers, agent jobs, handoff writers (guards
 * in ClaudeHub), auto-resume scheduling, worker reports to a manager.
 */
export type ClaudePushKind = 'ask' | 'notify' | 'fault' | 'done' | 'reply' | 'error';

const NEEDS_DEVON: readonly ClaudePushKind[] = ['ask', 'notify', 'fault'];

export function claudePushAllowed(kind: ClaudePushKind, chatDoneOptIn: boolean): boolean {
  return NEEDS_DEVON.includes(kind) || chatDoneOptIn;
}
