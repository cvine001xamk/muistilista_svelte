/**
 * confirmAction.svelte.ts — Two-step confirmation helper with auto-reset timeout.
 */

export class ConfirmAction {
	armed = $state(false);
	private timeoutId: ReturnType<typeof setTimeout> | undefined;

	constructor(private timeoutMs = 3000) {}

	/** Returns true when already armed (confirmed); otherwise arms and returns false. */
	trigger(): boolean {
		if (!this.armed) {
			this.armed = true;
			clearTimeout(this.timeoutId);
			this.timeoutId = setTimeout(() => {
				this.armed = false;
			}, this.timeoutMs);
			return false;
		}
		this.reset();
		return true;
	}

	reset() {
		clearTimeout(this.timeoutId);
		this.timeoutId = undefined;
		this.armed = false;
	}
}
