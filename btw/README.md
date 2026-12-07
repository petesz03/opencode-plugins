# opencode-btw

`/btw` for opencode v1: ask a quick side question about the conversation and get a one-shot answer in a dialog. The question and the answer never enter the session's history, and it works while the agent is busy. It is a backport of the `/btw` that ships with opencode v2.

```
/btw which file did we decide to put the retry logic in?
```

## Installing

The plugin has a server part (answers the question) and a TUI part (shows the answer), and opencode configures the two separately. Add the package, or the path to this folder, to both:

```jsonc
// opencode.json
{ "plugin": ["/path/to/btw"] }
// tui.json (next to opencode.json, e.g. .opencode/tui.json or ~/.config/opencode/tui.json)
{ "plugin": ["/path/to/btw"] }
```

## Using it

- Type `/btw` followed by the question and press enter.
- Or run **Ask a side question** from the command palette (`ctrl+p`), which asks for the question in a dialog. `/btw` with no question does the same.

While the answer is being generated the prompt shows a `/btw` spinner and you can keep working. The answer opens in a dialog: `c` copies it, `↑`/`↓`, `j`/`k`, `pgup`/`pgdn`, `home`/`end` scroll, `esc` or `enter` closes. If you are in another dialog when it arrives, it waits until you close that one.

## How it works

opencode v2 implements `/btw` with a server call, `session.generate`: one model call over the session's exact request (same agent, model, system prompt, tools and history) plus the question, with nothing written back. v1 has no such call, so this plugin builds the same thing from what v1 has:

1. **`/btw` is a server command.** That is what makes the prompt offer it with room for arguments. The server half catches it in `command.execute.before`, starts the side question and throws, which stops opencode before it writes anything to the session.
2. **The session is forked**, giving a private copy of its history. A step that is still being generated is left out: the fork ends at the last completed message.
3. **The fork is prompted** with the session's own agent, model and variant, and v2's instructions plus your question as the user message. Because nothing ahead of that message differs from what the session last sent, the provider's prompt cache is reused, so a side question costs little even in a long session.
4. **Tools cannot run in the fork.** They stay in the request (dropping them would change its prefix and miss the cache), but `tool.execute.before` refuses every call in a fork that is answering a side question. The model sees a failed tool call telling it to answer from what it knows; after three attempts the fork is aborted.
5. **The answer is published on the fork's `metadata.btw`**, and the fork is deleted. The TUI half listens for the `session.updated` events of such forks: that is how it knows a question is pending, and how the answer reaches it.

`src/btw.ts` is the engine (steps 2 to 5), `src/index.ts` the server hooks, `src/tui.tsx` and `src/tui/` the TUI half.

## Differences from v2

- The step being generated when you ask is not part of the context; everything completed before it is.
- A tool call is refused rather than turning into an empty answer, so the model gets a second chance to answer in words.
- Tokens spent on a side question are not added to the session's totals: they belong to the fork, which is deleted.
- While a question is pending, its fork exists as a session titled `/btw …` and can show up in the session list. It is gone when the answer arrives. If opencode is killed mid-answer the fork stays behind; delete it like any session.
- Each `/btw` leaves one `BtwHandled` error line in opencode's log. That is the cancelled command, and nothing is shown in the TUI.
- Answers are not kept: closing the dialog discards it (as in the v2 TUI).

## Developing

```sh
bun install
bun test            # the engine, against a fake client
bun run typecheck
```

`testing/run-opencode.sh` runs a sandboxed opencode v1 with the plugin loaded (both halves), in `testing/workspace`, without touching your own opencode setup. The sandbox has no credentials; the smoke tests use one of opencode's free models.

```sh
bun run smoke                  # the real TUI in a pseudo-terminal: slash menu, spinner, dialog, copy, palette

cd testing && ./run-opencode.sh .. serve --port 4599 &
bun run smoke:server           # server half only: answer, fork deleted, history unchanged
bun testing/server-smoke.ts http://127.0.0.1:4599 opencode/big-pickle "what are you doing?" --busy
                               # the same while the session is mid-reply
```
