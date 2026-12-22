// place files you want to import through the `$lib` alias in this folder.

/**
 * Parse a date string into a Date object, interpreting plain calendar dates
 * (YYYY-MM-DD) in local time rather than UTC midnight.
 */
export function parseLocalDate(value: string): Date {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (match) {
		const [, year, month, day] = match;
		return new Date(Number(year), Number(month) - 1, Number(day));
	}
	return new Date(value);
}

export function laskeJaljellaOlevaAika(tehtava: Tehtava, edellinenSuoritus: string | null): number {
	const now = new Date();
	const referenceDate = edellinenSuoritus
		? parseLocalDate(edellinenSuoritus)
		: parseLocalDate(tehtava.created_at);

	const diffInMs = now.getTime() - referenceDate.getTime();
	const diffInDays = diffInMs / (1000 * 60 * 60 * 24);

	return tehtava.suoritusvali - diffInDays;
}
