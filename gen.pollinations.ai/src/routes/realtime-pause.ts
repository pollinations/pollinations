import { assertGenerationRunning } from "@shared/generation-pause.ts";

/** One check per second while open. Audio frames continue in wire order. */
export function watchRealtimePause(
    env: CloudflareBindings,
    socket: WebSocket,
    onPause: () => void,
): void {
    let timer = setTimeout(check, 1000);
    async function check() {
        if (socket.readyState !== WebSocket.OPEN) return;
        try {
            await assertGenerationRunning(env);
        } catch {
            if (socket.readyState === WebSocket.OPEN) onPause();
            return;
        }
        if (socket.readyState === WebSocket.OPEN)
            timer = setTimeout(check, 1000);
    }
    const stop = () => clearTimeout(timer);
    socket.addEventListener("close", stop, { once: true });
    socket.addEventListener("error", stop, { once: true });
}
