---
name: 053-fix-multi-prompt-turn-index
description: Port the tested session-global turn-index fix to v3.2.0 without recursive overflow changes.
steps:
  - phase: discovery
    steps:
      - "- [x] Inspect upstream v3.2.0 and the tested v2.2.0 patch"
      - "- [x] Read AGENTS.md and the planning skill"
  - phase: implementation
    steps:
      - "- [x] Port session-global capture, frontier filtering and queue deduplication"
      - "- [x] Adapt tests to the tsc build and v3 settings; update guidance"
  - phase: validation
    steps:
      - "- [ ] Run the baseline regression against unmodified v3.2.0"
      - "- [ ] Run npm run check and npm run typecheck with installed dependencies"
      - "- [ ] Test consecutive prompts and resumed sessions in live Pi"
      - "- [ ] Review results before opening an upstream PR"
---

# 053-fix-multi-prompt-turn-index

## Discovery
- [x] Inspect upstream v3.2.0 and the tested v2.2.0 patch
- [x] Read AGENTS.md and the planning skill

## Implementation
- [x] Port session-global capture, frontier filtering and queue deduplication
- [x] Adapt tests to the tsc build and v3 settings; update guidance

## Validation
- [ ] Run the baseline regression against unmodified v3.2.0
- [ ] Run npm run check and npm run typecheck with installed dependencies
- [ ] Test consecutive prompts and resumed sessions in live Pi
- [ ] Review results before opening an upstream PR

The live event index restarts for each agent invocation but the prune frontier uses the session-global assistant-message count. Normalize before comparing, without resetting the frontier or changing the persisted schema. Keep the v3.2.0 settings, serial/parallel summarization, release workflow and package version unchanged. The original v2.2.0 patch passed 32 automated tests and live same-process and resumed-session testing. Those results do not substitute for tests against this port. Full local validation is pending because the preparation environment cannot fetch GitHub or npm dependencies directly. No GitHub Actions or release tasks are authorized.
