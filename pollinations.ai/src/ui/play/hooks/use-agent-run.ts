import { useAgentChat } from "../AgentChat";
import type { VideoReference } from "../connect-draft";
import { agentAttachments, takesFileLinks } from "../model-abilities";
import { uploadReference } from "../playground-audio";
import type { GenerationSession } from "./use-generation-run";
import {
    REFERENCE_MEDIA_ORDER,
    type ReferenceMedia,
} from "./use-reference-uploads";

/** The model fields an agent run reads. */
export type AgentRunModel = Parameters<typeof agentAttachments>[0] &
    Parameters<typeof takesFileLinks>[0] & { id: string };

/**
 * The media kinds shown in the mixed-media queue: an agent's audio and
 * video attachments (its images have their own picker), or a video model's
 * references.
 */
export function agentQueueMedia(
    isAgent: boolean,
    agentKinds: ReferenceMedia[],
    videoReferenceMedia: ReferenceMedia[],
): ReferenceMedia[] {
    return isAgent
        ? REFERENCE_MEDIA_ORDER.filter(
              (media) => media !== "image" && agentKinds.includes(media),
          )
        : videoReferenceMedia;
}

/** The files attached to the next agent message, images first. */
export function agentAttachmentFiles(
    agentKinds: ReferenceMedia[],
    queueMedia: ReferenceMedia[],
    referenceImages: File[],
    referenceQueue: VideoReference[],
): File[] {
    return [
        ...(agentKinds.includes("image") ? referenceImages : []),
        ...referenceQueue
            .filter(({ media }) => queueMedia.includes(media))
            .map(({ file }) => file),
    ];
}

export type UseAgentRunOptions = {
    isAgent: boolean;
    model: AgentRunModel | undefined;
    session: GenerationSession | null;
    referenceImages: File[];
    referenceQueue: VideoReference[];
    /** A video model's reference kinds, for the shared queue. */
    videoReferenceMedia: ReferenceMedia[];
    /** Drops the attachments once they have been sent with a message. */
    clearAttachments: () => void;
};

/**
 * The Agent tab's run: the conversation (useAgentChat owns the turns), the
 * attachments gathered for the next message, and Send/Stop. An agent takes
 * audio and video links like the Video tab's references.
 */
export function useAgentRun({
    isAgent,
    model: currentModel,
    session,
    referenceImages,
    referenceQueue,
    videoReferenceMedia,
    clearAttachments,
}: UseAgentRunOptions) {
    const linkImages =
        isAgent && !!currentModel && takesFileLinks(currentModel);
    const agentChat = useAgentChat(
        isAgent ? currentModel?.id : undefined,
        async (file) => {
            if (!session) throw new Error("Connect to attach images.");
            return uploadReference(session.client, file, session.referenceUrls);
        },
        linkImages,
    );
    const agentKinds =
        isAgent && currentModel ? agentAttachments(currentModel) : [];
    const queueMedia = agentQueueMedia(
        isAgent,
        agentKinds,
        videoReferenceMedia,
    );
    const agentFiles = isAgent
        ? agentAttachmentFiles(
              agentKinds,
              queueMedia,
              referenceImages,
              referenceQueue,
          )
        : [];

    function sendToAgent() {
        if (agentChat.busy) return agentChat.stop();
        agentChat.send(agentChat.draft.trim(), agentFiles);
        clearAttachments();
    }

    return {
        agentChat,
        linkImages,
        agentKinds,
        queueMedia,
        agentFiles,
        sendToAgent,
    };
}
