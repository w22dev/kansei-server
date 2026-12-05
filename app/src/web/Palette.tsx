import { Search } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { shortcutLabel, shortcutOf } from '../shortcuts.ts';
import { APPLE } from './keys.ts';

export interface Command {
  id: string;
  label: string;
  group: string;
  /** Shown faintly after the label: an agent's model, what it is doing. */
  detail?: string;
  shortcut?: string | null;
  /** Extra words to match, such as "preferences" for Settings. */
  keywords?: string;
  run(): void;
}

/** How well the query matches: higher is better, 0 is no match. Whole words and starts of words count most. */
function score(query: string, text: string): number {
  const haystack = text.toLowerCase();
  if (haystack.startsWith(query)) return 4;
  if (haystack.includes(` ${query}`)) return 3;
  if (haystack.includes(query)) return 2;
  let at = 0;
  for (const char of query) {
    at = haystack.indexOf(char, at);
    if (at === -1) return 0;
    at += 1;
  }
  return 1;
}

/** ⌘K: every agent and action, searched by typing. */
export function Palette(props: { commands: Command[]; toggle: string | null; onClose(): void }) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const list = useRef<HTMLUListElement>(null);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return props.commands;
    return props.commands
      .map((command, index) => ({ command, index, score: Math.max(score(q, command.label), score(q, `${command.group} ${command.label} ${command.keywords ?? ''}`) - 1) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .map((entry) => entry.command);
  }, [props.commands, query]);

  useEffect(() => setActive(0), [query]);
  useLayoutEffect(() => {
    list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active, shown]);

  const run = (command: Command | undefined) => {
    if (!command) return;
    props.onClose();
    // After the palette has closed, so whatever the command focuses keeps the keyboard.
    requestAnimationFrame(() => command.run());
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    const move = (by: number) => { event.preventDefault(); if (shown.length) setActive((index) => (index + by + shown.length) % shown.length); };
    if (event.key === 'ArrowDown' || (event.ctrlKey && event.key === 'n')) move(1);
    else if (event.key === 'ArrowUp' || (event.ctrlKey && event.key === 'p')) move(-1);
    else if (event.key === 'Enter') { event.preventDefault(); run(shown[active]); }
    else if (event.key === 'Escape' || (props.toggle && shortcutOf(event.nativeEvent, APPLE) === props.toggle)) {
      event.preventDefault();
      event.stopPropagation();
      props.onClose();
    }
  };

  let lastGroup = '';
  return (
    <div className="overlay palette-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) props.onClose(); }}>
      <div className="modal palette" role="dialog" aria-modal="true" aria-label="Command palette" onKeyDown={onKeyDown}>
        <label className="palette-search">
          <Search size={16} aria-hidden="true" />
          <input
            autoFocus value={query} placeholder="Go to an agent or run a command…" spellCheck={false} autoComplete="off"
            role="combobox" aria-expanded="true" aria-controls="palette-list" aria-activedescendant={shown[active] ? `palette-${shown[active]!.id}` : undefined}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <ul className="palette-list" id="palette-list" role="listbox" ref={list} aria-label="Commands">
          {shown.length === 0 && <li className="palette-empty">Nothing matches “{query}”.</li>}
          {shown.map((command, index) => {
            // Groups are shown only before searching; a search lists the best matches first.
            const heading = !query.trim() && command.group !== lastGroup ? command.group : null;
            lastGroup = command.group;
            return (
              <li key={command.id} role="presentation">
                {heading && <div className="palette-group" role="presentation">{heading}</div>}
                <div
                  id={`palette-${command.id}`} role="option" aria-selected={index === active} data-index={index}
                  className={`palette-item${index === active ? ' active' : ''}`}
                  onMouseMove={() => { if (index !== active) setActive(index); }} onClick={() => run(command)}
                >
                  <span className="palette-label">{command.label}</span>
                  {command.detail && <span className="palette-detail">{command.detail}</span>}
                  {command.shortcut && <kbd>{shortcutLabel(command.shortcut, APPLE)}</kbd>}
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
