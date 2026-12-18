import { rspamdUrl } from './config';

export type TrainingKind = 'spam' | 'ham';

// Train a raw message through RSPAMD's local controller.
export async function trainMessage(kind: TrainingKind, raw: Buffer): Promise<void> {
  const response = await fetch(`${rspamdUrl()}/learn${kind}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'message/rfc822',
      // Explicit user reports should override the "already classified" guard.
      'Learn-Type': 'bulk'
    },
    body: new Uint8Array(raw),
    signal: AbortSignal.timeout(15000)
  });
  const text = await response.text();
  let reply: { success?: boolean; error?: string } = {};
  try {
    reply = JSON.parse(text) as { success?: boolean; error?: string };
  } catch {
    // Keep reply empty and use the HTTP result below.
  }
  // RSPAMD replies 204 when it skips learning (for example, too few tokens),
  // and 208 when this message was already learned in the same class. Neither
  // is a failure, so the message can still be moved.
  if (response.status === 204 || response.status === 208) return;
  if (!response.ok || reply.success !== true) {
    const detail = reply.error || text.slice(0, 200) || `HTTP ${response.status}`;
    throw new Error(`RSPAMD ${kind} training failed: ${detail}`);
  }
}
