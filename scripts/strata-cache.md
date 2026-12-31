# Monitor Strata prompt reuse during Pi sessions

Run this read-only Python 3.9+ tool from the checkout in a second terminal on the Pi host.
It does not load an extension, call the model or modify Pi settings.

```bash
python3 scripts/strata-cache.py --url http://127.0.0.1:8080
```

Use the Strata server address, without the OpenAI /v1 suffix. A full /metrics URL
also works. STRATA_URL sets the default. For authenticated metrics supply the
bearer token through STRATA_API_KEY in the process environment. Use HTTPS on a
remote server. The monitor asks for JSON. It requires totals.requests and a
newest-first requests array, and excludes everything completed before startup.

**Run a comparison**

1. Use one client, the same Mistral model and an otherwise idle server. Start the
   monitor before submitting the first prompt. Wait for "Monitoring".
2. With the pruner enabled in agentic-auto, run the same read-only task in
   separate fresh Pi sessions under reminders off, ephemeral and stable. Avoid
   real pruning during this comparison. Make at least 30 sequential tool calls.
3. Switch settings while idle and wait for the monitor label to change. It reads
   PI_CODING_AGENT_DIR/context-prune/settings.json (default ~/.pi/agent). Use
   --settings PATH for custom locations or --mode off, ephemeral or stable to
   pin a label. Labels describe settings at poll time, not the actual request.
4. Ctrl+C prints a summary by mode. A timestamped CSV is flushed after every
   request under ~/.local/state/pi-context-prune. Use --out PATH for a new file.
   Only metrics and labels are stored. No prompts, completions or auth headers.
5. Separately test autonomous pruning. The summarizer and the changed context
   after a prune can legitimately reduce reuse. Request sequence numbers are
   server completion counts, not tool-call numbers or reminder positions.

```bash
python3 scripts/strata-cache.py --compare ~/.local/state/pi-context-prune/strata-*.csv
python3 -B scripts/test-strata-cache.py -v
```

**Reading the output**

Reuse is reused / prompt_tokens. Read uses prompt_read when supplied, otherwise
prompt_tokens minus reused. Prep ms is prompt_ms. First s is first_engine_token_s
when available, including queue time. Missing values appear as dashes. The
summary excludes START, INCOMPLETE and NO_DATA. Reuse is weighted by prompt
tokens. Median and nearest-rank p95 use reported prompt times only.

- START marks the first sample, a setting change, restart or gap.
- ZERO means no prompt tokens reused. LOW means positive reuse below --low-pct
  (default 80). A large new tool output can reduce this percentage normally.
- PREFIX_DROP means the prompt did not shrink but fewer tokens were reused than
  the size of the preceding prompt. SHORTER means the prompt shrank.
- SLOW marks prompt processing of at least --slow-ms (default 2000).
- Repeated PREFIX_DROP with SLOW on ordinary tool turns is worth investigating.
  These signals alone cannot identify the cause. Check whether stable resembles
  off under similar workloads and whether ephemeral shows more stalls.
- Every server client is included. History gaps are reported, never synthesized.
  Reduce --interval from 1 second to 0.5 if the server completes many requests
  between polls. Stop and start a fresh run when changing models.
