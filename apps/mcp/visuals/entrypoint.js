import puppeteer from "@cloudflare/puppeteer";
// Bundled as text (see wrangler.jsonc rules) and injected into a page that has
// no network access.
import mermaid from "mermaid/dist/mermaid.min.js";
import vega from "vega/build/vega.min.js";
import vegaLite from "vega-lite/build/vega-lite.min.js";
import { createWorker } from "./worker.js";

export default createWorker({
    launch: (env) => puppeteer.launch(env.BROWSER),
    libraries: { mermaid, vega, vegaLite },
});
