import * as Data from "effect/Data";

/** `reason` is redacted and safe to log; `message` holds raw command output and is not. */
export class RemoteCommandError extends Data.TaggedError("RemoteCommandError")<{
  readonly reason: string;
  readonly message: string;
}> {}
