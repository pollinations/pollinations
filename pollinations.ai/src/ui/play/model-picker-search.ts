export type PickerSearchModel = {
    id: string;
    title: string;
    aliases: readonly string[];
    publisher?: string;
};

/** Match a Play model search against the name people see and the ids they paste. */
export function modelMatchesPickerQuery(
    model: PickerSearchModel,
    query: string,
): boolean {
    const needle = query.trim().toLowerCase();
    if (!needle) return true;
    return [model.title, model.id, model.publisher, ...model.aliases].some(
        (value) => value?.toLowerCase().includes(needle),
    );
}
