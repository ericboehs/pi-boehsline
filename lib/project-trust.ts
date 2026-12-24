/**
 * Whether a session's folder may set anything: checked before reading its .pi files.
 *
 * Pure node: no pi imports.
 */

/** pi's own answer for this session. No answer (an old pi) is a no. */
export function projectTrusted(ctx: unknown): boolean {
	try {
		return (ctx as { isProjectTrusted?: () => boolean } | undefined)?.isProjectTrusted?.() === true;
	} catch {
		return false;
	}
}
