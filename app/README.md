# Kansei

A local app that puts your AI agents in one place. Each agent has its own chat. They all share one **Workspace**: a live web app in the main pane that the agents build and reshape as you talk to them.

```
┌─────────┬──────────────┬───────────────────────────────┐
│ Agents  │ Chat         │ Workspace                     │
│ Claude♛ │ you: add a…  │ ┌───────┐ ┌───────┐           │
│ Codex   │ Claude: done │ │ clock │ │ to-do │   …       │
│ Hermes  │              │ └───────┘ └───────┘           │
└─────────┴──────────────┴───────────────────────────────┘
```

This folder is the Kansei server, the web UI it serves, the dev update feed's Worker (`updates-worker/`) and their tests. The native apps for Mac, iPhone and iPad are closed source: see [usekansei.com](https://usekansei.com). Outside pull requests are not accepted yet.

## Run it

Needs [Bun](https://bun.sh) 1.3+ and git.

```sh
cd app
bun install
bun run start -- --open     # http://127.0.0.1:8800
```

`bun run dev` restarts the server when its code changes and hot-reloads the UI.

The [Mac app](https://usekansei.com) (closed source) needs none of this: it has the server inside it and runs it as a login item. `bun run build:server` builds that same one-file server (`dist/kansei-server`, with Bun inside it) to try by hand.

Kansei listens on your machine only (`127.0.0.1`) and has no login, unless you also put it on your tailnet (below). Data lives in `~/.kansei/app`: a SQLite database (chats, agents, API keys) and the workspace folder.

| Setting | Default | Meaning |
|---|---|---|
| `KANSEI_PORT` | `8800` | Kansei UI, API and MCP endpoint |
| `KANSEI_WORKSPACE_PORT` | port + 1 | The Workspace page |
| `KANSEI_HOME` | `~/.kansei/app` | Data folder |
| `KANSEI_PUBLIC_URL` | none | Another address Kansei is reachable at, such as a Tailscale HTTPS address. Without it, the address set in the Mac app's Settings → Server is used |
| `KANSEI_WORKSPACE_PUBLIC_URL` | none | The Workspace's matching address. Required with the one above, and must be a different port |
| `KANSEI_MCP_PUBLIC_URL` | none | An internet-facing address that serves only the MCP endpoint, for external apps that run in the cloud (for example a Tailscale Funnel port forwarding only `/mcp`) |
| `KANSEI_UPDATE_URL` | `https://updates.usekansei.com/appcast.xml` | Sparkle appcast feed checked on startup and every 6 hours (`off` disables checks). Users pick the release channel (`Stable` or `Beta`; `Dev` only with a dev key, see [Dev builds](#dev-builds)) in **Settings → Updates** |
| `KANSEI_DEV_UPDATE_URL` | `https://dev-updates.usekansei.com/appcast.xml` | The dev builds' private feed, read with a dev key's token on the Dev channel ([Dev builds](#dev-builds)) |

## On your other devices (Tailscale)

Tailscale forwards two HTTPS ports on the tailnet to the two local ports, and Kansei is told those addresses:

```sh
tailscale serve --bg --https=8800 http://127.0.0.1:8800
tailscale serve --bg --https=8801 http://127.0.0.1:8801
KANSEI_PUBLIC_URL=https://<machine>.<tailnet>.ts.net:8800 \
KANSEI_WORKSPACE_PUBLIC_URL=https://<machine>.<tailnet>.ts.net:8801 bun run start
```

The two addresses can also be set without restarting, in the Mac app's Settings → Server → Other devices (or `PUT /api/network` from the Mac itself). That page reads this Mac's Tailscale name, fills them in and shows the two `tailscale serve` commands until Tailscale passes them on. Addresses given with `KANSEI_PUBLIC_URL` win and cannot be changed there.

`tailscale serve` is reachable only from your tailnet, never the public internet. Kansei has no login, so anyone who can reach that address can use your agents: keep the tailnet to your own devices, or limit it with Tailscale access rules.

To keep it running without the Mac app, use a launchd agent such as `~/Library/LaunchAgents/com.kansei.app.plist` (it must set `PATH` so Kansei can find `claude`, `codex` and `bun`). After changing the code, restart it with `launchctl kickstart -k gui/$(id -u)/com.kansei.app`. While it runs, `bun run start -- --open` just opens it instead of starting a second copy. To run a separate copy for development, give it another port and data folder: `KANSEI_PORT=8810 KANSEI_HOME=/tmp/kansei-dev bun run dev`.

### Pairing devices

A device can have a key of its own for this Kansei, so it signs in and can be removed. Only the Mac app on the Mac Kansei runs on can pair and remove devices (Settings → Devices), through its broker (part of the closed-source Mac app); the web UI and the API cannot. `src/server/pairing.ts` describes the steps. The code the Mac shows is not a link, lasts two minutes and takes one device; its secret is never sent. The device signs a number from the server with its key (ES256, checked with `jose`), both sides work out the same six digits, and nothing is paired until the owner confirms those digits. A paired device gets short sessions with its key (`POST /api/device/challenge`, `POST /api/device/session`) and sends them as `Authorization: Bearer`. Requests without a session are answered as before: Kansei does not require pairing yet. A session that ended or belongs to a removed device gets 401, and that device's event stream is closed.

## Connecting agents

Use **Add agent**. Kansei supports six kinds of connection:

| Kind | Examples | How it runs |
|---|---|---|
| Claude Code | Claude | `claude -p` on this Mac, on your Claude subscription. Keeps its own session per chat (see [Sessions](#sessions-and-long-chats)). |
| Codex | OpenAI Codex | `codex app-server` on this Mac, on your ChatGPT subscription. Keeps its own session per chat. |
| ACP | Antigravity (`agy acp`), Cursor (`cursor-agent acp`), Hermes (`hermes acp`), Gemini CLI, Goose | Any agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com). Kansei starts the command in the workspace folder and talks to it over stdin and stdout. Keeps its own session per chat, and lists the agent's models and efforts. Kansei stays connected to that session between turns (and reconnects when it starts), so a reply the agent starts on its own, as Hermes does when a background job it started finishes, a cron job fires or a webhook arrives, shows in the chat like any other: streamed, with its tool calls, saved, and with the usual dot and notification. A message you send meanwhile, or one already waiting, is answered after it, as a reply of its own. A question it asks keeps that reply open until you answer or dismiss it. A question shows only if it names the session Kansei has open with the agent or is loading; any other is refused at once and shows in no chat. A form may leave its session out while the agent is answering a message, if it can only be that turn's. Everything the agent says lands in exactly one reply (the rule is written at `Link` in `src/server/adapters/acp.ts`, and checked by `test/acp-router.test.ts`; `KANSEI_ROUTER_SEEDS=500 bun test test/acp-router.test.ts` tries more random orders). Cursor's own multiple-choice questions and plans (`cursor/ask_question`, `cursor/create_plan`) arrive in the chat like approvals. |
| API | OpenAI, xAI, Ollama, a Hermes server | Any OpenAI-compatible chat API, using an official API key (not a consumer OAuth token). Kansei gives the model tools to read and edit the workspace. |
| Command line | Any CLI agent | Kansei runs your command in the workspace folder; the prompt arrives on stdin and in `$KANSEI_PROMPT`. It cannot ask you anything while it runs: connect Hermes over ACP rather than with `hermes -z`, which gives up when it needs your approval. |
| External app | Dots, Grokbot, Muse, Hark | The app connects to Kansei over MCP with the address Kansei shows. It collects its messages (`read_inbox`) and answers (`post_reply`) itself. |

Subscription agents connect through their own official CLI or ACP (such as `claude`, `codex`, `agy acp`, `cursor-agent acp`, or `hermes acp`). ACP is allowed; Kansei never asks for, extracts, or reuses OAuth login tokens.

**What an agent's program gets from Kansei's environment.** Everything (PATH, HOME, language, proxies, API keys, the runtimes' own settings, git's and npm's tokens) except the sign-in of another vendor's subscription (`src/server/adapters/env.ts`). Hermes, Goose, OpenCode and the like get `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY` and any other key Kansei was started with. A subscription's sign-in token reaches only its vendor's own program:

| Program | Sign-ins only it gets |
|---|---|
| `claude` | `CLAUDE_CODE_OAUTH_TOKEN` and Claude Code's other session tokens, and any variable that holds a Claude subscription token (`sk-ant-oat…` and the like), whatever its name |
| `codex` | `CODEX_ACCESS_TOKEN`, `CODEX_AUTH_JSON`, and any variable that holds a token issued by ChatGPT's sign-in |
| `cursor-agent` | `CURSOR_AUTH_TOKEN`, `CURSOR_AUTH_TOKEN_FILE`, `CURSOR_IDENTITY_TOKEN`, and any variable that holds a token issued by Cursor's sign-in |
| `agy` | `ANTIGRAVITY_CSRF_TOKEN`, `ANTIGRAVITY_SIDECAR_UI_TOKEN` |
| `gemini` | `GOOGLE_CLOUD_ACCESS_TOKEN` |

A variable whose name and value belong to different vendors (a Claude token in `CODEX_ACCESS_TOKEN`) goes to no program.

When Kansei cannot be certain which program a command starts (a pipe, several commands, a substitution, `$DIR/claude`, a changed `PATH`, a relative path), it passes on API keys but no sign-in. To give one agent a key of its own, put it in the agent's command: `MY_API_KEY="$(cat ~/.kansei/app/secrets/MY_API_KEY)" my-agent acp`.

**Usage limits (⌘U).** Each comes from the runtime's own CLI (`src/server/usage.ts`). Cursor shows its limits only on an interactive screen, and its terms do not allow automated scraping, so Kansei reads that screen only if you turn on **Settings → Usage limits → Read Cursor usage**. Until then Kansei never starts Cursor for its limits.

**Add** checks the agent before saving it (that the program is installed and signed in, or that the API answers). Claude Code, Codex and API agents then list the models they actually offer, and you pick one; the agent's settings show the same list later. API agents need a model picked before they can chat; the others start on their default.

**Versions and updates.** An agent's settings show the version of the CLI it runs on and whether a newer one is out (`src/server/runtimes.ts`, `GET /api/agents/:id/runtime`). **Update** runs the runtime's own updater (`claude update`, `codex update`, `cursor-agent update`, `agy update`, `hermes update`); Kansei never downloads or replaces a CLI itself. The newest version comes from where each updater looks: npm for Claude Code and Codex, Cursor's install script, and `hermes update --check`. Antigravity has no feed Kansei can read.

**An external app's MCP address** holds its token: whoever has it can act as that agent. Kansei tells it only to the owner: a paired device's session, or a request that can only come from this Mac (`isOwner` in `src/server/api.ts`: Kansei listens on loopback alone, the Host is a loopback address, and no proxy passed the request on, which Tailscale Serve and other proxies say in their headers). The Mac app on that Mac and the web UI opened there count; the web UI opened from another device, and an app that is not paired, do not, and say where to find the address. A Kansei bound to another interface tells only paired devices. The same goes for `/api/state`, the event stream and the answers to adding or changing an agent; events on the bus never carry it.

**Waking external apps.** An external app only sees its messages when it calls `read_inbox`. If the app offers a webhook, put it in the agent's settings: Kansei then POSTs to it (with `Authorization: Bearer <key>`) whenever a message is waiting, and shows under the message whether the call worked. The body is JSON: `{ type: "kansei.message", agent, message: { id, from, text, attachments, createdAt }, waiting, instructions }`. The app must also be able to reach Kansei's MCP address: an app on your tailnet can use the tailnet address; one that cannot join your tailnet needs `KANSEI_MCP_PUBLIC_URL`.

Claude Code, Codex and ACP agents work inside the workspace folder, unless you turn on **Full access** for that agent. Without it, Claude Code asks you in the chat before running a shell command or touching files outside the workspace, and an ACP agent edits workspace files freely and asks about anything riskier. Codex's commands can only write inside the workspace.

## Questions, approvals and rich replies

Agents can show you more than text, and ask you things in the chat while they work:

- **Questions** (`ask_user`): one or more questions, with options to pick (one or several). Every question also has a text box, to answer in other words or add to what was picked; Send answers. **Dismiss** answers nothing, and the card stays in the chat as Dismissed. A question from the runtime itself (Cursor, an ACP form) takes only what it declared, checked before it counts as answered; a choice there has a separate note box, which can be put in an empty message box or copied and is never sent as part of the answer.
- **Approvals** (`request_approval`): Approve or Deny before something hard to undo, with an optional note back to the agent.
- **Secrets** (`request_secret`): an API key, token or password, typed into a masked box. See [Secrets](#secrets).
- **Handing a secret to another agent** (`share_secret`): an agent saves a sensitive value it holds and gives the other agent its name. See [Secrets between agents](#secrets-between-agents).
- **Cards, code and media** (`show`): a card (title, Markdown, picture, facts, link), code with a copy button, and pictures, video and sound that play in the chat, or any file as a download. Files come from a path (any path on this Mac for agents that run here, workspace paths for the others) or as base64.

Every agent has these as Kansei tools. The runtimes' own prompts appear the same way:

| Agent | What it can ask you in the chat |
|---|---|
| Claude Code | Its permission requests (a command, a file outside the workspace) through Kansei's `permission_prompt` tool, plus the Kansei tools. |
| ACP | Its permission requests (Hermes asks before writing `AGENTS.md`, for example) with its own options, and its form questions. A form field for a password or key gets the masked box; its value goes only to the agent and is not kept. Plus the Kansei tools. |
| Codex, API | The Kansei tools. |
| External app | The Kansei tools, but the app does not wait: your answer arrives in its inbox as a message. |
| Command line | Nothing: it cannot be asked anything while it runs. |

While an agent waits for you, the agent list says **Waiting for decision** in place of Working, whichever chat is open, until nothing it asked is open any more, and the browser tab's title counts the agents that are waiting. An agent waits up to 30 minutes, then carries on without an answer. **Dismiss** tells it you are not answering. Stopping the turn closes its open questions.

## Sessions and long chats

Claude Code, Codex and ACP agents keep a **session**: the runtime's own memory of the chat, which Kansei resumes with every message. A session that runs for weeks fills the model's context. The runtime then drops early details to make room, and every reply gets slower. API and command-line agents have no session; Kansei hands them the recent messages each time.

**How full it is.** The ring in the message box shows how much of its context the agent's session uses, when the runtime reports it (Claude Code, Codex, and ACP agents that send `usage_update`, such as Hermes). From 80% the chat says so, and so does the agent list.

**New session.** Click the ring (or use the command palette) to start a new session. The chat stays as it is: a line marks where the new session begins, and the agent remembers the chat only from there.

- **With handoff notes** (the default): the old session first writes down what the next one needs (what you are working on, decisions, the state of the work, where things are). The notes are kept, folded, under the line, and the new session starts from them.
- **Blank**: the new session knows nothing of the chat. Good for a new topic.
- If the notes cannot be written (the session is too full to answer, say), the session is replaced anyway and the new one is given the chat's last messages instead.

A good moment is when the topic changes, when the agent starts repeating a mistake or forgetting what you told it, or when the chat says the session is nearly full. An external app keeps its own memory, so Kansei cannot start a new session for it.

**Clear chat** (in the same dialog) is the destructive one: it deletes every message and file in the chat and starts a new session.

Either way, the transcript the runtime kept of the old session is deleted (`~/.claude/projects/…` for Claude Code, `~/.codex/sessions/…` for Codex). Kansei cannot see where an ACP agent keeps its sessions.

**Changed instructions.** Each agent's standing instructions name the other agents and the lead. Codex and ACP sessions get them only when the session begins, so when they change (an agent connects or leaves, the lead moves, Kansei is updated), Kansei sends them again once, in front of your next message.

**Long chats.** A chat loads its newest 100 messages and draws the newest 60 of them (`src/web/chat-window.ts`), so a long chat stays quick to resize and scroll. **Show earlier messages** at the top draws 50 more at a time, then loads the page before from the server, keeping what you were reading in place. Search, the outline and quotes draw the chat down to an older loaded message; a new message while you are at the end draws only the newest again. **Search** (the magnifier at the top of the chat, or the command palette) finds a phrase in the whole chat, loaded or not, in messages, cards, code and file names.

**Storage.** **Settings → Storage** starts with a bar of what Kansei's data folder holds (chats, attachments, Apple Health, Workspace files, version history and the rest, measured in a worker thread at most once a minute, `src/server/storage.ts`; the database and its write-ahead log are counted once, and links are not followed out of the folder), then shows how many messages and files each chat holds, and can delete the files of messages older than 30 days, 3 months, 6 months or a year. The messages stay and name each file as removed.

## Appearance

**Settings → Appearance** lets you pick a UI font, select a built-in theme, or save a **Custom** theme with a base theme, accent color, and surface tint. Under **Background**, choose one image that sits behind the whole window: agent list, chat and Workspace. Under **Panes**, each of the three covers it its own way: a tint (its own colour or the theme's), tint opacity, background blur and frosted glass (extra blur, colour and a sheen). Without an image, a pane changes only once it has its own tint. Changes show as you drag and save on their own. While the image or a Workspace tint is on, Kansei makes the Workspace page's `html` and `body` background transparent (and sets `--kansei-see-through: 1`), so the page's own cards and panels sit on the pane.

You can also attach a picture and ask an agent to set it as a background. The agent's `set_background` tool can copy a sent image attachment or an image file in the Workspace, and `set_appearance` reads or changes the rest of the look: theme (including the custom theme's base, accent and tint), light or dark, UI font and each pane's tint, opacity, blur and glass. So you can ask an agent to design the whole look. Backgrounds support PNG, JPEG, GIF, and WebP files up to 10 MB. Appearance settings are shared by the web and native clients connected to the same Kansei server.

## Keyboard shortcuts

| Keys | Does |
|---|---|
| ⌘K | Command palette: go to any agent, run any action, or use one of the Workspace's shortcuts, by typing |
| ⌘1 … ⌘9, ⌘0 | Go to the first ten agents in the list (and into the message box) |
| ⌘, | Settings |
| ⌘⇧ + any key | The Workspace's own shortcuts |

On Windows and Linux, Ctrl stands in for ⌘. **Settings → Keyboard shortcuts** changes any of them (click one, press the new keys; Backspace removes it), and gives shortcuts to actions that start without one: writing a message, the next or previous agent, the agent's settings, its session, stopping a reply, version history, logs, reloading the Workspace and more. They are kept by the server, so they are the same in every browser. Shortcuts wait while a dialog is open.

**⌘⇧ belongs to the Workspace.** Kansei's own shortcuts cannot use it. When you press ⌘⇧ with a key while Kansei has the keyboard (in the chat, say), Kansei passes it to the Workspace page as an ordinary key press; and while the page has the keyboard, Kansei's shortcuts still work. A page names its shortcuts with `window.kansei.shortcut('n', 'New note', () => …)`, and the command palette lists them. A few keys stay with text editing and the browser (Z, V, R, T, N, W, Q, brackets, arrows, Tab, Home, End, Page Up/Down, Backspace, Delete). Some browsers keep a few more for themselves.

## Secrets

When an agent needs an API key, token or password, it asks with `request_secret` and you type it into a masked box in the chat. Kansei keeps the value out of everything else:

- It is saved in `~/.kansei/app/secrets/<NAME>` (a file only your user can read), outside the Workspace, so it is never versioned or served.
- The chat, the database and the transcripts other agents read only record that a secret was given, never the value.
- Agents on this Mac (Claude Code, Codex, ACP, command line) get the file's path, not the value, and use it inside commands (`$(cat …)`). API agents and external apps, which cannot read this Mac's files, fetch it with `read_secret`.
- The Workspace backend (`server.ts`) gets every secret as an environment variable (`process.env.NAME`), and restarts when one changes. Calls that need a key belong there, never in the page.
- If a saved value turns up in an agent's reply, a message between agents, a card, your own message or answer, or the backend's logs, Kansei shows `[secret NAME]` instead. The agent reading it gets the name, and the value from Kansei.
- When a value becomes a secret after it was already written in a chat, Kansei takes it out of the saved messages too.

**Settings → Secrets** lists them by name, and lets you add or remove one. Values are never sent back to the browser.

### Secrets between agents

Chats are kept in plain text, and you and the lead agent read them. So when one agent has to give another something sensitive (a key, an account ID, a redemption code), it does not write it in the message. It saves it with `share_secret` and writes only the name:

- `share_secret` takes a name and the value, or (for agents on this Mac) the path of a text file that holds it, so the value never passes through the agent. It is stored like any other secret, up to 32,000 characters.
- The other agent sees the name in its context ("shared by Agent A") and gets the value the usual way: from the file, or with `read_secret`.
- An agent can change a secret that an agent shared (`replace`), but never one you saved.
- Settings → Secrets shows it as "Shared by" the agent. Remove it there when it is no longer needed.

Kansei hides a saved value only where it appears whole. A part of it (one line of a shared file, say) is not hidden. A file too big for a secret stays where it is: agents on this Mac pass its path instead.

### What reaches a model provider

Keeping a value out of the chat is not the same as keeping it from the model. An agent's model sees whatever the agent reads, prints or writes, and that goes to the company that runs the model. Kansei closes what it controls:

| | Reaches the provider? |
|---|---|
| A secret you type into the masked box, asked for by an agent on this Mac | No. The agent gets the file's path. |
| `share_secret` with a file's path | No, unless the agent had already read the file. |
| `share_secret` with the value | Yes. The agent already knew it, and writes it in the call. |
| An agent on this Mac using the file inside a command (`$(cat …)`) | No, unless the command prints it. |
| An agent opening or printing the file | Yes. |
| `read_secret` (API agents and external apps) | Yes. It is the only way they can use a value themselves. |
| The Workspace backend reading `process.env.NAME` | No. No model is involved. |
| Everything Kansei hands an agent: your messages, earlier chat, other agents' chats, tool results | No. Saved values are replaced by their names first. |

Agents are told to prefer the rows that say No. Kansei cannot see inside a runtime (Claude Code, Codex, Hermes), so it cannot stop an agent from printing a file, and a runtime's own session log keeps what its model read.

## Attachments

Attach files to a message with the paperclip, by dropping them on the chat, or by pasting (a screenshot, for example). Up to 10 files per message, 25 MB each. They are kept in `~/.kansei/app/attachments/<agent id>/`, outside the Workspace, so they are not part of its versions and are not served by it. Clearing a chat or removing an agent deletes its files, and Settings → Storage can remove old ones.

How an agent gets them depends on how it is connected:

| Agent | What it receives |
| --- | --- |
| Claude Code | The files' paths. It opens them itself, images and PDFs included. It can read its own chat's attachments folder even without Full access. |
| Codex | Images are passed in with the prompt; other files by path. |
| ACP | Images are passed in with the prompt when the agent accepts them; other files as links to their paths. |
| Command line | The paths, in the prompt and in `$KANSEI_ATTACHMENTS` (one per line). |
| API | Images are sent as images and text files as text, so the model needs to accept images. Other files (a PDF, say) are only named by path, which helps only if the agent has its own file access on this machine. |
| External app | The message lists each file's id. The app opens one with the `read_attachment` tool (up to 10 MB each). |

The lead agent can open the attachments in every chat, as it can read every chat.

## Apple Health

The Kansei app on an iPhone or iPad can send your Apple Health data to Kansei, so agents can answer questions about your sleep, activity or workouts. HealthKit exists only on iPhone and iPad (an iPad has data when Health syncs through iCloud), so a Mac cannot read it itself.

- **Turning it on.** In the app on the phone: Settings → Apple Health → **Send Apple Health to this Kansei**. iOS asks which kinds Kansei may read. It goes to one environment at a time.
- **What is sent.** Steps, walking and running distance, active energy, exercise minutes and flights climbed as hourly totals; heart rate, resting heart rate, heart rate variability, respiratory rate, blood oxygen, weight, body fat, VO₂ max and sleeping wrist temperature as hourly average, minimum and maximum; sleep stages and workouts as they were recorded. HealthKit makes the hourly figures, so steps counted by both the iPhone and an Apple Watch count once.
- **When.** All the history Health lets Kansei read when turned on (newest first, in windows of up to 31 days; what has been sent is saved after each, so a sync cut short carries on from there, and Settings → Apple Health on the phone shows how far it has got and the time left), then from three days before the last sync (a Watch hands its data over late) when the app comes to the front and when HealthKit wakes it, about hourly. Each upload replaces what Kansei held for that window, so data deleted in Health goes from Kansei too. Health data cannot be read while the phone is locked; the next wake catches up.
- **Who reads it.** Only agents with **Apple Health** turned on in their settings get the `health_overview` and `health_data` tools: any kind over hours, days, weeks or months in your time zone, sleep per night (from the device that recorded the most sleep, not added up), and workouts. What an agent reads goes to its model's provider, as everything it reads does.
- **Seeing and deleting it.** Settings → Apple Health (web, Mac, iPhone, iPad) lists the devices that sent data and what Kansei holds, and deletes all of it. A device that still has it turned on sends it again.

The data is kept in Kansei's database (`~/.kansei/app/kansei.db`), not in the Workspace. The phone sends it with `POST /api/health` (`{ device, batches: [{ type, from, to, items }] }`, see `src/server/health.ts`).

## Agents that can see the Workspace

Agents change the Workspace's files but do not see the page. **Can see the Workspace** in an agent's settings (off for every agent) gives it one more tool, `look_at_workspace`, which returns a picture of the page and one line about it (address, size, theme).

- **What is drawn.** The page and the space you have open, at the size of your Workspace pane (1280×800 when it is not open), in your theme and in light or dark. The agent can ask for another `space`, `path`, `width` or `height`.
- **Who draws it.** The Mac app, on the Mac Kansei runs on. Without it open (a server on its own), the agent is told that nothing can draw the Workspace. Kansei never starts a browser for it.
- **Your own Workspace is not touched.** The app opens the page a second time, in a hidden web view with empty storage that is thrown away afterwards. All it reads from your pane is its address, its size, and the page's `kansei.theme` and `kansei.spaces.*` storage keys.
- **Only you change the two switches.** In the Mac app on the Mac Kansei runs on, through its broker, confirmed with Touch ID or the Mac's password (`agent.look` in `admin.ts`); or on a paired device, with its session (`PUT /api/agents/:id/look`). Anything else that would change them is refused: agents, programs on the Mac, and the web UI, which only shows them, because Kansei has no sign-in that tells your browser from another program. It needs the server the Mac app starts; one started by hand has no broker, so only paired devices can change them there.
- **An address of its own.** The hidden page is served from a loopback port the server picks for looks alone. It opens with `?stub=1` through `/__kansei/look/<token>`, which gives it a cookie; a request without that cookie is refused. WebKit blocks every request it makes to any other address, also the Workspace's usual one and Kansei's.
- **The background.** The web view is opaque, so a page that has no background of its own (a see-through theme, or a page that sets none) gets what your pane shows behind it, painted on the page just before the picture.
- **Nothing is changed by looking.** Every request that is not a GET (or HEAD or OPTIONS) is answered with `{ ok: true, stubbed: true }` and dropped, whatever the page does. Paths with `auth`, `callback`, `login` or `signin` in them are refused. Everything passed on to the page's backend carries `X-Kansei-Look: 1`. **What remains:** a backend that changes something on a plain GET still does. In the Workspace of today, Weather, Calendar, Reminders and AI Usage can refresh what they keep when they are read (so can Email triage, T3 and Kansei PM). A backend that wants to skip that for a look can check the header.
- **Health is hidden** unless **Including Health** is on too. The wall is the data: `/api/health` and everything under it is refused, whatever page or script asks. Besides, what is Health is left out by its id, whatever it is called and in any space (`all` too): `widgets/health/`, any canvas frame whose `widgets` include `health` (`data/canvas.json`), and every section that widget owns (an id starting `health-`, the class `health-widget`, `data-space` with `health`, or one that such a frame lists). An address with `health` as a word in it is refused too. A page or backend that has the readings written into it under another name is not recognised.
- **Limits.** Six looks a minute for each agent. Each one, also one that failed, shows as a step in the agent's chat. The setting is read again for every call, and once more before the picture is handed over.

Only the pixels are checked this way. An agent that runs on this Mac can still read the Workspace's files and its backend, as before. The picture goes to the agent's model provider; an API agent needs a model that takes pictures.

## Notifications

The Kansei app on an iPhone or iPad can tell you when something needs you while you are away from Kansei:

- **What.** An agent asks you something (a question, an approval, a secret), a reply to your message is finished, or a reply failed. The lead's replies to the other agents' reports count too; what an agent answers the lead does not. A turn you stopped says nothing. Tapping a notification opens that agent's chat.
- **When.** Only while you are not using Kansei on any device. Every client (the web UI, the Mac app, the iPhone and iPad app) tells Kansei every 30 seconds while it is in front and in use (a browser tab or Mac window nobody has touched for two minutes does not count), and Kansei pushes nothing for 75 seconds after the last of those. Something an agent asked meanwhile is pushed after that, once, if you have still not answered it.
- **Turning it on.** In the app on the phone: Settings → Notifications → **Notify me on this iPhone**. It is per environment. Settings → Notifications (web, Mac, iPhone, iPad) lists the devices, removes one, and sends a test.
- **The APNs key.** Kansei sends the notifications itself, straight to Apple's push service (APNs); there is no Kansei service in between. Apple accepts them only when they are signed with a key of the Apple Developer team that built the Kansei app on the phone. Make one at developer.apple.com (Certificates, IDs & Profiles → Keys → +, with Apple Push Notifications service ticked), then add the `AuthKey_….p8` file with its Key ID and your Team ID in Settings → Notifications on the Mac Kansei runs on (the Mac app or the web UI there; other devices cannot set it). Kansei asks Apple about the key before saving it. It is kept in `~/.kansei/app/kansei.db` and never sent back to a client. Without a key, devices can register but nothing is sent.
- **What they say.** The agent's name and the first 180 characters of a reply as plain words (saved secrets already replaced by their names), which pass through Apple's servers on the way. Turn **Show what was said** off and a notification only names the agent. A question, approval or secret says only “Waiting for your decision”, whatever that switch is: what is asked (a command, a file, a secret's name) never reaches a lock screen.
- **On a Mac.** The Mac app is not a push device: while it is open (its window may be closed) it shows the same news as notifications of its own, once **Notify me on this Mac** is on.
- **In a browser.** Settings → Notifications → **Notify me in this browser** asks the browser's permission and then shows the same news as the browser's notifications, unless you are looking at that agent's chat. Clicking one brings the tab to the front at that chat. They are made by the page, so a Kansei tab has to be open; the choice is kept by that browser alone. A browser needs a secure address for this: `127.0.0.1` on the Mac itself, or the `https://` address on your tailnet.

The phone registers with `POST /api/push/devices` (`{ id, name, token, environment, topic, tag }`), and Kansei tells every connected client what it would push as a `notify` event, which is what the Mac app and the browser show. See `src/server/push.ts` and `src/web/notifications.ts`.

## Kansei Pro

Kansei is free to download and needs no licence, account or internet. The free version has up to **2 agents** (every kind counts, the lead and external apps included) and, in the native app, **one environment**. A one-time **Kansei Pro** licence key, sold through Polar, lifts both limits.

- **Settings → Licence** (web UI and native app) shows which version this Kansei is, who the key is licensed to and its last six characters, and takes a key to **Activate**. **Deactivate this Mac** frees the key at Polar for another Mac and goes back to the free version.
- A key is activated once, online, for the Mac Kansei runs on, whichever device you paste it in. After that Kansei checks it at most once a day in the background and keeps Pro on for 30 days after the last check that worked, so it keeps working offline. Only a definite answer from Polar (the key or this Mac's activation is unknown, revoked or disabled) turns Pro off; not reaching Polar never does.
- A setup already over the limit keeps everything: no agent or environment is removed or disabled. It just cannot add another until it has Pro.
- `src/server/licence.ts` is the whole of it. It talks to Polar's customer-portal license-key endpoints (`activate`, `validate`, `deactivate`), which need no token, and keeps the key in the settings table, outside the Workspace. It uses Kansei's live Polar account; `KANSEI_POLAR_API`, `KANSEI_POLAR_ORG` and `KANSEI_POLAR_CHECKOUT` override the API address, organization and upgrade link.
- To try keys on a development copy without the live account, point it at Polar's sandbox (sandbox keys only work there):

  ```sh
  KANSEI_PORT=8810 KANSEI_HOME=/tmp/kansei-dev \
  KANSEI_POLAR_API=https://sandbox-api.polar.sh \
  KANSEI_POLAR_ORG=5b365585-4048-4163-9571-24e7d177de08 \
  KANSEI_POLAR_CHECKOUT=https://sandbox-api.polar.sh/v1/checkout-links/polar_cl_tNCfzXHKQRfywvE8iEwKxkhK7SKU18Oaws8F44b9ata/redirect \
  bun run dev
  ```

- Tests never call Polar: `test/helpers.ts` replaces the call with one that fails, and the licence tests stand in for Polar themselves.
- API: `GET /api/licence`, `POST /api/licence` `{ key }`, `DELETE /api/licence`; the same summary is in `/api/state` and the `licence` event. A refused agent answers 403 with `code: "licence-limit"` and `upgradeUrl`.

### Dev builds

Only Kansei's own licence keys may follow the **Dev** release channel; everyone else is offered Stable and Beta.

- `release-private/dev-key-hashes.txt` lists those keys as SHA-256 hashes, one per line; `src/server/dev-keys.ts` reads it when Bun loads `licence.ts` (`bun run`, `bun test`, `bun build`), and `KANSEI_DEV_KEYS` adds more, separated by commas. The folder is private release configuration: the public source has none, so nobody sees Dev in a build of it. With one, the licence says `devBuilds: true`. Without it, the server refuses `updateChannel: "dev"` and reads a saved dev as beta, and the clients leave Dev out.
- The builds themselves are private too. Dev releases go to a private R2 bucket (named in the Worker's deployment configuration), which has no public address, and only into its `dev-appcast.xml`; the public `appcast.xml` and `index.html` never list them. `updates-worker/` is a Cloudflare Worker at `dev-updates.usekansei.com` that serves the public feed with the dev items added, and the bucket's files, only to a request with `Authorization: Bearer <token>`. Its deployment configuration, `updates-worker/wrangler.jsonc` (account, route and bucket), is private; `updates-worker/wrangler.sample.jsonc` has the same shape with placeholders: copy it to `wrangler.jsonc` and fill them in to deploy your own.
- The token is `devFeedToken(key)` in `licence.ts` (a SHA-256 of the key), so the key never leaves the Mac. The server uses it on the dev channel (`KANSEI_DEV_UPDATE_URL`, default `https://dev-updates.usekansei.com/appcast.xml`) and gives it, with the feed's address, to the Mac app on the same Mac (`GET /api/licence/dev-feed`, refused from other devices). The Mac app's Sparkle reads that feed and sends the token with the feed and the download. A dev item's release notes are inside the feed (`<description>`, no `sparkle:releaseNotesLink`): Sparkle forgets the token when it shows an update it downloaded earlier, so it could not fetch them. Links to dev files are left out of `/api/updates`, since a browser cannot open them.
- To let another key follow dev builds: add its hash to `release-private/dev-key-hashes.txt`, and its token to the Worker's `DEV_TOKENS` secret (tokens separated by commas): `bunx wrangler secret put DEV_TOKENS` in `updates-worker/`. Change the Worker with `bunx wrangler deploy` there.

## Lead agent

One agent is the lead (the crown). The first agent you add gets the role; **Make lead** moves it. The lead:

- sees a short digest of the other chats at the start of each of its turns,
- can read any other agent's chat (`read_agent_chat`),
- can send another agent a message with `message_agent`. By default, the tool returns as soon as the message is delivered and the reply comes into the lead's chat. Use this for anything that may take more than a minute. For quick answers, `wait: true` returns the reply in the tool result if it finishes within 240 seconds. After that, the reply goes to the lead's chat. If the agent is busy, the result says how many turns the message waits behind and which agents are idle. The exchange appears in the other agent's chat, marked as coming from the lead.

The other agents can write back to the lead:

- Any of them can message the lead at any time with `message_lead`: to report on work it handed over earlier, ask it something, or tell it something. The message appears in the lead's chat and starts the lead's turn. The sender does not wait for an answer.
- Replies delivered to the lead's chat appear as messages from the answering agent and start a turn for the lead. External apps always reply this way with `post_reply`.
- An agent answering the lead's message just answers; its reply already goes back, so `message_lead` is refused during that turn.
- To stop agents keeping each other busy in a loop, at most 10 such messages reach the lead before the owner writes again (in any chat). Past that, `message_lead` is refused, and replies the lead asked for wait in its chat, through a restart too, until the owner presses **Continue** there or writes.

Agents other than the lead cannot read or message other chats.

## The Workspace

The workspace is a folder of plain web files, served as they are:

- `index.html` is the page. Widgets go in `widgets/<name>/` and mount inside `<main id="widgets">`.
- `styles.css` has shared design tokens so widgets from different agents match.
- `server.ts` is optional. If it exists, Kansei runs it with Bun (restarting on change) and the page reaches it at `/api/...`.
- `data/` is for stored data. It is not versioned and not served to the page.
- `AGENTS.md` tells agents these rules.

**Room for the Workspace.** On a wide window, the panel button in the agent list's Workspace toolbar hides the agent list and chat together, leaving the Workspace the whole window with a slim strip on the left. The strip is the foot of the agent list without its words: the same button, in the same place, brings them back (it shows a dot when an agent is waiting), with the reload, logs and history buttons stacked above it and Settings at the bottom. While the Workspace has a backend, the logs button is a server icon with the backend's state as a coloured dot (the state is spelled out on hover). The agent list's edge can be dragged to make the list wider or narrower, like the line between the chat and the Workspace. While the window is portrait (taller than wide), a second button hides the Workspace instead, leaving the agent list and chat. Both are in the command palette too. This browser remembers the choice, and the hidden pane stays loaded, so the Workspace page is not reloaded.

**When the page reloads.** Files an agent changes reach the page when that agent's turn ends (0.3 seconds after `Workspace.endRun` in `src/server/workspace.ts`, called once the turn's version is saved and its backend restarted), even while other agents' turns run. A file that a running turn may still be writing is held until every turn that wrote it has ended; see **Which turn wrote a file** below. Changes made with no turn running wait until they settle for 1.5 seconds. The page hears of each batch once (`workspace.changed`, with the change count and the setting). The page's helper (`src/workspace-live.ts`, served as `/__kansei/live.js`) reloads at once if the owner is not using it: no focused text field, select or contenteditable, no selected text, no open dialog, popover or menu, and 10 seconds without pointer, key or wheel input. Otherwise it shows a **Workspace updated · Reload** chip at the foot of the page and reloads when those clear; with **Settings → Appearance → Update the Workspace → When I click Reload**, only the chip. While turns run, the page knows which changed files are still being written (`held`, sent with every message and as `workspace.held` when it changes; null means any file may be one), and nothing that loads one of them reloads by itself. The page also hears when the first turn starts and the last ends (`workspace.turn`), and when the setting changes (`workspace.mode`), and a reload already waiting follows all of these. Everything the page hears about this state carries a stamp (the server's start and a version that goes up with each change), as does the page itself, so news that arrives late (an answer held up behind newer events) cannot undo what the page already knows. A server start is a generation, `g<count>-<lineage>`: the count goes up by one with each start of the Workspace and is kept, with its lineage, in `workspaces/main.generation` (flushed to disk before use; `nextServerStart` in `src/server/workspace.ts`), so the page puts starts in order by what the server issues, never by a clock. If that record is lost a new lineage begins, which is not ordered with the old one: the page then takes the new server for a newer start and refreshes rather than miss a change. Each stamped message carries the whole state (the setting, whether a turn runs and the held files, `StampedState`), so a newer message of one kind (a turn starting) never leaves the page with an older value of another (the setting a held catch-up answer was bringing). Each page is served with the change count it shows (`data-served`), so a page loaded after a change (an agent's own browser, say) does not reload again for it, and one that reconnects asks `/__kansei/changes` what it missed. A page served by an earlier start of the server (Kansei restarted, maybe mid-turn) cannot tell, so it offers a reload. The Apple app says when the server it is connected to is too old (0.5.0) to offer the setting. Any reload keeps the page's scroll position. The backend still restarts and page errors still clear as soon as files change, so agents checking their work in their own browser see it straight away by reloading. The page's chip is the only sign that it is out of date: Kansei's Reload button is always there and never marked.

**Which turn wrote a file.** Nothing tells Kansei which program wrote a file, and most agents write with shell commands that do not name their files. So `src/server/writers.ts` compares when the file changed with what each turn's tools were doing then (the runtimes report when tools start and end, `onTool` in `src/server/adapters/types.ts`). A change belongs to every turn that then had a tool running that named the file (an edit) or that could write any file (a shell command); if there was none, to every turn running at that moment. An edit that names the file does not rule out another agent's shell command running at the same time. Kansei also keeps a fingerprint of each waiting file: a hash of its content (for a file over 128 KB, of its first and last 64 KB), with its type, size, times and identity on disk. It opens only regular files inside the Workspace: for a named pipe, socket or device, or a link to one or out of the Workspace, it uses what the folder says about it, since opening one could stall the server. It looks again when a turn ends and just before a file goes out. A file that differs, is gone or is back was written without the file watcher saying so: that is a new change, and it belongs to every agent that could have written the file since Kansei last looked. A file goes out once no running turn owns one of its changes or has named it in an edit. When Kansei cannot tell, it holds the file longer instead of showing it too soon. Command-line and API agents do not report all their tools, so they may be writing for their whole turn. A command left in the background counts until its turn ends. With more than 500 changed files waiting, none goes out before the last running turn ends.

One frame can load both a finished file and a held one. The page's helper therefore tells an opted-in page about a file only when no frame that uses it also loads a held file; a file the page itself uses waits for every held file that the page or its frames load. Other frames' files go out at once. The waiting files are told as soon as nothing holds them, in a `kansei:workspace-changed` of their own. A change that names no files (`truncated`) waits for all held files.

**What changed, and pages that take it in themselves.** Each `workspace.changed` names the files that changed (`paths`, up to 500) and says `truncated` when there were more. The file watcher misses some of a quick burst of writes, so at each telling the server also compares every page file's size, times and identity on disk with the last comparison (`Workspace.#compare`); a page that reconnects asks `/__kansei/changes?since=<count>` and hears every path changed since (the server remembers the last 50 tellings; older is `truncated`). The page's helper then reloads only when it must: a change to files the page and its same-origin frames never loaded (from the browser's resource timing: `server.ts`, notes) changes nothing, and a change only to stylesheets they have as `<link rel="stylesheet">` swaps those links in place (the new one loads before the old goes). Anything else, any HTML file, or a truncated change reloads as above. A page with `<meta name="kansei-live" content="events">` never reloads by itself: it hears `kansei:workspace-changed` on `window` (`detail: { paths, seq, truncated, mode }`), can ask `kansei.live.uses(path, frameWindow)` which frame loaded a file, and can call `kansei.live.reload()` (the usual rules) or `kansei.live.reload({ now: true })`. An opted-in page hears its changes in order: changes wait for any catch-up on its way and join it, so `seq` only ever goes up in one page (after a restart it carries on from the last one told) and the same `seq` is never told twice. A catch-up asks from the last count the page heard every file up to: a live event moves that only while nothing is missing, so one heard after the connection dropped never skips what the catch-up was to name. Only an OK answer of the server's whole shape counts as a catch-up; anything else (an error status, a body that is not one, a network error) is a failed catch-up. If the catch-up fails or times out (10 seconds), what waits is told as `truncated` (the page refreshes everything); with nothing waiting, it asks again later from the same place. A stylesheet swap is done only once the new sheet has loaded and works: one swap per link at a time (a newer change replaces the one on its way), and a replacement that fails (an error status, no sheet) is dropped, the old sheet kept, and the page reloads as for any other change. Same-origin frames inside a Workspace page run the helper in frame mode: no event stream, no reload or chip of their own, their input counts as the page's, and their script errors are reported with the frame's address (`page`).

Data does not reload the page: when something changes `data/` or calls the backend (an agent adding an Inbox item, say), the page shows it once it fetches its data again, or when the owner reloads it. Script errors on the page and backend output are captured so agents can debug what they built (`workspace_logs`).

**The backend proxy.** The page's `/api/...` requests reach the backend through Kansei (`Backend.proxy` in `src/server/backend.ts`). Each one is tied to the client's request: when a tab or frame closes, or an `EventSource` is closed, the request to the backend is aborted and its connection freed, whether it was a short reply or an event stream. Bun's `fetch` has 256 connections for the whole server and queues any more with no time limit, so the proxy uses at most 192 of them (the rest stay for Kansei's own requests, such as agents' API calls). A request that finds them all in use waits up to 5 seconds and is then answered 503 (its `Retry-After: 2` suggests trying again 2 seconds later), and the backend's logs say how many were in use.

**The owner's location.** A Workspace page may call `navigator.geolocation`. The web UI's frame allows it (`allow="clipboard-write; geolocation"`, `WORKSPACE_ALLOW` in `src/web/Workspace.tsx`), so the browser asks the first time a page does, as for any site; same-origin frames inside the page (a canvas's widget frames) inherit it without an `allow` of their own. It needs a secure context: `http://127.0.0.1`, `localhost` or an `https://` address (Tailscale Serve), not plain `http://` on another address. The Mac, iPhone and iPad apps ask with the system's own prompt instead.

**Versions.** The folder is a git repository that Kansei manages for you. Every agent turn that changes files becomes a version credited to that agent; edits you make by hand are saved as "Manual edit". **History** lists versions, shows what each changed, and can restore any of them. A restore adds a new version, so nothing is lost.

### The Workspace's folder

Settings gets the Workspace's folder in one way only, and HTTP is not it. A request that looks local is no proof that it comes from the Mac Kansei runs on: a tunnel, a proxy or another local program looks the same. So the web UI, an iPhone or iPad, and a Mac showing another Mac's Kansei only name the Mac. `workspace.folder` in `/api/state` is always empty, and no Settings route has a path.

That way is the administration channel (`workspace.location` in `src/server/admin.ts`), which only the Mac app's signed broker holds, and only for a server the app's login item started. It takes no arguments and gives `{ instanceId, origin, folder, mac }`; `origin` is null unless the server listens on `127.0.0.1`. The Mac app compares it with the environment on screen and shows the folder itself (`HostedFolder.swift`). A server started by hand has no broker, so nothing shows its folder.

Files a chat names are a separate matter, and no authority for Settings. The web UI, and the Mac app where it does not know the folder, send the name and the server does the rest:

| Route | Who may | Answer |
| --- | --- | --- |
| `POST /api/files/check` `{ paths }` | a request under Kansei's own local address (`isLocalRequest`) | `{ files: { <as asked>: { path, kind } } }`, only those found |
| `POST /api/files/open`, `/reveal` `{ path }` | the same | `{ ok, path, kind }`; opens it on the Mac Kansei runs on |
| `POST /api/files/previewable` `{ message, paths }` | only Kansei on loopback, under a loopback address, with no proxy's headers (`fromThisMac`) | `{ checked, previewable }`, as asked |
| `GET /api/files/image?message&path` | the same | the picture, only if that message links to it |

`path` in an answer is the name as the request gave it (without a `:12` or `#L3` the file does not have), never where it leads. Errors have fixed words. A name that is not absolute, `~`, `~/…` or `file://…` stays inside the Workspace, symlinks included.

This is not all there is over HTTP. The path can still be in what others wrote: agents' messages, prompts and code in a chat, and the Workspace backend's own output (`/api/workspace/logs`, and the last lines in its 502 and 503 pages). Agents are told the folder on purpose (`workspace_info` and their instructions, over MCP with the agent's own key), since they edit files there. An error nobody foresaw is answered with its own words (500), which can name a file.

## Safety notes

- The Workspace is served from its own origin (a different port), so pages agents write cannot call the Kansei API.
- The API rejects requests from other sites and other hostnames.
- Attached files and files agents show are never shown as pages: only PNG, JPEG, GIF and WebP images, video and sound play in the chat, and everything else is a download.
- API keys are stored unencrypted in `~/.kansei/app/kansei.db`, and secrets in `~/.kansei/app/secrets/`, readable only by your user.
- The workspace backend and command-line agents run as you. Only connect agents you trust.

## Layout of the code

```
src/shortcuts.ts      keyboard shortcuts (shared by the server, the UI and the Workspace page)
src/workspace-keys.ts shortcut helper injected into the Workspace page (window.kansei.shortcut)
scripts/      build-server.sh (the server as one program, for the Mac app), release-appcast.ts (appcast.xml and release notes)
src/server/   index.ts (entry), api.ts, network.ts (addresses for other devices), updates.ts (release feed checker),
              login-path.ts and service-log.ts (running in the background), runs.ts (turns and queues), tools.ts (workspace and lead tools),
              mcp.ts (MCP endpoint), interact.ts (questions, approvals, secrets, cards and media), secrets.ts (secret store),
              health.ts (Apple Health data from the iPhone and iPad app, and the agents' health tools),
              looks.ts (pictures of the Workspace for agents that may see it: the rules, the limit, and the address the drawn page is served from),
              push.ts (push notifications to the iPhone and iPad app through APNs, and who is using Kansei right now),
              licence.ts (Kansei Pro: the free version's limits and the Polar licence key),
              auth.ts (this Kansei's instance ID, paired devices, their hashed sessions and one-use tickets, challenges and invitations),
              pairing.ts (pairing a device: the invitation, the number both screens show, and how a paired device signs in),
              admin.ts (the hosting Mac's administration channel: requests from the Mac app's broker on an inherited socket, KANSEI_ADMIN_FD; actions confirmed by the owner, used once),
              attachments.ts (chat attachments), sessions.ts (the runtimes' session files), search.ts (chat search),
              workspace.ts, git.ts (versions), backend.ts (server.ts runner),
              adapters/ (claude, codex, acp, openai, command)
src/web/      React UI (Palette.tsx is the command palette, keys.ts the shortcut handling, notifications.ts the browser's
              notifications, presence.ts says when the owner is using this tab)
test/         bun test
```

## Not built yet

- More than one workspace.
- Packaging for Windows and Linux (the Mac app packs the server; elsewhere it runs from this folder, in the browser).
- The addresses for other devices in the web UI's settings (the Mac app has them; `PUT /api/network` works from the Mac itself).
- Approvals for Codex's own commands: Codex runs in its sandbox without asking, and asks you only through the Kansei tools.
- Browser notifications with no Kansei tab open (Web Push, through a service worker). That would also reach the web app on an iPhone's Home Screen, with no Apple key.
- Notifications for someone who did not build the app themselves: Apple takes them only from the team that signed the app, so a copy of Kansei downloaded from the release feed cannot push to the iPhone app until there is a relay that holds that team's key.
