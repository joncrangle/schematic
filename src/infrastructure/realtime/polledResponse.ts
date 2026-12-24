const validators = new WeakMap<
  Response,
  { observedAt: number; accept: () => Promise<void>; reject: () => Promise<void> }
>();

export function registerPolledResponse(
  response: Response,
  hooks: { observedAt: number; accept: () => Promise<void>; reject: () => Promise<void> },
): Response {
  validators.set(response, hooks);
  return response;
}
export async function acceptPolledResponse(response: Response | undefined): Promise<void> {
  if (response) await validators.get(response)?.accept();
}
export async function rejectPolledResponse(response: Response | undefined): Promise<void> {
  if (response) await validators.get(response)?.reject();
}
/** When the publisher answered, which for a shared poll can be well before this read. */
export const polledObservedAt = (response: Response): number | undefined =>
  validators.get(response)?.observedAt;
