<script lang="ts">
	import { completionsState } from '$lib/completions.svelte';
	import { ConfirmAction } from '$lib/confirmAction.svelte';
	import { parseLocalDate } from '$lib';
	import ModalDialog from './ModalDialog.svelte';

	let { suoritus, open = $bindable(false) }: { suoritus: Suoritus | null; open?: boolean } =
		$props();

	let updatedDate = $state('');
	const confirmPoista = new ConfirmAction();
	let isBusy = $state(false);

	function toCalendarDate(value: string): string {
		if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
		const date = parseLocalDate(value);
		if (Number.isNaN(date.getTime())) return '';
		const year = date.getFullYear();
		const month = String(date.getMonth() + 1).padStart(2, '0');
		const day = String(date.getDate()).padStart(2, '0');
		return `${year}-${month}-${day}`;
	}

	// Initialize date when dialog opens or suoritus changes
	$effect(() => {
		if (suoritus) {
			updatedDate = toCalendarDate(suoritus.suoritettu);
		}
	});

	function handleClose() {
		confirmPoista.reset();
	}

	async function handleSave() {
		if (!suoritus || !updatedDate || isBusy) return;
		isBusy = true;

		await completionsState.updateSuoritus(suoritus, updatedDate);

		isBusy = false;
		open = false;
	}

	async function handlePoista() {
		if (!suoritus || isBusy || !confirmPoista.trigger()) return;
		isBusy = true;

		await completionsState.deleteSuoritus(suoritus.id);

		isBusy = false;
		open = false;
	}
</script>

<ModalDialog bind:open canOpen={!!suoritus} labelledBy="suoritus-dialog-title" onClose={handleClose}>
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
						{!confirmPoista.armed
							? 'bg-red-100 text-red-700 hover:bg-red-200'
							: 'bg-red-600 text-white hover:bg-red-700'}"
					>
						{!confirmPoista.armed ? 'Poista suoritus' : 'Vahvista poisto?'}
					</button>

					<button
						type="button"
						autofocus
						onclick={() => (open = false)}
						class="flex min-h-[44px] items-center justify-center rounded-xl bg-gray-100 px-6 py-2 text-base font-semibold text-gray-800 shadow-sm transition-all hover:bg-gray-200 active:scale-[0.98]"
					>
						Peruuta
					</button>
				</div>
			</div>
		</div>
	{/if}
</ModalDialog>
