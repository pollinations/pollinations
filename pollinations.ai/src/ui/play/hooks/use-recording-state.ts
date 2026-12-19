import { useState } from "react";

export type UseRecordingStateValue = {
    recordingAudio: boolean;
    recordingVideo: boolean;
    /** True while either recorder is capturing. */
    recording: boolean;
    setRecordingAudio: (recording: boolean) => void;
    setRecordingVideo: (recording: boolean) => void;
};

/** Busy flags for the audio and video recorders, and their union. */
export function useRecordingState(): UseRecordingStateValue {
    const [recordingAudio, setRecordingAudio] = useState(false);
    const [recordingVideo, setRecordingVideo] = useState(false);
    return {
        recordingAudio,
        recordingVideo,
        recording: recordingAudio || recordingVideo,
        setRecordingAudio,
        setRecordingVideo,
    };
}
