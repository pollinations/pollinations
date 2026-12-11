// Coerce the table/chart shapes models actually send into the canonical ones
// (old Polli charts.py): rejecting them only made the model retry.
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const num = (v) =>
    typeof v === "number"
        ? v
        : typeof v === "string" && v.trim() !== "" && Number.isFinite(+v)
          ? +v
          : undefined;
const cellText = (c) =>
    c == null ? "" : typeof c === "object" ? JSON.stringify(c) : String(c);

const parseJson = (text) => {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
};

function markdownTable(text) {
    const rows = text
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.includes("|") && !/^[|\s:-]+$/.test(l))
        .map((l) =>
            l
                .replace(/^\||\|$/g, "")
                .split("|")
                .map((c) => c.trim()),
        );
    return rows.length > 1 ? rows : undefined;
}

function csvTable(text) {
    const lines = text.split("\n").filter((l) => l.trim());
    return lines.length > 1 && lines[0].includes(",")
        ? lines.map((l) => l.split(",").map((c) => c.trim()))
        : undefined;
}

// Any plausible table shape -> {headers, rows} of strings, or undefined.
export function coerceTable(data) {
    let t = data;
    if (typeof data === "string") {
        const text = data.trim();
        const json = /^[{[]/.test(text) ? parseJson(text) : undefined;
        t = json ?? markdownTable(text) ?? csvTable(text);
    }
    if (isObj(t)) {
        const headers = t.headers ?? t.columns ?? t.fields;
        const rows = t.rows ?? t.data ?? t.values;
        if (!Array.isArray(headers) || !Array.isArray(rows)) return undefined;
        return {
            headers: headers.map(cellText),
            rows: rows.map((r) =>
                isObj(r)
                    ? headers.map((h) => cellText(r[h]))
                    : (Array.isArray(r) ? r : [r]).map(cellText),
            ),
        };
    }
    if (!Array.isArray(t) || !t.length) return undefined;
    if (t.every(isObj)) {
        const headers = [...new Set(t.flatMap(Object.keys))];
        return {
            headers,
            rows: t.map((r) => headers.map((h) => cellText(r[h]))),
        };
    }
    if (t.length > 1 && t.every(Array.isArray)) {
        return {
            headers: t[0].map(cellText),
            rows: t.slice(1).map((r) => r.map(cellText)),
        };
    }
    return undefined;
}

// Tool input -> {title, headers, rows}; unrecognised input passes through for
// the schema to explain.
export function coerceTableInput(input) {
    if (!isObj(input)) return input;
    const { data, headers, rows, columns, fields, ...rest } = input;
    const head = headers ?? columns ?? fields;
    const body = rows ?? data;
    const table = coerceTable(
        Array.isArray(head) && Array.isArray(body)
            ? { headers: head, rows: body }
            : (data ?? rows ?? headers),
    );
    return table ? { ...rest, ...table } : input;
}

// -> [{label, series?, value}] rows, or undefined.
function chartRows(data) {
    if (typeof data === "string") {
        const text = data.trim();
        const parsed = /^[{[]/.test(text) ? parseJson(text) : undefined;
        return parsed === undefined
            ? tableRows(coerceTable(text))
            : chartRows(parsed);
    }
    if (Array.isArray(data) && data.length) {
        const pairs = data.map((d) => {
            if (!isObj(d)) return undefined;
            const label = d.label ?? d.name ?? d.key ?? d.x;
            const value = num(d.value ?? d.count ?? d.y);
            return label == null || value === undefined
                ? undefined
                : { label: String(label), value };
        });
        return pairs.every(Boolean) ? pairs : tableRows(coerceTable(data));
    }
    if (!isObj(data)) return undefined;
    if (Array.isArray(data.datasets)) {
        return data.datasets.flatMap((ds, i) =>
            (ds.values ?? ds.data ?? []).map((v, j) => ({
                label: String(data.labels?.[j] ?? j + 1),
                series: String(ds.label || ds.name || `Series ${i + 1}`),
                value: num(v),
            })),
        );
    }
    const series = data.values ?? data.data;
    if (Array.isArray(series) && series.length) {
        if (isObj(series[0]) && Array.isArray(data.labels)) {
            return chartRows({ labels: data.labels, datasets: series });
        }
        if (!isObj(series[0]) && !Array.isArray(series[0])) {
            return series.map((v, j) => ({
                label: String(data.labels?.[j] ?? j + 1),
                value: num(v),
            }));
        }
        return chartRows(series);
    }
    if (isObj(series)) return chartRows(series);
    const entries = Object.entries(data).filter(
        ([, v]) => num(v) !== undefined,
    );
    return entries.length && entries.length === Object.keys(data).length
        ? entries.map(([k, v]) => ({ label: k, value: num(v) }))
        : undefined;
}

// Table -> long rows: first column labels, numeric columns are series.
function tableRows(table) {
    if (!table) return undefined;
    const cols = table.headers.slice(1);
    const out = table.rows.flatMap((row) =>
        cols.flatMap((c, i) => {
            const value = num(row[i + 1]);
            return value === undefined
                ? []
                : [{ label: row[0], series: c, value }];
        }),
    );
    if (!out.length) return undefined;
    return cols.length === 1
        ? out.map(({ label, value }) => ({ label, value }))
        : out;
}

const MARKS = { pie: "arc", donut: "arc", line: "line", area: "area" };
const VEGA_KEYS = [
    "mark",
    "layer",
    "hconcat",
    "vconcat",
    "concat",
    "facet",
    "repeat",
    "spec",
];
// Old Polli's chart limits and palette (chart_renderer.py, charts.py).
const MAX_POINTS = 100;
const MAX_LABELLED_BARS = 16;
const MIN_SLICE = 0.02;
const GOOD = "#0ca30c";
const BAD = "#d03b3b";
const TEXT = "#ffffff";
const MUTED = "#c3c2b7";

// Past 100 labels, sum neighbours into "first–last" buckets, per series.
function bucketSum(rows) {
    const labels = [...new Set(rows.map((r) => r.label))];
    // The size check counts rows, so a series gets its share of the 100.
    const series = new Set(rows.map((r) => r.series)).size;
    const max = Math.max(1, Math.floor(MAX_POINTS / series));
    if (labels.length <= max) return rows;
    const size = Math.ceil(labels.length / max);
    const bucket = new Map(
        labels.map((l, i) => {
            const start = i - (i % size);
            const last = labels[Math.min(start + size, labels.length) - 1];
            return [l, last === labels[start] ? l : `${labels[start]}–${last}`];
        }),
    );
    const sums = new Map();
    for (const { label, series, value } of rows) {
        const key = JSON.stringify([bucket.get(label), series]);
        const row = sums.get(key) ?? {
            label: bucket.get(label),
            ...(series ? { series } : {}),
            value: 0,
        };
        row.value += value;
        sums.set(key, row);
    }
    return [...sums.values()];
}

// Slices under 2% of the total become one "Other".
function mergeSmallSlices(rows) {
    const total = rows.reduce((t, r) => t + Math.max(r.value, 0), 0);
    if (!total) return rows;
    const small = rows.filter((r) => r.value / total < MIN_SLICE);
    if (!small.length) return rows;
    return [
        ...rows.filter((r) => r.value / total >= MIN_SLICE),
        { label: "Other", value: small.reduce((t, r) => t + r.value, 0) },
    ];
}

const label = { field: "label", type: "nominal", sort: null };
const value = { field: "value", type: "quantitative" };
const textMark = (m) => ({
    type: "text",
    color: TEXT,
    fontSize: 11,
    fontWeight: "bold",
    ...m,
});
const valueText = { ...value, format: ",.3~g" };

// -> {mark, encoding, rows, extras} where extras are overlay layers.
function plot(rows, multi, kind) {
    const mark = MARKS[kind] ?? "bar";
    const color = multi ? { color: { field: "series", type: "nominal" } } : {};
    if (kind === "histogram") {
        const maxbins = Math.min(
            30,
            Math.max(8, Math.floor(Math.sqrt(rows.length))),
        );
        return {
            rows,
            mark: { type: "bar", opacity: 0.7 },
            encoding: {
                x: { ...value, bin: { maxbins } },
                y: { aggregate: "count", type: "quantitative", stack: null },
                ...color,
            },
            extras: [],
        };
    }
    rows = bucketSum(rows);
    if (mark === "arc") {
        return {
            rows: mergeSmallSlices(rows),
            mark: kind === "donut" ? { type: "arc", innerRadius: 60 } : mark,
            encoding: {
                theta: value,
                color: { field: "label", type: "nominal" },
            },
            extras: [],
        };
    }
    const encoding = {
        x: label,
        y: value,
        ...color,
        ...(multi && mark === "bar" ? { xOffset: { field: "series" } } : {}),
    };
    const extras = [];
    if (mark === "bar" && !multi) {
        // Green above zero, red below; value at each bar end.
        encoding.color = {
            condition: { test: "datum.value >= 0", value: GOOD },
            value: BAD,
        };
        if (rows.length <= MAX_LABELLED_BARS) {
            extras.push({
                mark: textMark({ baseline: "bottom", dy: -4 }),
                encoding: { x: label, y: value, text: valueText },
            });
        }
    }
    if (mark === "line" && !multi) {
        // The last value, noted beside the line's end.
        extras.push({
            data: { values: rows.slice(-1) },
            mark: textMark({ align: "left", dx: 8 }),
            encoding: { x: label, y: value, text: valueText },
        });
    }
    return { rows, mark, encoding, extras };
}

function chartFromData(data, title, kind = "bar", caption) {
    const all = chartRows(data)?.filter((r) => r.value !== undefined);
    if (!all?.length) return undefined;
    const { rows, mark, encoding, extras } = plot(
        all,
        all.some((r) => r.series),
        kind,
    );
    const head = { ...(title ? { title: String(title) } : {}) };
    if (caption) {
        // A footnote under the plot, in the padding below it.
        extras.push({
            data: { values: [{}] },
            mark: textMark({
                text: String(caption),
                align: "left",
                baseline: "top",
                fontStyle: "italic",
                fontWeight: "normal",
                color: MUTED,
                dy: 40,
            }),
            encoding: { x: { value: 0 }, y: { value: { expr: "height" } } },
        });
        head.padding = { top: 16, left: 16, right: 16, bottom: 64 };
    }
    return extras.length
        ? {
              ...head,
              data: { values: rows },
              layer: [{ mark, encoding }, ...extras],
          }
        : { ...head, data: { values: rows }, mark, encoding };
}

// Real Vega-Lite specs pass through untouched; plain data becomes a bar (or
// line/area/pie/donut) chart. Unrecognised input passes through for the schema.
export function coerceChartSpec(spec) {
    if (typeof spec === "string") {
        const text = spec.trim();
        const parsed = /^[{[]/.test(text) ? parseJson(text) : undefined;
        return parsed === undefined
            ? (chartFromData(text) ?? spec)
            : coerceChartSpec(parsed);
    }
    if (Array.isArray(spec)) return chartFromData(spec) ?? spec;
    if (!isObj(spec) || VEGA_KEYS.some((k) => k in spec)) return spec;
    if (Array.isArray(spec.data?.values) && !("labels" in spec)) return spec;
    const { title, type, chart_type, data, options, ...rest } = spec;
    const kind = String(type ?? chart_type ?? "bar").toLowerCase();
    const caption = options?.caption;
    return (
        chartFromData(data ?? rest, title, kind, caption) ??
        chartFromData(spec, undefined, kind, caption) ??
        spec
    );
}
