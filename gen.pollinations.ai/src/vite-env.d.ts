declare module "*.md?raw" {
    const content: string;
    export default content;
}

declare module "*.svg?raw" {
    const content: string;
    export default content;
}

declare module "*.css?raw" {
    const content: string;
    export default content;
}

declare module "*.html?raw" {
    const content: string;
    export default content;
}

declare module "*.pipe?raw" {
    const content: string;
    export default content;
}

declare module "*.wasm" {
    const module: WebAssembly.Module;
    export default module;
}
