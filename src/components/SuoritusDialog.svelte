<script lang="ts">
	import { completionsState } from '$lib/completions.svelte';
	import type { Writable } from 'svelte/store';

	let { suoritus, customOpen }: { suoritus: Suoritus | null; customOpen: Writable<boolean> } =
		$props();

	let dialogEl: HTMLDialogElement | undefined = $state();
	let pressedOutside = false;

	let updatedDate = $state('');
	let confirmPoista = $state(false);
	let resetPoistaTimeout: ReturnType<typeof setTimeout>;
	let isBusy = $state(false);

	// Initialize date when dialog opens or suoritus changes
	$effect(() => {
		if (suoritus) {
			const date = new Date(suoritus.suoritettu);
			const offset = date.getTimezoneOffset() * 60000;
			updatedDate = new Date(date.getTime() - offset).toISOString().slice(0, 10);
		}
	});

	$effect(() => {
		if (!dialogEl) return;
		if ($customOpen && suoritus && !dialogEl.open) {
			dialogEl.showModal();
		} else if ((!$customOpen || !suoritus) && dialogEl.open) {
			dialogEl.close();
		}
	});

	function handleClose() {
		if ($customOpen) {
			customOpen.set(false);
		}
		confirmPoista = false;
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

	async function handleSave() {
		if (!suoritus || !updatedDate || isBusy) return;
		isBusy = true;

		await completionsState.updateSuoritus(suoritus, new Date(updatedDate).toISOString());

		isBusy = false;
		customOpen.set(false);
	}

	async function handlePoista() {
		if (!suoritus || isBusy) return;

		if (!confirmPoista) {
			confirmPoista = true;
			resetPoistaTimeout = setTimeout(() => (confirmPoista = false), 3000);
			return;
		}
		clearTimeout(resetPoistaTimeout);
		isBusy = true;

		await completionsState.deleteSuoritus(suoritus.id);

		isBusy = false;
		customOpen.set(false);
		confirmPoista = false;
	}
</script>

<dialog
	bind:this={dialogEl}
	{...{ closedby: 'any' } as Record<string, any>}
	aria-labelledby="suoritus-dialog-title"
	onclose={handleClose}
	onpointerdown={handlePointerDown}
	onpointerup={handlePointerUp}
	class="m-auto max-h-[85dvh] w-[90vw] max-w-[450px] rounded-xl bg-white p-6 shadow-lg"
>
	{#if suoritus}
		<div class="flex flex-col gap-4">
			<h2 id="suoritus-dialog-title" class="mb-2 text-xl font-bold text-gray-800">
				Muokkaa suoritusta
			</h2>
			<p class="text-sm text-gray-600">Tehtävä: {suoritus.tehtava_nimi}</p>

			<div class="flex flex-col gap-4">
				<label class="flex flex-col gap-1">
					<span class="text-sm font-medium text-gray-700">Suorituspäivä:</span>
					<input type="date" bind:value={updatedDate} class="rounded-md border p-2 text-gray-800" />
				</label>

				<div class="mt-4 flex flex-col gap-3">
					<button
						type="button"
						onclick={handleSave}
						disabled={isBusy}
						class="flex min-h-[44px] items-center justify-center rounded-xl bg-sky-600 px-6 py-2 text-base font-semibold text-white shadow-md transition-all hover:bg-sky-500 active:scale-[0.98] disabled:opacity-60"
					>
						{isBusy ? 'Tallennetaan…' : 'Tallenna'}
					</button>

					<button
						type="button"
						onclick={handlePoista}
						disabled={isBusy}
						class="flex min-h-[44px] items-center justify-center rounded-xl px-6 py-2 text-base font-semibold shadow-md transition-all active:scale-[0.98] disabled:opacity-60
						{!confirmPoista
							? 'bg-red-100 text-red-700 hover:bg-red-200'
							: 'bg-red-600 text-white hover:bg-red-700'}"
					>
						{!confirmPoista ? 'Poista suoritus' : 'Vahvista poisto?'}
					</button>

					<button
						type="button"
						autofocus
						onclick={() => customOpen.set(false)}
						class="flex min-h-[44px] items-center justify-center rounded-xl bg-gray-100 px-6 py-2 text-base font-semibold text-gray-800 shadow-sm transition-all hover:bg-gray-200 active:scale-[0.98]"
					>
						Peruuta
					</button>
				</div>
			</div>
		</div>
	{/if}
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
