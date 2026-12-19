import { act, create } from "react-test-renderer";
import { beforeEach, expect, test, vi } from "vitest";
import { forgetPlayInputs, usePlayInputs } from "./use-play-inputs";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const keys = ["tab", "task", "model", "prompt", "question"] as const;
type Search = Partial<Record<(typeof keys)[number], string>>;

function render(search: Search) {
    const onSearch = vi.fn();
    const holder: {
        current: ReturnType<typeof usePlayInputs<Search>> | null;
    } = { current: null };
    function Probe() {
        holder.current = usePlayInputs<Search>({
            search,
            keys,
            onSearch,
            keepEmptyWhen: (values) =>
                values.task === "decide" ? ["prompt", "question"] : [],
        });
        return null;
    }
    act(() => {
        create(<Probe />);
    });
    return {
        hook: () => {
            if (!holder.current) throw new Error("hook did not run");
            return holder.current;
        },
        onSearch,
    };
}

beforeEach(() => forgetPlayInputs());

test("opens from the Play keys in the URL", () => {
    const { hook } = render({ model: "flux", prompt: "a cat" });

    expect(hook().params).toEqual({ model: "flux", prompt: "a cat" });
});

test("returns to the last inputs on a bare /play", () => {
    const first = render({ model: "flux", prompt: "a cat" });
    act(() => first.hook().showInUrl({ model: "flux", prompt: "a cat" }));

    const second = render({});
    expect(second.hook().params).toEqual({ model: "flux", prompt: "a cat" });
});

test("writes inputs to the URL and drops the empty ones", () => {
    const { hook, onSearch } = render({});

    act(() =>
        hook().showInUrl({
            tab: "image",
            model: "flux",
            prompt: "a cat",
            question: "",
        }),
    );

    expect(onSearch).toHaveBeenCalledWith({
        tab: "image",
        model: "flux",
        prompt: "a cat",
        question: undefined,
    });
});

test("keeps an empty decide answer so a link reopens the form", () => {
    const { hook, onSearch } = render({ task: "decide" });

    act(() =>
        hook().showInUrl({ task: "decide", prompt: "text", question: "" }),
    );

    expect(onSearch).toHaveBeenCalledWith({
        tab: undefined,
        task: "decide",
        model: undefined,
        prompt: "text",
        question: "",
    });
});

test("sets one input without dropping the others", () => {
    const { hook } = render({ model: "flux" });

    act(() => hook().setParam("prompt", "a dog"));

    expect(hook().params).toEqual({ model: "flux", prompt: "a dog" });
});
