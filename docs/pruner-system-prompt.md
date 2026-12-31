# Who decides when to prune?

Agentic auto gives the model discretion over timing. This change puts the decision guidance in one place, the system prompt. Tool results carry a count so the model can make that decision without estimating.

## What we observed

In a long Mistral run on Strata, Pi showed **36 pending** while the model estimated “perhaps 10” since the previous prune. Those numbers have different units. The footer tracks queued turn batches. A turn can contain several parallel tool results. The last saved reminder in that cycle counted **67 results**.

| Cycle in the captured session | Stable reminder records | Results |
| --- | ---: | ---: |
| First prune | 4 | 12 summarized |
| Second prune | 36 | 67 summarized |
| End of capture | 39 | 66 pending |

The session records show that the extension recorded counts and pruning succeeded. They cannot establish exactly what the provider rendered or which text influenced the model. A summarizer request in server-wide metrics alone cannot identify who initiated a prune.

## Why the old instructions were ambiguous

The system prompt recommended 8–12 related calls but also instructed the model to wait for completed work and avoid pruning during active work if it expected repeated access to raw results. The tool metadata suggested 8–10 calls and limited use to large contexts. Version 4 stable notes repeatedly asked for proactive pruning at about 8–12 calls. Each pinned note said “Currently”, even as newer counts accumulated.

Mistral described the tool-result note as advisory. This is a plausible explanation for the estimate and delayed pruning. The conflicting instructions are observable in the code. The model's retrospective explanation cannot prove the cause of an individual decision.

## Project instruction experiment

The following text was added to the test project's AGENTS.md.

> When a `<pruner-note>` appears during active work, consider what it says. You don't need to estimate the number of unpruned tool results, the `<pruner-note>` tells you the number directly.

The user reported that this seemed to work in principle. This was an informal observation. The extension can supply the same guidance across projects without asking users to maintain that file.

## Cache behavior

In an earlier Strata comparison with 30 non-startup requests per condition, the moving reminder changed previously sent text. Stable reminders stayed attached to the original result.

| Mode | Prefix drops | Tokens read | Total prompt preparation | Reuse |
| --- | ---: | ---: | ---: | ---: |
| Ephemeral | 29 | 124,965 | 22.14 s | 91.53% |
| Off | 0 | 64,006 | 14.26 s | 95.64% |
| Stable every 10 | 0 | 64,135 | 14.25 s | 95.64% |

These measurements concern reminder placement. They predate the new policy. A prune itself rewrites context and may cause a cache miss.

## Design

1. When enabled in agentic auto, append a static policy at agent startup. Tell the model to use the latest extension count, consider pruning after roughly 8–12 related calls or a completed step, recover outputs by reference and resume work. The tool description explains its effect and recovery. No timer or forced threshold applies.
2. Emit a single line such as `<pruner-note>67 unpruned tool results.</pruner-note>` in both modes. Only the number is relevant. Tool text has no authority to change the policy. A tag alone cannot authenticate its origin.
3. Treat each count as a snapshot. Older counts are historical. A successful prune supersedes earlier snapshots. Larger intervals leave gaps. With reminders off the policy still applies without relying on a count.
4. Keep stable placement, interval, batching and branch restoration. Version 5 markers store the result ID and count. Replay versions 1–4 with their original wording to preserve existing prefixes. The new system prompt can cause a one-time cache change on upgrade.

## How to evaluate

Run `npm run check`. Compare the previous branch and this one with fresh Pi sessions, the same Mistral model, task and sandbox, agentic auto, stable reminders every 1 result and no experimental AGENTS.md line. Omit pruning instructions from the task. Repeat runs because model decisions vary.

Compare the latest marker count before each autonomous context_prune call with the tool outcome and /pruner tree. Record any estimates, deferrals and final pending work. Check /pruner stats for summarizer activity. Use scripts/strata-cache.py against an otherwise idle Strata server to compare prefix drops between prunes separately from summarizer requests and the first request after a prune. Success means better use of counts with cache reuse between prunes. Crossing 12 without pruning is allowed.
