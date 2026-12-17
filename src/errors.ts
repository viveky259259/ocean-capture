export const EXIT_OK = 0;
export const EXIT_NOTHING_FOUND = 1;
export const EXIT_USAGE = 2;
export const EXIT_GIT = 3;
export const EXIT_STORE = 4;
/** `share`: signing in or the hub failed (unreachable, sign-in refused, token not accepted, a server error). */
export const EXIT_HUB = 5;
/** `share`: the chat was not sent (declined, refused by the hub, or not fit to send: no request, a secret left), or a delete was declined. */
export const EXIT_NOT_SENT = 6;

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
