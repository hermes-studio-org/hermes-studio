# ASR voice hotwords

Hotwords correct words the recogniser gets wrong. Agents may write them; writes change only
the ASR vocabulary, never history or processes.

```bash
"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" voice-hotwords list [--session <id>] [--effective]
"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" voice-hotwords add <词|词=权重>… [--file <path>] [--replace] [--dry-run]
"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" voice-hotwords remove <词>… [--file <path>] [--dry-run]
"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" voice-hotwords set <词|词=权重>… [--file <path>] [--dry-run]
```

- **Sources:** positional args, `--file <path>` (one word per line), or stdin. `@path` reads a
  file only if it exists; otherwise it is a literal word. Weight is `词=权重`: `1..5` or `50`
  (super-hotword), default `4`; max 60 chars per word. Duplicates are case-insensitive and
  reported. At most 50 super-hotwords are honoured; the rest are demoted to 5 with a warning.
- **`--effective`** adds three origins to `fixed[]`: `dynamic` (mined from recent transcript),
  `corrected` (words the operator edited after dictation; always weight 4), and context fields.
  Corrected words can be undone in Settings → 语音 → 热词 and are never auto-added to `fixed`.
- **Read before write.** Writes GET `fixed`, compute the next list, then PUT with `expected`.
  If the operator changes hotwords in the UI between GET and PUT, the write is refused with
  `code:conflict`; nothing is overwritten and there is no silent retry. GET again and re-decide.
- **Receipt** is `before -> after` plus `added`, `removed`, `duplicates`. `add` is idempotent
  (`added:0` if present); `--replace` changes weight; `remove` matches by word; `set` replaces
  the whole fixed list.
- **`--dry-run`** prints the change without writing. Invalid weight, empty, or >60-char entries
  reject the whole batch with `code:invalid_hotword` + `field`.
- There is **no `hotwords` alias**; the old spelling returns `bad_request`.
