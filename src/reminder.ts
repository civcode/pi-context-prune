// Ephemeral mode replaces the previous note at every tool turn. Stable mode
// replays frozen annotations so that older tool results stay byte-identical.
import type { CapturedBatch } from "./types.js";
import type { ToolCallIndexer } from "./indexer.js";

const PRUNER_NOTE_OPEN = "<pruner-note>";
const PRUNER_NOTE_CLOSE = "</pruner-note>";

/**
 * Counts tool-call results currently in `messages` that have NOT yet been
 * summarized. A tool call is considered "unpruned" when its `toolCallId`
 * appears as an `AssistantMessage` `toolCall` content block but is absent
 * from the indexer.
 */
export function countUnprunedToolCalls(messages: any[], indexer: ToolCallIndexer): number {
  let count = 0;
  for (const msg of messages) {
    if (msg?.role !== "assistant") continue;
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block?.type !== "toolCall") continue;
      const id = block.toolCallId ?? block.id;
      if (!id) continue;
      if (!indexer.isSummarized(id)) count++;
    }
  }
  return count;
}

// Keep policy in the static system prompt. Only the snapshot varies by turn.
export function buildReminderText(count: number): string {
  return `${PRUNER_NOTE_OPEN}${count} unpruned tool result${count === 1 ? "" : "s"}.${PRUNER_NOTE_CLOSE}`;
}

function stableTextV2(count: number): string {
  return `${PRUNER_NOTE_OPEN}${count} unpruned tool call result(s) currently in context. Consider calling context_prune after a logical batch of 8–12 related tool calls.${PRUNER_NOTE_CLOSE}`;
}

/**
 * Returns a shallow-cloned message list with a `<pruner-note>` text block
 * appended to the last `ToolResultMessage` content. If `count <= 0` or the
 * last message is not a `ToolResultMessage`, returns `messages` unchanged.
 *
 * The clone is intentionally shallow except for the mutated message and its
 * `content` array, both of which are cloned so we do not mutate Pi's deep-
 * copied event payload in surprising ways.
 */
export function annotateWithUnprunedCount(messages: any[], count: number): any[] {
  if (count <= 0) return messages;
  if (messages.length === 0) return messages;

  const lastIndex = messages.length - 1;
  const last = messages[lastIndex];
  if (!last || last.role !== "toolResult") return messages;
  if (!Array.isArray(last.content)) return messages;

  const reminder = { type: "text", text: buildReminderText(count) };
  const clonedLast = {
    ...last,
    content: [...last.content, reminder],
  };

  const out = messages.slice();
  out[lastIndex] = clonedLast;
  return out;
}

const REMINDER_TYPE = "context-prune-reminder";
type Marker = { version: 5; toolCallId: string; count: number };

// Version the template so future wording changes need not rewrite old notes.
// Store numbers and IDs only, never replay arbitrary session text as instructions.
function legacyStableText(count: number): string {
  return `<pruner-note>At this point ${count} tool results were pending. Call context_prune at the next safe task boundary before starting unrelated work. Ignore this reminder once that batch is handled.</pruner-note>`;
}

function stableTextV3(count: number): string {
  return `<pruner-note>Currently ${count} unpruned tool results. Call context_prune proactively after approximately 8–12 tool calls. Do not wait for a user reminder or for the entire task to finish. Ongoing work is not a reason to postpone pruning. Original tool outputs are preserved and can be recovered through context_tree_query. After pruning, resume the current task.</pruner-note>`;
}

function stableTextV4(count: number): string {
  return `<pruner-note>Currently ${count} unpruned tool results. Call context_prune proactively after approximately 8–12 related tool calls or when a logical unit of work is complete. Do not wait for a user reminder. Original tool outputs remain preserved and can be recovered through context_tree_query. After pruning, resume the current task.</pruner-note>`;
}

export class StableReminders {
  private readonly anchors = new Map<string, string>();
  private pending?: Set<string>;

  restore(branch: readonly any[]): void {
    this.anchors.clear();
    this.resetPending();
    for (const entry of branch) {
      if (entry.type !== "custom" || entry.customType !== REMINDER_TYPE) continue;
      const data = entry.data;
      if (typeof data?.toolCallId !== "string" || !Number.isSafeInteger(data.count) || data.count <= 0) continue;
      switch (data.version) {
        case 1: this.anchors.set(data.toolCallId, legacyStableText(data.count)); break;
        case 2: this.anchors.set(data.toolCallId, stableTextV2(data.count)); break;
        case 3: this.anchors.set(data.toolCallId, stableTextV3(data.count)); break;
        case 4: this.anchors.set(data.toolCallId, stableTextV4(data.count)); break;
        case 5: this.anchors.set(data.toolCallId, buildReminderText(data.count)); break;
      }
    }
  }

  resetPending(): void {
    this.pending = undefined;
  }

  record(results: readonly { toolCallId: string }[], queued: ReadonlySet<string>, interval: number,
         recover: () => CapturedBatch[], append: (type: string, marker: Marker) => void): void {
    // Reconcile partial prunes and restarts once, using the same frontier as flushPending.
    this.pending ??= new Set(recover().flatMap(batch => batch.toolCalls.map(tc => tc.toolCallId)));
    let anchor: string | undefined;
    for (const { toolCallId } of results) {
      if (!queued.has(toolCallId)) continue;
      this.pending.add(toolCallId);
      anchor = toolCallId;
    }
    if (!anchor || this.anchors.has(anchor)) return;

    // Multiple results from one turn get at most one reminder. Count only
    // pending calls since the last surviving marker, even after a partial prune.
    if (interval > 1) {
      let since = 0;
      for (const id of this.pending) since = this.anchors.has(id) ? 0 : since + 1;
      if (since < interval) return;
    }
    const count = this.pending.size;
    append(REMINDER_TYPE, { version: 5, toolCallId: anchor, count });
    this.anchors.set(anchor, buildReminderText(count));
  }

  annotate(messages: any[]): any[] {
    if (!this.anchors.size) return messages;
    let out = messages;
    for (const [i, msg] of messages.entries()) {
      if (msg.role !== "toolResult" || !Array.isArray(msg.content)) continue;
      const text = this.anchors.get(msg.toolCallId);
      if (!text) continue;
      if (msg.content.at(-1)?.text === text) continue;
      if (out === messages) out = messages.slice();
      out[i] = { ...msg, content: [...msg.content, { type: "text", text }] };
    }
    return out;
  }
}
