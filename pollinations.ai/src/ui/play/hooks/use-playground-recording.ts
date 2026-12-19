import { useState } from "react";

/** Whether either recorder is capturing right now. */
export function recordingInProgress(audio: boolean, video: boolean): boolean {
    return audio || video;
}

/**
 * Whether the audio or video recorder is busy. The recorders themselves are
 * @pollinations/ui components (AudioInput, VideoRecorder), which report
 * through onBusyChange; that package exports no recording hook, so the busy
 * state stays local to Play. One flag per recorder, because each disables
 * the other while it captures.
 */
export function usePlaygroundRecording() {
    const [recordingAudio, setRecordingAudio] = useState(false);
    const [recordingVideo, setRecordingVideo] = useState(false);
    const recording = recordingInProgress(recordingAudio, recordingVideo);
    return {
        recordingAudio,
        setRecordingAudio,
        recordingVideo,
        setRecordingVideo,
        recording,
    };
}
