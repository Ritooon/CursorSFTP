/** Replaces every occurrence of the given secrets with `***`. Empty secrets are ignored. */
export function redact(text: string, secrets: readonly (string | undefined)[]): string {
  let result = text;
  const sorted = secrets.filter((s): s is string => typeof s === 'string' && s.length > 0).sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    result = result.split(secret).join('***');
  }
  return result;
}
