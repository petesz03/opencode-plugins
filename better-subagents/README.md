# opencode-better-subagents

An opencode v1 plugin for defining subagents and, for each one, exactly which other subagents it may delegate to. It adds two commands: `/subagent-set` to create, edit and choose subagent configs without leaving opencode, and `/subagent-info` to track the subagents a session has spawned.

## Installing

The plugin has a server part (the definitions) and a TUI part (`/subagent-set` and `/subagent-info`), and opencode configures the two separately. Add the package, or the path to this folder, to both:

```jsonc
// opencode.json
{ "plugin": ["/path/to/better-subagents"] }
// tui.json (next to opencode.json, e.g. .opencode/tui.json or ~/.config/opencode/tui.json)
{ "plugin": ["/path/to/better-subagents"] }
```

## Where definitions live

On launch the plugin creates (if missing) and reads a `subagents/` folder:

- `<launch dir>/.opencode/subagents/` when the folder opencode was launched in has a `.opencode` folder,
- otherwise `~/.config/opencode/subagents/`.

Every `*.json` file in it is a **config**: a named set of subagents, written as a map of subagent name to definition. You can edit these files by hand or with [`/subagent-set`](#editing-configs-subagent-set).

Which configs are loaded depends on whether you have chosen one:

- Until you choose, every config is loaded, in alphabetical order; a name defined twice takes the later one.
- Once you choose a config, only that one is loaded. The choice is the config's name in a file called `.active` in the same folder; delete it to go back to loading everything.

```json
{
  "lead": {
    "definition": "You are a tech lead. Break the request down and delegate each piece.",
    "description": "Coordinates a task by delegating to specialists",
    "delegate": ["researcher", "writer"],
    "model": "anthropic/claude-opus-5-5",
    "variant": "high",
    "mode": "all"
  },
  "researcher": {
    "definition": "You research questions about the codebase and report facts concisely.",
    "delegate": []
  },
  "writer": {
    "definition": "You write short, clear prose from the facts you are given.",
    "delegate": ["researcher"]
  }
}
```

| Key | Meaning | Default |
| --- | --- | --- |
| `definition` | System prompt. Required. | |
| `delegate` | Subagents it may call with the task tool. Anything not listed is denied, including the built-in `general` and `explore`. | `[]` |
| `model` | `provider/model` | calling session's model |
| `variant` (alias `thinking`) | Model variant / thinking level | model default |
| `description` | When to use it; this is what delegating agents see | first line of `definition` |
| `mode` | `subagent`, `primary` or `all`. Use `primary`/`all` for an entry point you select as the main agent. | `subagent` |
| `show_in_menu` | Show it in the TUI menus: the Tab agent picker (`primary`/`all`) and the `@` mention list (`subagent`/`all`). When `false` it can still be delegated to. | `true` |
| `compact_token_limit` | Compact the agent's session once a step's context reaches this many tokens, then let it carry on with its task. See below. | the model's context window |
| `temperature`, `steps`, `color` | Passed through to the opencode agent config | |
| `disabled` | Keep the entry without registering it | `false` |

### `compact_token_limit`

opencode only auto-compacts when a session nears the model's context window, and only has a global setting for it. With `compact_token_limit` the plugin watches every step of a session running that agent. When a step ends in tool calls with its context at or over the limit, the plugin asks opencode to compact, and opencode continues the task afterwards. Context is counted the way opencode counts it: input + output + cache read + cache write of the last step.

- A step that ends the run (the final answer) never triggers it, so a finished subagent isn't woken up again just to compact.
- opencode's own auto-compaction still applies, so a limit above the model's threshold has no effect. Setting `"compaction": { "auto": false }` in opencode.json does not turn this off.
- It applies to the agent wherever it runs: as a subagent, or as the main agent if its `mode` allows that.
- Each compaction is logged by the plugin as `compacting session <id> (<agent>): <n> tokens >= compact_token_limit <limit>`.

### Nested delegation

opencode refuses to let a subagent launch another subagent unless its `subagent_depth` setting allows it, and that defaults to 1. So that `delegate` chains work, the plugin sets `subagent_depth` to the longest chain your definitions describe (`lead` → `writer` → `researcher` needs 3, or 2 if `lead` is `primary` and so never runs as a subagent itself). If you set `subagent_depth` yourself in opencode.json it is left alone, with a warning when it is too low for your chains.

A name that matches an existing agent (e.g. `build`) is layered on top of it, which is how you restrict what a built-in agent can delegate to.

Problems (bad JSON, unknown keys, delegating to an unknown subagent) never stop opencode: the entry is skipped or the key ignored, and a warning goes to the opencode log.

A JSON schema is in `schema/subagents.schema.json`.

## Editing configs: `/subagent-set`

Run `/subagent-set` (alias `/subagent-config`, or "Subagent configs" in the command palette) to manage configs from inside opencode. It is one screen: the configs and their subagents as a tree on the left, and whatever is selected in it on the right.

```
Subagent configs  2 configs · team in use                                        esc

  ● team              in use │   Name          researcher
  ├─ lead                    │   Description   first line of the definition
┃ ├─ researcher              │   Definition    You research questions about the cod…
  ├─ writer                  │
  └─ + new subagent          │   Model         Beam Free
  ○ review                   │ ┃ Variant       ‹ high ›
  ├─ checker           empty │   Temperature   default
  └─ + new subagent          │
  + new config               │   Delegates to  writer
                             │   Mode          subagent · launched by other agents
                             │   In menus      yes

The model's effort level.
↑↓ move · ←→ change · esc back
```

The last line always lists the keys for what is selected, and the line above it explains the selected parameter, or says where the selected config is saved.

**In the tree** (`↑` `↓` to move, `Esc` to close):

| On | `Enter` | Other keys |
| --- | --- | --- |
| a config | use only this config; again to use every config | `r` rename, `d` copy, `x` delete |
| a subagent | edit its parameters (`Tab` too) | `r` rename, `d` copy, `x` delete |
| `+ new subagent`, `+ new config` | add one: type its name in place | |

- A config shows on the right whether opencode loads it and who delegates to whom, as a tree from the subagents nobody delegates to. `●` marks the configs in use.
- New entries start empty. To base one on another, press `d` on that one instead: the copy appears under it with a free name to change or accept.
- Names are typed in the tree itself. `x` asks first, on the line above the keys.
- Renaming or deleting a subagent updates the delegate lists of the others in that config.

**In the parameters** (`↑` `↓` to move, `Esc` or `Tab` back to the tree), every key of the table above is a row showing its value, or dimmed, what applies when it is not set:

- *Text and numbers* (name, description, temperature, max steps, compact at): `Enter` edits the value in place. Leaving it empty returns it to its default; a value that does not fit is refused with the reason.
- *Choices* (variant, mode, colour): `←` `→` step through them. A colour can also be typed as a hex code with `Enter`. The variant is typed when the subagent has no model of its own, since the variants depend on the model.
- *Yes/no* (in menus, enabled): `Enter` or `Space` switches it.
- *Delegates to*: the agents it could delegate to appear as chips: the config's own subagents, then the other agents opencode knows such as `general` and `explore`. `←` `→` pick one and `Enter` allows or denies it.
- *Model* opens the same list as opencode's own model picker, with search, favourites and recently used models. If the model has variants (effort levels), it asks for one next.
- *Definition* opens a multi-line editor: `Ctrl+S` saves, `Esc` cancels (twice if you changed anything).

The mouse works too: click a row to select it, and again to do what `Enter` does.

**Saving.** Every change is written to the file at once. Keys the editor does not know, and `$schema`, are kept.

**Applying.** opencode reads its agents when it starts, so when you close the dialog after changing something that is in use, the plugin reloads opencode's instance and says so. If an agent is working at that moment it does not reload, because that would stop the agent; the changes then apply the next time opencode starts.

A new subagent has no definition yet. Until you give it one it is skipped when the config is loaded, and the tree marks it `empty`.

On a terminal narrower than about 68 columns the two sides are shown one at a time: the tree, then the parameters in its place while you edit them. On a short one the lists scroll, and the help line is left out.

## Tracking subagents: `/subagent-info`

Run `/subagent-info` (alias `/subagents`, or "Subagent info" in the command palette) in a session to see every subagent it has spawned, including subagents of subagents, drawn as a tree, with the details and the conversation of the one under the cursor beside it. Everything updates live while agents work.

```
Subagents  5 spawned · 1 working · 202k tokens                                   esc

  ✓ explore                5% │ Status    ⠹ working · read notes2.txt
┃ ⠹ researcher    12s    37% │ Task      Research workspace purpose
  ✓ writer                 3% │
  ✓ lead                   3% │ Model     Big Pickle · OpenCode · variant default
  └─ ✓ researcher         11% │ Context   ▮▮▮▮▮▮▮▮  37%  18k of 50k compaction limit
                              │           200k window
                              │ Tokens    85k total · in 17k · out 2.2k
                              │           reasoning 322 · cache 65k read
                              │
                              │ Activity  1 prompt · 7 steps · 15 tool calls
                              │           (bash ×14, glob ×1)
                              │ Spawned   2m 10s ago by plan · worked 12s
                              │
                              │ Conversation                          21–30 of 30
                              │   bash  ls .opencode && git status              <1s
                              │ ‹ Let me read the config files.
                              │   read  .opencode/subagents/team.json           <1s

↑↓ move · enter details
```

On the left, each subagent takes one row: its status (a spinner while it works, `✓` done, `↻` being retried, `✗` failed, `■` stopped), its name, for how long it has been working, and how full its context is, in the colour of the meter (green below 50%, yellow from 50%, orange from 75%, red from 90%).

On the right is the one under the cursor:

- **Status** and what it is doing right now, or why opencode is retrying it or how it failed.
- **Task**: what it was asked to do.
- **Model**, provider and variant.
- **Context**: a meter of eight bars, the percentage, and the tokens in use out of the size it is measured against. That size is the agent's `compact_token_limit` when it has one (that is when its context gets compacted), otherwise the model's context window. How often it was compacted is shown too.
- **Tokens** spent in total, their cost, and the split into input, output, reasoning and cache.
- **Activity**: prompts received, steps, and tool calls by tool.
- **Spawned**: when and by whom, and how long it has worked.
- **Conversation**: each prompt it was given, every tool call, compactions and its replies, newest at the bottom.

| Key | In the tree | In the details |
| --- | --- | --- |
| `↑` `↓` / `k` `j` | move the cursor (the details follow it) | scroll the conversation |
| `PgUp` `PgDn` `Home` `End` | jump | jump |
| `Enter` | move to the details (`→` and `Tab` too) | open the subagent's session |
| `Esc` | close | back to the tree (`←`, `Tab` and `Backspace` too) |

The mouse works as well: the wheel moves the cursor over the tree and scrolls the conversation over the details, a click moves the cursor to a row, and a click on the details (or a second one on the row) moves to them.

The dialog is centred and sizes itself to the terminal: wider on a wide one, so that long values and the conversation have more room. Below about 68 columns there is no room for both sides, so the tree is shown alone, with more on each row (model, steps, time worked and the context meter), and `Enter` shows the details in its place. On short terminals the less important details are dropped so the conversation always fits; the status, the task and the context meter stay.

## Development

```sh
bun install
bun test
cd testing && ./run-opencode.sh .. agent list   # sandboxed opencode with the plugin loaded
```

`run-opencode.sh` launches opencode in `./workspace` relative to where it is run, so put test definitions in `testing/workspace/.opencode/subagents/`. It registers the plugin's TUI part too, through `OPENCODE_TUI_CONFIG`.

The TUI is tested against the real thing: `testing/tui-harness.ts` runs opencode in a pseudo-terminal and reads the screen back through a headless terminal emulator.

```sh
# once: a session that spawns subagents, for the smoke test to reopen
cd testing && ./run-opencode.sh .. run --agent lead "Delegate one task to the researcher and one to the writer"
bun run smoke              # /subagent-info end to end at 110x36
bun run smoke 64 18        # ...at another terminal size
bun run smoke 110 36 /tmp/shots && python3 testing/screenshot.py /tmp/shots/110x36-tree.json tree.png   # colour screenshot (needs Pillow)
bun run smoke:set          # /subagent-set end to end: creates, edits, chooses and deletes configs
bun run smoke:set 64 18    # ...at another terminal size
```

`smoke:set` swaps the sandbox's configs for a known one while it runs, checks the files the dialog produces as well as the screen, and puts the folder back as it was.

Source layout:

- `src/index.ts` is the server plugin; `src/config.ts` loads and validates definitions, `src/agents.ts` turns them into opencode agents, `src/compaction.ts` watches `compact_token_limit`.
- `src/configs.ts` reads and changes config files (used by the loader and by `/subagent-set`).
- `src/tui.tsx` is the TUI plugin: it registers the two commands. `src/tui/info.tsx` is the `/subagent-info` dialog. `src/tui/model.ts` turns a session's messages into the numbers shown, `src/tui/render.ts` lays them out as styled lines, `src/tui/store.ts` keeps them current from opencode's event stream.
- `src/tui/set.tsx` is the `/subagent-set` dialog. `src/tui/set-model.ts` holds what a subagent's parameters are and how each is changed (values, choices, the model list, input parsing); `src/tui/set-view.ts` lays the tree and the parameters out as styled lines.
- `src/tui/styled.ts` maps those lines onto the colours of the active opencode theme, and `src/tui/frame.ts` centres a dialog on the screen and says how many lines it has room for, for both dialogs.

Everything that does not need a terminal is pure and unit-tested.
