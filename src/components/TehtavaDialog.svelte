<script lang="ts">
	import { globalState } from '$lib/state.svelte';
	import { toastState } from '$lib/toast.svelte';
	import PenIcon from '../lib/icons/SquarePenIcon.svelte';
	import type { Writable } from 'svelte/store';

	let { tehtava, customOpen }: { tehtava: Tehtava; customOpen: Writable<boolean> } = $props();

	let dialogEl: HTMLDialogElement | undefined = $state();
	let pressedOutside = false;

	let updatedValues = $state({
		nimi: tehtava.nimi,
		suoritusvali: tehtava.suoritusvali,
		kertasuoritus: tehtava.kertasuoritus
	});

	let editing: boolean = $state(false);
	let confirmPoista: boolean = $state(false);
	let resetPoistaTimeout: ReturnType<typeof setTimeout>;
	let isBusy = $state(false);

	$effect(() => {
		if (!dialogEl) return;
		if ($customOpen && !dialogEl.open) {
			dialogEl.showModal();
		} else if (!$customOpen && dialogEl.open) {
			dialogEl.close();
		}
	});

	function handleClose() {
		if ($customOpen) {
			customOpen.set(false);
		}
		editing = false;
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

	async function handleSubmit(e: SubmitEvent): Promise<void> {
		e.preventDefault();
		if (isBusy) return;
		if (!updatedValues.nimi.trim() || updatedValues.suoritusvali < 1) return;
		isBusy = true;

		const { error } = await globalState.updateTehtava(tehtava.id, updatedValues);

		isBusy = false;
		if (!error) {
			customOpen.set(false);
		}
	}

	async function suorita(): Promise<void> {
		if (isBusy) return;
		isBusy = true;

		const result = await globalState.suoritaTehtava(tehtava);

		isBusy = false;
		customOpen.set(false);

		// Show Undo Toast
		toastState.show(`"${tehtava.nimi}" merkitty suoritetuksi`, {
			actionLabel: 'Kumoa',
			onAction: async () => {
				if (result.suoritusId != null) {
					await globalState.undoSuorita(
						tehtava,
						result.suoritusId,
						result.previousEdellinenSuoritus ?? null
					);
				}
			}
		});
	}

	async function poista(id: number): Promise<void> {
		if (!confirmPoista) {
			confirmPoista = true;
			resetPoistaTimeout = setTimeout(() => (confirmPoista = false), 3000);
			return;
		}
		clearTimeout(resetPoistaTimeout);
		if (isBusy) return;
		isBusy = true;

		const result = await globalState.deleteTehtava(id);

		isBusy = false;
		customOpen.set(false);

		// Show Undo Toast
		if (result.deletedTask) {
			const deletedTask = result.deletedTask;
			toastState.show(`"${deletedTask.nimi}" poistettu`, {
				actionLabel: 'Kumoa',
				onAction: async () => {
					await globalState.undoDelete(deletedTask);
				}
			});
		}
	}
</script>

<dialog
	bind:this={dialogEl}
	{...{ closedby: 'any' } as Record<string, any>}
	aria-labelledby="tehtava-dialog-title"
	onclose={handleClose}
	onpointerdown={handlePointerDown}
	onpointerup={handlePointerUp}
	class="m-auto max-h-[85dvh] w-[90vw] max-w-[450px] rounded-xl bg-white p-6 shadow-lg"
>
	<div class="flex flex-col gap-4">
		<button
			type="button"
			aria-label="Muokkaa tehtävää"
			onclick={() => (editing = !editing)}
			class="flex justify-end {editing ? 'text-sky-600' : ''}"
		>
			<PenIcon />
		</button>
		{#if editing}
			<h2 id="tehtava-dialog-title" class="text-base font-semibold text-gray-700">
				Muokkaa tehtävää:
			</h2>
			<form onsubmit={handleSubmit} class="w-full gap-4">
				<label for="nimi" class="mb-2 block text-sm font-medium text-gray-700">Nimi:</label>
				<input
					id="nimi"
					type="text"
					required
					autofocus
					class="w-full rounded-md border p-2"
					bind:value={updatedValues.nimi}
				/>
				<label for="suoritusvali" class="mb-2 mt-4 block text-sm font-medium text-gray-700"
					>Suoritusväli:</label
				>
				<input
					id="suoritusvali"
					type="number"
					min="1"
					required
					class="w-full rounded-md border p-2"
					bind:value={updatedValues.suoritusvali}
				/>
				<span class="mt-4 flex flex-row gap-2">
					<label for="kertasuoritus" class="mb-2 block text-sm font-medium text-gray-700"
						>Kertasuoritus:</label
					>
					<input
						id="kertasuoritus"
						type="checkbox"
						class="size-5 rounded-md border p-2"
						bind:checked={updatedValues.kertasuoritus}
					/>
				</span>
				<button
					type="submit"
					disabled={isBusy}
					class="btn mt-4 w-full rounded-sm border-slate-400 bg-sky-600 p-2 text-white hover:bg-sky-400 disabled:opacity-60"
				>
					{isBusy ? 'Tallennetaan…' : 'Tallenna'}
				</button>
			</form>
		{:else}
			<h2 id="tehtava-dialog-title" class="mb-2 text-2xl font-bold text-gray-800">
				{tehtava.nimi}
			</h2>
			<div class="flex flex-col gap-3">
				<button
					type="button"
					onclick={suorita}
					disabled={isBusy}
					class="flex min-h-[52px] items-center justify-center rounded-xl bg-gradient-to-r from-lime-500 to-lime-600 px-6 py-3 text-base font-semibold text-white shadow-md transition-all hover:opacity-95 active:scale-[0.98] disabled:opacity-60"
				>
					{isBusy ? 'Merkitään…' : 'Suorita tehtävä'}
				</button>
				<button
					type="button"
					onclick={() => poista(tehtava.id)}
					disabled={isBusy}
					class="flex min-h-[52px] items-center justify-center rounded-xl px-6 py-3 text-base font-semibold shadow-md transition-all active:scale-[0.98] disabled:opacity-60
					{!confirmPoista
						? 'bg-gradient-to-r from-red-400 to-red-500 text-gray-800'
						: 'bg-gradient-to-r from-red-600 to-red-700 text-white'}"
				>
					{!confirmPoista ? 'Poista' : 'Vahvista poisto?'}
				</button>
				<button
					type="button"
					autofocus
					onclick={() => customOpen.set(false)}
					class="flex min-h-[52px] items-center justify-center rounded-xl bg-gray-200 px-6 py-3 text-base font-semibold text-gray-800 shadow-md transition-all hover:bg-gray-300 active:scale-[0.98]"
				>
					Sulje
				</button>
			</div>
		{/if}
	</div>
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
