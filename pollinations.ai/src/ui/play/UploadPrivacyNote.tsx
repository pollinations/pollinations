import { InlineLink, Text } from "@pollinations/ui";
import { Link } from "@tanstack/react-router";
import { ENTER_URL } from "../../config";

export function UploadPrivacyNote({ id }: { id?: string }) {
    return (
        <Text id={id} size="xs" tone="muted">
            Uploaded files are public and kept for 30 days. Manage them in{" "}
            <InlineLink
                href={`${ENTER_URL}/media`}
                target="_blank"
                rel="noopener noreferrer"
            >
                Media
            </InlineLink>
            .{" "}
            <InlineLink
                as={Link}
                to="/privacy"
                target="_blank"
                rel="noopener noreferrer"
            >
                Privacy
            </InlineLink>
        </Text>
    );
}
