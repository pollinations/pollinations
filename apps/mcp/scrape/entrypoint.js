import puppeteer from "@cloudflare/puppeteer";
import { createWorker } from "./worker.js";

export default createWorker({ launch: (env) => puppeteer.launch(env.BROWSER) });
