/**
 * The Braille spinner beside a live activity step, as in Cursor. Mirrored by `BrailleSpinner` in
 * `apple/Kansei/Views/MessageRow.swift`: change the frames and the timing together.
 */
export const BRAILLE_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;
export const BRAILLE_INTERVAL_MS = 80;

/** The frame shown `elapsed` ms after the spinner appeared, rounded so a late or early tick still lands on its frame. */
export function brailleFrame(elapsed: number): (typeof BRAILLE_FRAMES)[number] {
  if (!Number.isFinite(elapsed) || elapsed <= 0) return BRAILLE_FRAMES[0];
  return BRAILLE_FRAMES[Math.round(elapsed / BRAILLE_INTERVAL_MS) % BRAILLE_FRAMES.length]!;
}

/** One spinner on the page, as the clock sees it. */
export interface BrailleSpinnerHandle {
  /** Whether the spinner can be seen right now. */
  shown(): boolean;
  draw(frame: string): void;
}

export interface BrailleClockDeps {
  now(): number;
  every(tick: () => void, ms: number): unknown;
  cancel(timer: unknown): void;
  /** The system asks for less motion: every spinner holds its first frame. */
  still(): boolean;
  /**
   * Starts listening for whatever may show or hide a spinner without the clock ticking to notice (a pane coming back,
   * a resize, the tab coming forward). Called when the first spinner arrives; what it returns, when the last leaves.
   */
  watch(refresh: () => void): () => void;
}

/**
 * One clock for every spinner on the page, so they move together and cost one timer. It runs only while at least
 * one spinner can be seen, asks each one again on every tick, and stops as soon as none can.
 */
export class BrailleClock {
  readonly #deps: BrailleClockDeps;
  readonly #spinners = new Set<BrailleSpinnerHandle>();
  #timer: unknown;
  #start = 0;
  #unwatch: (() => void) | null = null;

  constructor(deps: BrailleClockDeps) {
    this.#deps = deps;
  }

  get running(): boolean {
    return this.#timer !== undefined;
  }

  /** Adds a spinner; call what it returns when the spinner goes away. */
  add(spinner: BrailleSpinnerHandle): () => void {
    this.#spinners.add(spinner);
    if (this.#spinners.size === 1) this.#unwatch = this.#deps.watch(() => this.refresh());
    this.refresh();
    return () => {
      if (!this.#spinners.delete(spinner)) return;
      if (!this.#spinners.size) {
        this.#unwatch?.();
        this.#unwatch = null;
      }
      this.refresh();
    };
  }

  /** Starts or stops the clock for what can be seen now. */
  refresh(): void {
    if (this.#deps.still()) {
      this.#stop();
      for (const spinner of this.#spinners) spinner.draw(BRAILLE_FRAMES[0]);
      return;
    }
    if (this.running) {
      this.#tick();
    } else if ([...this.#spinners].some((spinner) => spinner.shown())) {
      this.#start = this.#deps.now();
      this.#timer = this.#deps.every(() => this.#tick(), BRAILLE_INTERVAL_MS);
      this.#tick();
    }
  }

  /** Draws the frame due on every spinner that can be seen; stops the clock when none can. */
  #tick(): void {
    const frame = brailleFrame(this.#deps.now() - this.#start);
    let drawn = false;
    for (const spinner of this.#spinners) {
      if (!spinner.shown()) continue;
      spinner.draw(frame);
      drawn = true;
    }
    if (!drawn) this.#stop();
  }

  #stop(): void {
    if (this.#timer === undefined) return;
    this.#deps.cancel(this.#timer);
    this.#timer = undefined;
  }
}

/**
 * Whether an element is drawn and not hidden: it has boxes (no `display: none` around it) and its computed
 * visibility is `visible`. A narrow window hides the chat behind the Workspace with `visibility: hidden`, which an
 * IntersectionObserver does not notice.
 */
export function drawnOnPage(element: Element, view: { getComputedStyle(element: Element): { visibility: string } }): boolean {
  return element.getClientRects().length > 0 && view.getComputedStyle(element).visibility === 'visible';
}
