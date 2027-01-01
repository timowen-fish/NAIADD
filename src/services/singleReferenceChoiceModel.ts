/** Keep display labels distinct from persistent, single-valued field data. */
export type SingleChoice<T extends string = string> = { value: T; label: string };

/** Include a blank choice and retain previously saved values even when the
 * reference catalog changes. Preserve the exact raw values, including codes. */
export function releaseSingleChoices(options: readonly string[], saved: string): SingleChoice[] {
  const known = [...new Set(options.filter(value => value.trim() !== ""))];
  const result: SingleChoice[] = [{ value: "", label: "Select…" }];
  if (saved && !known.includes(saved)) result.push({ value: saved, label: saved + " (saved)" });
  return result.concat(known.map(value => ({ value, label: value })));
}

export function filterSingleChoices<T extends string>(options: readonly SingleChoice<T>[], search: string): readonly SingleChoice<T>[] {
  const query = search.trim().toLowerCase();
  if (!query) return options;
  return options.filter(option => option.value.toLowerCase().includes(query) || option.label.toLowerCase().includes(query));
}

/** Only the editable suggestion fields opt into arbitrary text. An exact
 * catalog value is chosen from the list rather than offered as a duplicate. */
export function customSingleChoice(options: readonly SingleChoice[], search: string): string {
  const value = search.trim();
  return value && !options.some(option => option.value.toLowerCase() === value.toLowerCase()) ? value : "";
}
