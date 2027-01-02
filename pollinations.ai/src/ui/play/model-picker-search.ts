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

/** Changing the capability filter must never widen the selected balance. */
export function searchPickerModels<
    T extends PickerSearchModel & { paidOnly: boolean },
>(models: readonly T[], query: string, questOnly: boolean) {
    const eligibleModels = questOnly
        ? models.filter((model) => !model.paidOnly)
        : models;
    const matches = (model: T) => modelMatchesPickerQuery(model, query);
    const available = eligibleModels.filter(matches);
    return {
        eligibleModels,
        available,
        requiresPaid:
            questOnly && available.length === 0 && models.some(matches),
    };
}
