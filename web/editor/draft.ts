/**
 * The draft rules shared by the rich editor and the plain-text fallback (the same contract as `EditableText`): a
 * focused field keeps its local draft and an agent's edit never replaces what someone is typing; an unfocused field
 * with no draft shows the stored value; a draft saves 800 ms after the last change, on blur and on unmount, only
 * when it changed, so the last writer wins.
 */

export const SAVE_DELAY = 800;

export interface DraftHost {
  /** The field's content as markdown, or null when the field is gone (a destroyed editor). */
  read(): string | null;
  /** Shows `value` in the field. */
  write(value: string): void;
}

export interface DraftInput {
  value: string;
  /** False reverts (the field keeps its draft while focused, and shows `value` once it is not). */
  onSave?(markdown: string): boolean;
  disabled?: boolean;
}

export class DraftSync {
  focused = false;
  /** The content as last loaded from `value` or saved: a draft is anything else. */
  baseline = '';
  /** The `value` the field was last synced to (applied, or our own save that will echo back as `value`). */
  applied: string;
  /** `value` as it was when we last saved: until it changes, it predates our save and must not replace it. */
  stale: string | null = null;

  constructor(
    private host: DraftHost,
    private input: () => DraftInput,
  ) {
    this.applied = input().value;
    this.baseline = host.read() ?? this.applied;
  }

  load(value: string): void {
    this.host.write(value);
    this.applied = value;
    this.baseline = this.host.read() ?? value;
    this.stale = null;
  }

  /**
   * Saves the draft if it changed since it was loaded or last saved. A refused save keeps the draft while the field
   * is focused (the toast says why; the next save retries) and reverts to `value` once it is not.
   */
  save(): void {
    const { onSave, value, disabled } = this.input();
    const md = this.host.read();
    if (!onSave || disabled || md === null || md === this.baseline) return;
    if (md === value) {
      this.baseline = md;
      this.applied = value;
      return;
    }
    if (onSave(md)) {
      this.baseline = md;
      this.applied = md;
      this.stale = value;
    } else if (!this.focused) this.load(value);
  }

  /** Shows `value` when the field is not focused and holds no draft; `force` drops any draft (trashed issue). */
  reflect(force = false): void {
    const { onSave, value } = this.input();
    const md = this.host.read();
    if (!onSave || md === null) return;
    if (!force) {
      if (this.focused || md !== this.baseline) return;
      if (value === this.applied || value === this.stale) return;
    }
    this.load(value);
  }

  /** Call when `value` changes. */
  valueChanged(): void {
    if (this.stale !== null && this.input().value !== this.stale) this.stale = null;
    this.reflect();
  }
}
