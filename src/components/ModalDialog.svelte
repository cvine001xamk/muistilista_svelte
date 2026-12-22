<script lang="ts">
	import type { Snippet } from 'svelte';

	let {
		open = $bindable(false),
		canOpen = true,
		labelledBy,
		onClose,
		children
	}: {
		open?: boolean;
		canOpen?: boolean;
		labelledBy: string;
		onClose?: () => void;
		children: Snippet;
	} = $props();

	let dialogEl: HTMLDialogElement | undefined = $state();
	let pressedOutside = false;

	$effect(() => {
		if (!dialogEl) return;
		if (open && canOpen && !dialogEl.open) {
			dialogEl.showModal();
		} else if ((!open || !canOpen) && dialogEl.open) {
			dialogEl.close();
		}
	});

	function handleClose() {
		if (open) {
			open = false;
		}
		onClose?.();
	}

	function isOutside(e: PointerEvent, dialog: HTMLDialogElement): boolean {
		const r = dialog.getBoundingClientRect();
		return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
	}

	function handlePointerDown(e: PointerEvent) {
		if (!dialogEl || 'closedBy' in HTMLDialogElement.prototype) return;
		pressedOutside = isOutside(e, dialogEl);
	}

	function handlePointerUp(e: PointerEvent) {
		if (!dialogEl || 'closedBy' in HTMLDialogElement.prototype) return;
		if (pressedOutside && isOutside(e, dialogEl)) {
			dialogEl.close();
		}
		pressedOutside = false;
	}
</script>

<dialog
	bind:this={dialogEl}
	{...{ closedby: 'any' } as Record<string, any>}
	aria-labelledby={labelledBy}
	onclose={handleClose}
	onpointerdown={handlePointerDown}
	onpointerup={handlePointerUp}
	class="m-auto max-h-[85dvh] w-[90vw] max-w-[450px] rounded-xl bg-white p-6 shadow-lg"
>
	{@render children()}
</dialog>

<style>
	dialog {
		opacity: 0;
		transition-property: opacity, transform, display, overlay;
		transition-duration: 0.25s;
		transition-timing-function: ease-out;
		transition-behavior: allow-discrete;

		@media (prefers-reduced-motion: no-preference) {
			transform: scale(0.95);
		}
	}

	dialog[open] {
		opacity: 1;

		@starting-style {
			opacity: 0;
		}

		@media (prefers-reduced-motion: no-preference) {
			transform: scale(1);

			@starting-style {
				transform: scale(0.95);
			}
		}
	}

	dialog:modal {
		overscroll-behavior: contain;
	}

	dialog::backdrop {
		overflow: hidden;
		overscroll-behavior: contain;
		background-color: rgb(0 0 0 / 0);
		transition-property: background-color, display, overlay;
		transition-duration: 0.25s;
		transition-timing-function: ease-out;
		transition-behavior: allow-discrete;
	}

	dialog[open]::backdrop {
		background-color: rgb(0 0 0 / 0.5);

		@starting-style {
			background-color: rgb(0 0 0 / 0);
		}
	}

	@media (prefers-reduced-motion: reduce) {
		dialog,
		dialog::backdrop {
			transition-duration: 0.1s;
		}
	}
</style>
