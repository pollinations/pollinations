import { ButtonGroup, TabButton } from "@pollinations/ui";
import { MCP_SERVERS } from "@shared/registry/mcp.ts";
import {
    CATEGORY_LABELS,
    MODEL_CATEGORY_ORDER,
} from "../models/model-categories.ts";
import {
    allowedCategories,
    readModelSelection,
    writeModelSelection,
} from "./model-selection.ts";

function toggleInSet<T>(set: ReadonlySet<T>, value: T): Set<T> {
    const next = new Set(set);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    return next;
}

export function ModelPermissionsInput({
    selected,
    onChange,
    disabled = false,
}: {
    selected: string[] | null;
    onChange: (models: string[] | null) => void;
    disabled?: boolean;
}) {
    const { categories, mcpServers, models } = readModelSelection(selected);
    const allowed = allowedCategories(categories);
    return (
        <div className="col-span-2 row-start-2 flex flex-col gap-2 pl-8 sm:pl-0 sm:col-span-1 sm:col-start-2 sm:row-start-1">
            <ButtonGroup aria-label="Model categories">
                {MODEL_CATEGORY_ORDER.map((category) => {
                    const locked =
                        category === "safety" && categories.has("text");
                    return (
                        <TabButton
                            key={category}
                            size="xs"
                            active={allowed.has(category)}
                            disabled={disabled}
                            // Not `disabled`: it stays focusable, so its state and
                            // reason can be read out.
                            aria-disabled={locked || undefined}
                            detail={locked ? "included with Text" : undefined}
                            ariaLabel={
                                locked
                                    ? `${CATEGORY_LABELS[category]}, included with Text`
                                    : undefined
                            }
                            className={
                                locked ? "cursor-not-allowed" : undefined
                            }
                            onClick={
                                locked
                                    ? undefined
                                    : () =>
                                          onChange(
                                              writeModelSelection({
                                                  categories: toggleInSet(
                                                      categories,
                                                      category,
                                                  ),
                                                  mcpServers,
                                                  models,
                                              }),
                                          )
                            }
                        >
                            {CATEGORY_LABELS[category]}
                        </TabButton>
                    );
                })}
                {/* Model IDs come from the API, the CLI or an app's authorize
                    link; here they can only be removed. */}
                {models.map((id) => (
                    <TabButton
                        key={id}
                        size="xs"
                        active
                        disabled={disabled}
                        ariaLabel={`Remove ${id}`}
                        onClick={() =>
                            onChange(
                                writeModelSelection({
                                    categories,
                                    mcpServers,
                                    models: models.filter(
                                        (value) => value !== id,
                                    ),
                                }),
                            )
                        }
                    >
                        {id}
                    </TabButton>
                ))}
            </ButtonGroup>
            <ButtonGroup aria-label="MCP servers">
                {MCP_SERVERS.map((server) => (
                    <TabButton
                        key={server.id}
                        size="xs"
                        active={mcpServers.has(server.id)}
                        disabled={disabled}
                        onClick={() =>
                            onChange(
                                writeModelSelection({
                                    categories,
                                    mcpServers: toggleInSet(
                                        mcpServers,
                                        server.id,
                                    ),
                                    models,
                                }),
                            )
                        }
                    >
                        {server.name}
                    </TabButton>
                ))}
            </ButtonGroup>
        </div>
    );
}
