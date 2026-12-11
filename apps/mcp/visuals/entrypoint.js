import babel from "@babel/standalone/babel.min.js";
import puppeteer from "@cloudflare/puppeteer";
import tailwind from "@tailwindcss/browser";
import KaTeX_AMS_Regular from "katex/dist/fonts/KaTeX_AMS-Regular.woff2";
import KaTeX_Caligraphic_Bold from "katex/dist/fonts/KaTeX_Caligraphic-Bold.woff2";
import KaTeX_Caligraphic_Regular from "katex/dist/fonts/KaTeX_Caligraphic-Regular.woff2";
import KaTeX_Fraktur_Bold from "katex/dist/fonts/KaTeX_Fraktur-Bold.woff2";
import KaTeX_Fraktur_Regular from "katex/dist/fonts/KaTeX_Fraktur-Regular.woff2";
import KaTeX_Main_Bold from "katex/dist/fonts/KaTeX_Main-Bold.woff2";
import KaTeX_Main_BoldItalic from "katex/dist/fonts/KaTeX_Main-BoldItalic.woff2";
import KaTeX_Main_Italic from "katex/dist/fonts/KaTeX_Main-Italic.woff2";
import KaTeX_Main_Regular from "katex/dist/fonts/KaTeX_Main-Regular.woff2";
import KaTeX_Math_BoldItalic from "katex/dist/fonts/KaTeX_Math-BoldItalic.woff2";
import KaTeX_Math_Italic from "katex/dist/fonts/KaTeX_Math-Italic.woff2";
import KaTeX_SansSerif_Bold from "katex/dist/fonts/KaTeX_SansSerif-Bold.woff2";
import KaTeX_SansSerif_Italic from "katex/dist/fonts/KaTeX_SansSerif-Italic.woff2";
import KaTeX_SansSerif_Regular from "katex/dist/fonts/KaTeX_SansSerif-Regular.woff2";
import KaTeX_Script_Regular from "katex/dist/fonts/KaTeX_Script-Regular.woff2";
import KaTeX_Size1_Regular from "katex/dist/fonts/KaTeX_Size1-Regular.woff2";
import KaTeX_Size2_Regular from "katex/dist/fonts/KaTeX_Size2-Regular.woff2";
import KaTeX_Size3_Regular from "katex/dist/fonts/KaTeX_Size3-Regular.woff2";
import KaTeX_Size4_Regular from "katex/dist/fonts/KaTeX_Size4-Regular.woff2";
import KaTeX_Typewriter_Regular from "katex/dist/fonts/KaTeX_Typewriter-Regular.woff2";
import katexStyles from "katex/dist/katex.min.css";
import katex from "katex/dist/katex.min.js";
import lucide from "lucide/dist/umd/lucide.min.js";
// Bundled as text (see wrangler.jsonc rules) and injected into a page that has
// no network access.
import mermaid from "mermaid/dist/mermaid.min.js";
import react from "react/umd/react.production.min.js";
import reactDom from "react-dom/umd/react-dom.production.min.js";
import vega from "vega/build/vega.min.js";
import vegaLite from "vega-lite/build/vega-lite.min.js";
import { createWorker } from "./worker.js";

// Bundled as binary: the page cannot fetch KaTeX's fonts, so they go in the
// stylesheet as data URIs.
const FONTS = {
    "KaTeX_AMS-Regular": KaTeX_AMS_Regular,
    "KaTeX_Caligraphic-Bold": KaTeX_Caligraphic_Bold,
    "KaTeX_Caligraphic-Regular": KaTeX_Caligraphic_Regular,
    "KaTeX_Fraktur-Bold": KaTeX_Fraktur_Bold,
    "KaTeX_Fraktur-Regular": KaTeX_Fraktur_Regular,
    "KaTeX_Main-Bold": KaTeX_Main_Bold,
    "KaTeX_Main-BoldItalic": KaTeX_Main_BoldItalic,
    "KaTeX_Main-Italic": KaTeX_Main_Italic,
    "KaTeX_Main-Regular": KaTeX_Main_Regular,
    "KaTeX_Math-BoldItalic": KaTeX_Math_BoldItalic,
    "KaTeX_Math-Italic": KaTeX_Math_Italic,
    "KaTeX_SansSerif-Bold": KaTeX_SansSerif_Bold,
    "KaTeX_SansSerif-Italic": KaTeX_SansSerif_Italic,
    "KaTeX_SansSerif-Regular": KaTeX_SansSerif_Regular,
    "KaTeX_Script-Regular": KaTeX_Script_Regular,
    "KaTeX_Size1-Regular": KaTeX_Size1_Regular,
    "KaTeX_Size2-Regular": KaTeX_Size2_Regular,
    "KaTeX_Size3-Regular": KaTeX_Size3_Regular,
    "KaTeX_Size4-Regular": KaTeX_Size4_Regular,
    "KaTeX_Typewriter-Regular": KaTeX_Typewriter_Regular,
};
const toBase64 = (buffer) => {
    let binary = "";
    for (const byte of new Uint8Array(buffer))
        binary += String.fromCharCode(byte);
    return btoa(binary);
};
const katexCss = katexStyles.replace(
    /url\(fonts\/([\w-]+)\.woff2\)/g,
    (_match, name) => `url(data:font/woff2;base64,${toBase64(FONTS[name])})`,
);

export default createWorker({
    launch: (env) => puppeteer.launch(env.BROWSER),
    libraries: {
        mermaid,
        vega,
        vegaLite,
        katex,
        katexCss,
        react,
        reactDom,
        babel,
        lucide,
        tailwind,
    },
});
