export const EXIT_OK = 0;
export const EXIT_NOTHING_FOUND = 1;
export const EXIT_USAGE = 2;
export const EXIT_GIT = 3;
export const EXIT_STORE = 4;

/** An error a person can act on: what went wrong, and what to do next. */
export class CaptureError extends Error {
  readonly exitCode: number;
  readonly hint: string;

  constructor(exitCode: number, message: string, hint: string) {
    super(message);
    this.name = "CaptureError";
    this.exitCode = exitCode;
    this.hint = hint;
  }
}
