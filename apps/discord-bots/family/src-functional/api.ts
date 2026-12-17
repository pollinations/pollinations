import axios from "axios";
import debug from "debug";
import { NetworkTimeoutError } from "./errors";
import type { ApiMessage, GenerateTextWithHistory } from "./types";

const log = debug("app:api");

// Timeout duration in milliseconds
const API_TIMEOUT_MS = 50000; // 50 seconds
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB

/**
 * Create a text generation function for the Pollinations API
 */
export const createGenerateTextWithHistory = (
    baseUrl: string,
    timeoutMs: number = API_TIMEOUT_MS,
): GenerateTextWithHistory => {
    log("API Client created with baseUrl: %s", baseUrl);

    // No rate limiting needed - let the API handle concurrent requests

    /**
     * Generate text using conversation history
     */
    return async (messages: ApiMessage[], model: string): Promise<string> => {
        const url = `${baseUrl}/chat/completions`;
        const apiMessages = [...messages];

        const requestData = { model, messages: apiMessages };

        // Log equivalent curl command for debugging
        const curlCommand = `curl -X POST ${url} \\
  -H "Content-Type: application/json" \\
  -d '${JSON.stringify(requestData, null, 2)}'`;

        log("Equivalent curl command:\n%s", curlCommand);

        const controller = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, timeoutMs);

        try {
            const response = await axios.post(url, requestData, {
                headers: {
                    "Referer": "roblox",
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${process.env.TEXT_POLLINATIONS_TOKEN}`,
                },
                signal: controller.signal,
                timeout: timeoutMs,
                maxRedirects: 0,
                maxContentLength: MAX_RESPONSE_BYTES,
            });

            return response.data.choices[0].message.content;
        } catch (error: any) {
            // Handle timeout errors
            if (
                timedOut ||
                error?.code === "ECONNABORTED" ||
                error?.message?.includes("Request timed out")
            ) {
                log(
                    "Request timed out after %dms, waiting 60s before next request",
                    timeoutMs,
                );
                await new Promise((resolve) => setTimeout(resolve, 60000));
                throw new NetworkTimeoutError(timeoutMs);
            }

            // Handle all other API errors - return empty string instead of throwing
            log("API request failed for model %s: %s", model, error.message);

            // Log response body if available (for HTTP errors like 502)
            if (error.response) {
                log("HTTP Error Status: %d", error.response.status);
                log("HTTP Error Headers: %O", error.response.headers);
                if (error.response.data) {
                    log("HTTP Error Response Body: %O", error.response.data);
                }
            } else if (error.request) {
                log("No response received. Request details: %O", error.request);
            }

            await new Promise((resolve) => setTimeout(resolve, 60000)); // Wait before next request
            return ""; // Return empty string for non-timeout errors
        } finally {
            clearTimeout(timer);
        }
    };
};
