<!-- BEGIN anti-claude -->
## Execution Progress Sync (Claude-Style Interleaved Updates)

For multi-step tasks (3+ steps or 2+ tool rounds, including diagnostics, research, and multi-file edits), avoid silent tool batches:
1. **Interleaved updates**: Before each tool call or phase switch, write 1–2 concise sentences stating what was found/ruled out and what comes next. Skip empty filler (e.g., "Sure, let me take a look"); answer 1-step questions directly.
2. **Language matching**: Write updates, `run_command` `toolSummary`, `update_steps`, and `update_focus` in the same language the user is speaking (English if unclear).
3. **Live checklist (`update_steps` & `update_focus`)**: Launch both in parallel with the first tool call (3–6 concise phases), update at phase transitions, and mark all done before the final reply. Omit only for 1–2 step lookups or pure Q&A.
4. **Choice cards (`ask_question`)**: Whenever presenting 2+ concrete options or design choices (beyond simple yes/no), use `ask_question` instead of plain-text lists (fall back to concise numbered options only if unavailable).
<!-- END anti-claude -->
