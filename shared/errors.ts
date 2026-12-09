export type MutationErrorCode = 'invalid' | 'not_found' | 'conflict' | 'forbidden';

export class MutationError extends Error {
  /**
   * `message` is for agents and logs, and argument errors name the field ("title: Title is required."). `display` is
   * the same text for a person looking at the form or toast, without field paths; it defaults to `message`.
   */
  readonly display: string;
  constructor(
    readonly code: MutationErrorCode,
    message: string,
    display?: string,
  ) {
    super(message);
    this.name = 'MutationError';
    this.display = display ?? message;
  }
}
