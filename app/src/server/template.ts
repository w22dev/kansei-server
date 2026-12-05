/** Rules every agent follows when it edits the Workspace. Also written to AGENTS.md in the workspace folder. */
export const WORKSPACE_GUIDE = `# Workspace guide for agents

This folder is the owner's Kansei Workspace: a web app shown in the main pane of Kansei.
Every connected agent can read and edit it. The owner shapes it by chatting with agents.

- \`index.html\` is the entry page. Files are served as they are, with no build step. Use plain CSS and ES modules. Load a library from a CDN only when it is really needed.
- Build features as widgets: self-contained sections of the page. Put each one in \`widgets/<name>/\` with its own JS and CSS, and mount it inside \`<main id="widgets">\` in \`index.html\`. That way a widget can be added, changed or removed without touching the others.
- \`styles.css\` holds shared design tokens (colors, spacing, the \`.widget\` card). Reuse them so widgets from different agents look like one app.
- Colors follow the theme the owner picks in Kansei's Settings. Kansei adds them to every page as \`--kansei-bg\`, \`--kansei-panel\`, \`--kansei-surface\`, \`--kansei-ink\`, \`--kansei-muted\`, \`--kansei-faint\`, \`--kansei-line\`, \`--kansei-accent\`, \`--kansei-accent-ink\` and \`--kansei-accent-wash\` (already switched for light or dark mode). Build colors on them, as \`styles.css\` does, rather than hard-coding new ones.
- Backend (optional): create \`server.ts\` in this folder. Kansei runs it with Bun and restarts it when it changes. It must listen on \`process.env.PORT\` on 127.0.0.1. The page reaches it at \`/api/...\` (same origin, path unchanged). GET routes must not change data; requests with \`X-Kansei-Look: 1\` come from an agent's look and must only read.
- Keep data in \`data/\` (\`process.env.KANSEI_DATA_DIR\`). That folder is not versioned and is not served to the page.
- The owner's Workspace does not reload while you work: it reloads once your turn ends (and only when the owner is not using it; otherwise it offers a reload). It does not reload for files the page never loads (\`server.ts\`, notes, \`.md\`), and swaps changed stylesheets it has as \`<link rel="stylesheet">\` in place. To check your work during the turn, load or reload the page in your own browser. Each turn is saved as a version the owner can restore, so do not run git yourself.
- A page can take changed files in itself instead of reloading (a canvas of widget frames that reloads only the frame that changed): add \`<meta name="kansei-live" content="events">\` to its \`<head>\`. It then never reloads by itself; it hears \`window.addEventListener('kansei:workspace-changed', (event) => …)\` once your turn ends (a file another agent may still be writing waits for that agent too), with \`event.detail = { paths, seq, truncated, mode }\` (\`paths\`: workspace-relative files changed; \`truncated: true\`: more changed than listed, or the page cannot tell what it missed, so refresh everything; \`seq\` only goes up and is never repeated). \`window.kansei.live.uses(path, frame.contentWindow)\` says whether a frame loaded that file; reload just that frame with \`frame.contentWindow.location.reload()\`, or the whole page with \`window.kansei.live.reload()\` (waits until the owner is not using the page) or \`window.kansei.live.reload({ now: true })\`. Same-origin frames never reload themselves for changed files: the page around them decides.
- Changes to \`data/\` or through the backend do not reload the page. A page that shows such data should fetch it again itself (when it becomes visible, or every so often). Do not edit a file just to force a reload.
- Never wait inside a turn: do not sleep, or check again and again, for another agent, a build or a long job. After \`message_agent\`, do what else you can and end your turn; the reply arrives as a new message, which starts your next turn.
- Long jobs: if your runtime wakes you when a background job ends (Claude Code's \`run_in_background\` does), start the job in the background, end your turn and pick the result up when you are woken. Otherwise run it as one command that returns when it is done: what you leave running is stopped when your turn ends, and nothing wakes you for it.
- Run independent tool calls together, not one after another.
- Other agents' work shares this page. Leave it in place unless the owner asks you to change it.
- Support light and dark (\`prefers-color-scheme\`) and narrow widths. The pane can be resized.
- Keyboard shortcuts: ⌘⇧ with a key (Ctrl+Shift on Windows and Linux) belongs to the Workspace; Kansei keeps the others (⌘K, ⌘1…⌘0 and so on). Add one with \`window.kansei.shortcut('n', 'New note', () => …)\` (optionally \`'Alt+n'\`); it returns a function that removes it. Kansei passes these keys to the page even while its chat has the keyboard, and lists named shortcuts in its command palette. Z, V, R, T, N, W, Q, brackets, arrows, Tab, Home/End, Page Up/Down, Backspace and Delete are not available. Kansei adds \`window.kansei\` before the page's own scripts run; write \`window.kansei?.shortcut(…)\` so the page still works if opened some other way.
- Haptics: \`window.kansei?.haptic('success')\` (or \`'tap'\`, \`'selection'\`, \`'warning'\`, \`'error'\`) on iPhone, iPad and Mac trackpads; does nothing elsewhere.
- Never put secrets or API keys in workspace files.
`;

export const TEMPLATE_FILES: Record<string, string> = {
  'AGENTS.md': WORKSPACE_GUIDE,
  '.gitignore': 'data/\nnode_modules/\n.DS_Store\n*.log\n',
  'styles.css': `:root {
  color-scheme: light dark;
  /* Colors come from the theme chosen in Kansei (--kansei-*), with fallbacks for viewing the page on its own. */
  --bg: var(--kansei-bg, #f5f5f4);
  --surface: var(--kansei-surface, #ffffff);
  --ink: var(--kansei-ink, #1b1b1b);
  --muted: var(--kansei-muted, #6b6b6b);
  --line: var(--kansei-line, #dcdcdb);
  --accent: var(--kansei-accent, #1f1f1f);
  --accent-wash: var(--kansei-accent-wash, #ebebea);
  --radius: 14px;
  --gap: 16px;
  --font: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  --mono: ui-monospace, "SF Mono", Menlo, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: var(--kansei-bg, #141414);
    --surface: var(--kansei-surface, #202020);
    --ink: var(--kansei-ink, #e8e8e8);
    --muted: var(--kansei-muted, #a0a0a0);
    --line: var(--kansei-line, #2e2e2e);
    --accent: var(--kansei-accent, #ececec);
    --accent-wash: var(--kansei-accent-wash, #2b2b2b);
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: var(--font);
  color: var(--ink);
  background: var(--bg);
  line-height: 1.5;
}
.page { max-width: 1120px; margin: 0 auto; padding: 32px 24px 64px; }
.page-header h1 { margin: 0; font-size: 28px; letter-spacing: -0.02em; }
.page-header p { margin: 6px 0 0; color: var(--muted); }

/* Widgets sit in this grid. Add class "wide" to span the full row. */
#widgets {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: var(--gap);
  margin-top: 28px;
}
.widget {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 18px 20px;
  min-width: 0;
}
.widget.wide { grid-column: 1 / -1; }
.widget h2 { margin: 0 0 8px; font-size: 15px; }
.widget p { margin: 0; color: var(--muted); }
.widget code { font-family: var(--mono); font-size: 0.92em; }
.starter { border-style: dashed; background: transparent; }
.starter ul { margin: 10px 0 0; padding-left: 18px; color: var(--muted); }
.starter li + li { margin-top: 4px; }
`,
  'index.html': `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Workspace</title>
  <link rel="stylesheet" href="styles.css">
</head>
<body>
  <div class="page">
    <header class="page-header">
      <h1>Workspace</h1>
      <p>A blank canvas your agents can build on.</p>
    </header>

    <!-- Agents: mount widgets here. See AGENTS.md. -->
    <main id="widgets">
      <section class="widget starter wide">
        <h2>Nothing here yet</h2>
        <p>Ask an agent in the chat to add something. For example:</p>
        <ul>
          <li>“Add a clock and today's date at the top.”</li>
          <li>“Build a to-do list that saves my items.”</li>
          <li>“Make a notes widget with a small backend.”</li>
        </ul>
      </section>
    </main>
  </div>
</body>
</html>
`,
};
