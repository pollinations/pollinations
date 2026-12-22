import {
    mkdirSync,
    mkdtempSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../lib/config.js";
import { setOutputMode } from "../lib/output.js";
import {
    assetType,
    collectSiteFiles,
    siteRoot,
    sitesCommand,
    verifySiteFiles,
} from "./sites.js";

describe("collectSiteFiles", () => {
    let dir: string;
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    const write = (path: string, content: string) => {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), content);
    };

    it("lists published files as manifest paths, keeping secrets local", () => {
        dir = mkdtempSync(join(tmpdir(), "polli-site-"));
        write("index.html", "<h1>hi</h1>");
        write("assets/app.js", "console.log(1)");
        write(".well-known/security.txt", "Contact: x");
        write(".env", "SECRET=1");
        write(".git/config", "[core]");
        write("node_modules/lib/index.js", "module.exports = 1");

        const files = collectSiteFiles(dir);

        expect(files.map((file) => file.path).sort()).toEqual([
            "/.well-known/security.txt",
            "/assets/app.js",
            "/index.html",
        ]);
        expect(files.find((file) => file.path === "/index.html")).toMatchObject(
            { hash: expect.stringMatching(/^[0-9a-f]{32}$/), size: 11 },
        );
    });

    it("hashes the same bytes apart when the file types differ", () => {
        dir = mkdtempSync(join(tmpdir(), "polli-site-"));
        write("index.html", "same");
        write("app.js", "same");
        write("app.txt", "same");

        const hashes = new Set(collectSiteFiles(dir).map((file) => file.hash));

        expect(hashes.size).toBe(3);
    });

    it("warns about each symlink it skips", (ctx) => {
        dir = mkdtempSync(join(tmpdir(), "polli-site-"));
        write("index.html", "<h1>hi</h1>");
        write("shared/logo.svg", "<svg/>");
        try {
            symlinkSync(join(dir, "shared/logo.svg"), join(dir, "logo.svg"));
            symlinkSync(join(dir, "shared"), join(dir, "assets"));
        } catch (error) {
            // Windows only allows symlinks with Developer Mode on or in an
            // elevated shell, so there is nothing to assert on such a host.
            if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
            ctx.skip();
            return;
        }
        const stderr = vi
            .spyOn(process.stderr, "write")
            .mockImplementation(() => true);

        const paths = collectSiteFiles(dir).map((file) => file.path);
        const warnings = stderr.mock.calls.map(([chunk]) => String(chunk));
        stderr.mockRestore();

        expect(paths.sort()).toEqual(["/index.html", "/shared/logo.svg"]);
        expect(warnings).toHaveLength(2);
        expect(warnings.join("")).toContain("logo.svg");
        expect(warnings.join("")).toContain("assets");
    });
});

describe("siteRoot", () => {
    it("rejects a missing folder with a clear message", () => {
        const dir = mkdtempSync(join(tmpdir(), "polli-site-"));
        const missing = join(dir, "missing");
        rmSync(dir, { recursive: true, force: true });

        expect(() => siteRoot(missing)).toThrow("Not a directory");
    });

    it("rejects a file and accepts the folder", () => {
        const dir = mkdtempSync(join(tmpdir(), "polli-site-"));
        try {
            const file = join(dir, "index.html");
            writeFileSync(file, "<h1>hi</h1>");

            expect(() => siteRoot(file)).toThrow("Not a directory");
            expect(siteRoot(dir)).toBe(dir);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("assetType", () => {
    it("sends unknown types without a Content-Type", () => {
        expect(assetType("index.html")).toBe("text/html");
        expect(assetType("logo.PNG")).toBe("image/png");
        expect(assetType("data.unknown")).toBe("application/null");
    });
});

describe("verifySiteFiles", () => {
    it("follows redirects, retries and checks binary filenames without sending credentials", async () => {
        const dir = mkdtempSync(join(tmpdir(), "polli-verify-"));
        const html = Buffer.from("<h1>hello</h1>");
        const image = Buffer.from([0, 255, 128, 10]);
        const responses = new Map([
            ["/", html],
            ["/cat%25%2B.png", image],
        ]);
        writeFileSync(join(dir, "index.html"), html);
        writeFileSync(join(dir, "cat%+.png"), image);
        const requests: { path: string; authorization?: string }[] = [];
        const server = createServer((req, res) => {
            const path = req.url ?? "/";
            requests.push({ path, authorization: req.headers.authorization });
            if (requests.length === 1) {
                res.writeHead(503).end();
            } else if (path === "/index.html") {
                res.writeHead(301, { Location: "/" }).end();
            } else {
                const bytes = responses.get(path);
                res.writeHead(bytes ? 200 : 404).end(bytes);
            }
        });
        try {
            await new Promise<void>((resolve) =>
                server.listen(0, "127.0.0.1", resolve),
            );
            const { port } = server.address() as AddressInfo;
            await verifySiteFiles(
                collectSiteFiles(dir),
                `http://127.0.0.1:${port}`,
                0,
            );
            expect(requests.some(({ path }) => path === "/cat%25%2B.png")).toBe(
                true,
            );
            expect(requests).toHaveLength(4);
            expect(requests.some(({ path }) => path === "/")).toBe(true);
            expect(
                requests.every(
                    ({ authorization }) => authorization === undefined,
                ),
            ).toBe(true);
        } finally {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it.each([404, 200])(
        "fails when a file stays unavailable or serves SPA fallback (HTTP %i)",
        async (status) => {
            const dir = mkdtempSync(join(tmpdir(), "polli-verify-"));
            writeFileSync(join(dir, "app.js"), "console.log('app')");
            let requests = 0;
            const server = createServer((_req, res) => {
                requests++;
                res.writeHead(status).end("<h1>fallback</h1>");
            });
            try {
                await new Promise<void>((resolve) =>
                    server.listen(0, "127.0.0.1", resolve),
                );
                const { port } = server.address() as AddressInfo;
                await expect(
                    verifySiteFiles(
                        collectSiteFiles(dir),
                        `http://127.0.0.1:${port}`,
                        0,
                    ),
                ).rejects.toThrow(
                    `Verification failed for /app.js: ${status === 404 ? "HTTP 404" : "deployed bytes differ from the local file"}`,
                );
                expect(requests).toBe(6);
            } finally {
                server.closeAllConnections();
                await new Promise<void>((resolve) =>
                    server.close(() => resolve()),
                );
                rmSync(dir, { recursive: true, force: true });
            }
        },
    );
});

describe("sites delete", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        setKeyOverride(undefined);
        setOutputMode("human");
    });

    it("emits the deleted site name as JSON", async () => {
        setKeyOverride("sk_test");
        setOutputMode("json");
        let stdout = "";
        vi.spyOn(process.stdout, "write").mockImplementation((value) => {
            stdout += String(value);
            return true;
        });
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
            Response.json({ name: "demo" }),
        );
        vi.stubGlobal("fetch", fetch);

        await sitesCommand.parseAsync(["delete", "demo"], { from: "user" });

        const [url, init] = fetch.mock.calls[0];
        expect(url).toMatch(/\/account\/sites\/demo$/);
        expect(init.method).toBe("DELETE");
        expect(JSON.parse(stdout)).toEqual({ name: "demo" });
    });
});

describe("sites deploy", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        setKeyOverride(undefined);
        setOutputMode("human");
    });

    it("stops before uploading if an asset changes after the manifest is sent", async () => {
        const dir = mkdtempSync(join(tmpdir(), "polli-deploy-changing-"));
        const file = join(dir, "index.html");
        const uploadUrl = "https://asset-upload.example.invalid";
        try {
            writeFileSync(file, "<h1>old</h1>");

            setKeyOverride("sk_test");
            const stderr = vi
                .spyOn(process.stderr, "write")
                .mockImplementation(() => true);
            const fetch = vi.fn(async (url: string, init: RequestInit) => {
                if (url.endsWith("/account/sites/demo/upload")) {
                    const { manifest } = JSON.parse(String(init.body));
                    // A rebuild replaced the asset with different bytes of the
                    // same size while the manifest request was in flight.
                    writeFileSync(file, "<h1>new</h1>");
                    return Response.json({
                        uploadUrl,
                        jwt: "upload-token",
                        buckets: [[manifest["/index.html"].hash]],
                    });
                }
                if (url === uploadUrl) return Response.json({ success: true });
                return Response.json({
                    name: "demo",
                    url: "https://demo.example.invalid",
                });
            });
            vi.stubGlobal("fetch", fetch);

            await expect(
                sitesCommand.parseAsync(["deploy", dir, "--name", "demo"], {
                    from: "user",
                }),
            ).rejects.toMatchObject({ code: 1 });
            expect(fetch).toHaveBeenCalledTimes(1);
            expect(stderr.mock.calls.flat().join("")).toContain(
                "Site file changed during deployment: /index.html",
            );
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("uploads WebVTT captions with their registered media type", async () => {
        const dir = mkdtempSync(join(tmpdir(), "polli-deploy-captions-"));
        const uploadUrl = "https://asset-upload.example.invalid";
        try {
            writeFileSync(join(dir, "index.html"), "<video></video>");
            writeFileSync(join(dir, "captions.VTT"), "WEBVTT\n\n");
            const captions = collectSiteFiles(dir).find(
                (file) => file.path === "/captions.VTT",
            );
            if (!captions) throw new Error("missing captions fixture");

            setKeyOverride("sk_test");
            setOutputMode("json");
            vi.spyOn(process.stdout, "write").mockImplementation(() => true);
            vi.spyOn(process.stderr, "write").mockImplementation(() => true);
            const fetch = vi.fn(async (url: string, init: RequestInit) => {
                if (url.endsWith("/account/sites/demo/upload"))
                    return Response.json({
                        uploadUrl,
                        jwt: "upload-token",
                        buckets: [[captions.hash]],
                    });
                if (url === uploadUrl) return Response.json({ success: true });
                if (
                    url.endsWith("/account/sites/demo") &&
                    init.method === "PUT"
                )
                    return Response.json({
                        name: "demo",
                        url: "https://demo.example.invalid",
                    });
                throw new Error(`unexpected URL: ${url}`);
            });
            vi.stubGlobal("fetch", fetch);

            await sitesCommand.parseAsync(["deploy", dir, "--name", "demo"], {
                from: "user",
            });

            const upload = fetch.mock.calls.find(([url]) => url === uploadUrl);
            if (!(upload?.[1].body instanceof FormData))
                throw new Error("missing multipart upload");
            const part = upload[1].body.get(captions.hash);
            if (!(part instanceof Blob))
                throw new Error("missing caption part");
            expect(part.type).toBe("text/vtt");
            expect(Buffer.from(await part.text(), "base64").toString()).toBe(
                "WEBVTT\n\n",
            );
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
