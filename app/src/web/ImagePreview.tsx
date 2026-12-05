import { ChevronLeft, ChevronRight, Download, ExternalLink, FolderOpen, Maximize2, Minimize2, X, ZoomIn, ZoomOut } from 'lucide-react';
import { createContext, useEffect, useLayoutEffect, useRef, useState, type TouchEvent } from 'react';
import { api } from './api.ts';
import { counted, nextZoom, stepPast, type Gallery, type PreviewItem } from './image-gallery.ts';

/** Shows pictures large over the chat. Null where there is no chat to show them over (the session dialog, say). */
export const ImagePreviewContext = createContext<((gallery: Gallery) => void) | null>(null);

const name = (item: PreviewItem) => item.name || 'Picture';

/**
 * Pictures large over the window, fitted to it. ← and → step through the message's pictures; Esc, the space bar or a
 * click beside the picture close it; a click on the picture, + and − zoom.
 */
export function ImagePreview({ gallery, onChange, onClose }: { gallery: Gallery; onChange(gallery: Gallery): void; onClose(): void }) {
  const item = gallery.items[gallery.index]!;
  /**
   * A file on the Kansei machine can change under the same address (an agent saves a new version): each time the
   * preview opens it reads the file again, rather than the copy the page already has.
   */
  const [opened] = useState(() => Date.now());
  const source = (each: PreviewItem) => (each.path ? `${each.src}&v=${opened}` : each.src);
  const dialog = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  /** How large the picture is drawn against its own size; null fits it to the window. */
  const [scale, setScale] = useState<number | null>(null);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [room, setRoom] = useState({ width: 0, height: 0 });
  /** Pictures that did not load (refused, or changed since they were checked): calm here, left out of "n of m". */
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set());
  const failed = gone.has(item.src);
  const place = counted(gallery, gone);
  const [notice, setNotice] = useState<string | null>(null);
  const swipe = useRef<{ x: number; y: number } | null>(null);

  const fit = natural && room.width ? Math.min(1, room.width / natural.width, room.height / natural.height) : 1;
  const shown = scale ?? fit;
  const zoomed = scale !== null && scale > fit + 0.001;

  useEffect(() => { setScale(null); setNatural(null); }, [item.src]);

  // The window keeps the keyboard while it is open, and gives it back to where it was.
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.current?.focus();
    return () => before?.focus();
  }, []);

  useLayoutEffect(() => {
    const element = stage.current;
    if (!element) return;
    const measure = () => {
      const style = getComputedStyle(element);
      const across = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      const down = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
      setRoom({ width: Math.max(element.clientWidth - across, 1), height: Math.max(element.clientHeight - down, 1) });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // The pictures either side are fetched ahead, so stepping to them is instant.
  useEffect(() => {
    for (const at of [gallery.index - 1, gallery.index + 1]) {
      const near = gallery.items[at];
      if (near) new Image().src = source(near);
    }
  }, [gallery]);

  const step = (by: number) => onChange(stepPast(gallery, by, gone));
  const canStep = (by: number) => stepPast(gallery, by, gone).index !== gallery.index;
  const zoom = (direction: 'in' | 'out' | 'toggle') => setScale(nextZoom(shown, fit, direction));

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const mod = event.metaKey || event.ctrlKey;
      if (event.key === 'Escape') onClose();
      else if (event.key === ' ' && !mod) onClose();
      else if (event.key === 'ArrowLeft' && !mod) step(-1);
      else if (event.key === 'ArrowRight' && !mod) step(1);
      else if (event.key === '+' || event.key === '=') zoom('in');
      else if (event.key === '-') zoom('out');
      else if (event.key === '0') setScale(null);
      else return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  // A pinch on a trackpad arrives as a wheel with Ctrl held. React's wheel listener cannot stop the page zooming too.
  const pinch = useRef((_event: WheelEvent) => {});
  pinch.current = (event: WheelEvent) => {
    if (!event.ctrlKey || !natural) return;
    event.preventDefault();
    const next = Math.min(8, shown * Math.exp(-event.deltaY / 100));
    setScale(next <= fit + 0.001 ? null : next);
  };
  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => pinch.current(event);
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, []);

  const onTouchStart = (event: TouchEvent) => {
    const touch = event.touches[0];
    swipe.current = event.touches.length === 1 && !zoomed && touch ? { x: touch.clientX, y: touch.clientY } : null;
  };
  const onTouchEnd = (event: TouchEvent) => {
    const start = swipe.current;
    const touch = event.changedTouches[0];
    swipe.current = null;
    if (!start || !touch) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) step(dx < 0 ? 1 : -1);
    else if (dy > 110 && dy > Math.abs(dx)) onClose();
  };

  const reveal = async () => {
    if (!item.path) return;
    try {
      await api.revealFile(item.path);
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : 'Could not show that file.');
    }
  };
  const openFile = async () => {
    if (!item.path) return;
    try {
      await api.openFile(item.path);
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : 'Could not open that file.');
    }
  };

  return (
    <div
      className="image-preview" role="dialog" aria-modal="true" aria-label={`Picture: ${name(item)}`} tabIndex={-1} ref={dialog}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <header className="image-preview-bar">
        <div className="image-preview-title">
          <strong title={name(item)}>{name(item)}</strong>
          {place.total > 1 && place.position !== null && <span className="meta">{place.position} of {place.total}</span>}
        </div>
        <div className="image-preview-tools">
          <button type="button" className="icon-button" title="Zoom out (−)" aria-label="Zoom out" disabled={!natural || shown <= fit + 0.001} onClick={() => zoom('out')}><ZoomOut size={16} /></button>
          <button type="button" className="icon-button" title="Zoom in (+)" aria-label="Zoom in" disabled={!natural || shown >= 8} onClick={() => zoom('in')}><ZoomIn size={16} /></button>
          <button
            type="button" className="icon-button" disabled={!natural}
            title={zoomed ? 'Fit to window (0)' : 'Actual size'} aria-label={zoomed ? 'Fit to window' : 'Actual size'}
            onClick={() => zoom('toggle')}
          >
            {zoomed ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </button>
          <span className="image-preview-rule" aria-hidden="true" />
          {item.path ? (
            <>
              <button type="button" className="icon-button" title="Open" aria-label="Open in its app" onClick={() => void openFile()}><ExternalLink size={16} /></button>
              <button type="button" className="icon-button" title="Show in folder" aria-label="Show in folder" onClick={() => void reveal()}><FolderOpen size={16} /></button>
            </>
          ) : (
            <>
              <a className="icon-button" href={item.open} target="_blank" rel="noopener noreferrer" title="Open the original in a new tab" aria-label="Open the original in a new tab"><ExternalLink size={16} /></a>
              <a className="icon-button" href={item.src} download={item.name || true} title="Download" aria-label="Download"><Download size={16} /></a>
            </>
          )}
          <span className="image-preview-rule" aria-hidden="true" />
          <button type="button" className="icon-button" title="Close (Esc)" aria-label="Close" onClick={onClose}><X size={17} /></button>
        </div>
      </header>
      <div className="image-preview-body">
        <div
          className={`image-preview-stage${zoomed ? ' zoomed' : ''}`} ref={stage}
          onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
          onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}
        >
          {failed ? (
            <div className="image-preview-gone" role="status">
              <p>This picture changed or can’t be shown here.</p>
              {item.path
                ? <button type="button" className="button small" onClick={() => void openFile()}><ExternalLink size={14} /> Open on your Mac</button>
                : <a className="button small" href={item.open} target="_blank" rel="noopener noreferrer"><ExternalLink size={14} /> Open the original</a>}
            </div>
          ) : (
            <img
              key={item.src} src={source(item)} alt={item.name} draggable={false}
              style={natural ? { width: natural.width * shown, height: natural.height * shown } : { visibility: 'hidden' }}
              onLoad={(event) => setNatural({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
              onError={() => setGone((before) => new Set(before).add(item.src))}
              // A double-click is two clicks: only its first one zooms, so it zooms once, as on the Mac.
              onClick={(event) => { if (event.detail <= 1) zoom('toggle'); }}
              title={zoomed ? 'Click to fit the window' : 'Click to zoom'}
            />
          )}
        </div>
        {canStep(-1) && (
          <button type="button" className="image-preview-step prev" title="Previous picture (←)" aria-label="Previous picture" onClick={() => step(-1)}><ChevronLeft size={18} /></button>
        )}
        {canStep(1) && (
          <button type="button" className="image-preview-step next" title="Next picture (→)" aria-label="Next picture" onClick={() => step(1)}><ChevronRight size={18} /></button>
        )}
      </div>
      {(item.caption || notice) && <p className={`image-preview-caption${notice ? ' error-text' : ''}`}>{notice ?? item.caption}</p>}
    </div>
  );
}
