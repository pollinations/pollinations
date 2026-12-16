const INPUT_NAME_RE = /^input(\d+)$/;

// Multi-file playlist/segment output extensions that fan out extra files on disk.
const BLOCKED_OUTPUT_EXTENSIONS = new Set(["m3u8", "mpd"]);

// FFmpeg muxers/demuxers that read arbitrary paths, synthesize unbounded streams,
// or write multiple files bypassing single-file limits.
const BLOCKED_FORMATS = new Set([
    "concat",
    "dash",
    "data",
    "fifo",
    "hls",
    "image2",
    "image2pipe",
    "lavfi",
    "null",
    "segment",
    "ssegment",
    "stream_segment",
    "tee",
]);

// FFmpeg options that read external files, write sidecar/extra files, or
// override protocol restrictions.
const BLOCKED_OPTIONS = new Set([
    "-chunk_start_index",
    "-dump_attachment",
    "-f_strict",
    "-filter_complex_script",
    "-filter_script",
    "-hls_enc_key_url",
    "-hls_fmp4_init_filename",
    "-hls_key_info_file",
    "-hls_segment_filename",
    "-init_seg_name",
    "-master_pl_name",
    "-media_seg_name",
    "-passlogfile",
    "-progress",
    "-protocol_blacklist",
    "-protocol_whitelist",
    "-report",
    "-safe",
    "-sdp_file",
    "-segment_list",
    "-var_stream_map",
    "-vstats",
    "-vstats_file",
]);

// Known zero-argument boolean FFmpeg options so a following non-flag token
// is caught as an unexpected positional output path.
const BOOLEAN_OPTIONS = new Set([
    "-an",
    "-copyts",
    "-dn",
    "-ignore_unknown",
    "-n",
    "-re",
    "-shortest",
    "-sn",
    "-start_at_zero",
    "-vn",
    "-y",
]);

const PROTOCOL_PREFIX_RE =
    /(?:^|[\s,'"=])(?:file|subfile|concat|pipe|fd|crypto|data|http|https|ftp|tcp|udp|tls|rtmp|rtsp|rtp|srt|mmsh|mmst|gopher|async|cache|prompeg|tee):/i;

const FORBIDDEN_PATH_RE =
    /(?:^\/|^~|\.\.|\/(?:etc|proc|sys|dev|work|tmp|var|usr|bin|sbin|lib|home|root)(?:\/|$))/i;

const FILTER_FILE_ACCESS_RE =
    /(?:^|[,;\s])(?:a?movie|subtitles|ass|lut3d|haldclut|a?sendcmd)\s*=|\b(?:textfile|fontfile|filename|commands)\s*=/i;

function normalizeOptionName(arg) {
    // Strip stream specifiers like -filter_script:v or -dump_attachment:0.
    const colon = arg.indexOf(":");
    return (colon === -1 ? arg : arg.slice(0, colon)).toLowerCase();
}

export function validateFfmpegOutputExtension(outputExtension) {
    if (BLOCKED_OUTPUT_EXTENSIONS.has(outputExtension.toLowerCase())) {
        return `Output format '${outputExtension}' is not supported`;
    }
    return null;
}

export function validateFfmpegArgs(args, sourceCount) {
    let inputCount = 0;
    let expectValueFor = null;

    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];

        if (arg.includes("\0")) {
            return "FFmpeg arguments must not contain null bytes";
        }

        if (expectValueFor !== null) {
            if (expectValueFor === "-i") {
                const match = INPUT_NAME_RE.exec(arg);
                if (!match) {
                    return "Each -i input must reference a downloaded source (input0, input1, ...)";
                }
                const index = Number(match[1]);
                if (
                    !Number.isSafeInteger(index) ||
                    index < 0 ||
                    index >= sourceCount
                ) {
                    return `Input '${arg}' is out of range for ${sourceCount} source(s)`;
                }
                inputCount += 1;
            } else if (
                expectValueFor === "-f" ||
                expectValueFor === "-format"
            ) {
                if (BLOCKED_FORMATS.has(arg.toLowerCase())) {
                    return `FFmpeg format '${arg}' is not allowed`;
                }
            } else {
                if (
                    PROTOCOL_PREFIX_RE.test(arg) ||
                    FORBIDDEN_PATH_RE.test(arg) ||
                    FILTER_FILE_ACCESS_RE.test(arg)
                ) {
                    return "FFmpeg argument contains a disallowed path or protocol";
                }
            }
            expectValueFor = null;
            continue;
        }

        if (!arg.startsWith("-") || arg === "-") {
            return "Unexpected positional argument in FFmpeg args; omit output paths";
        }

        const option = normalizeOptionName(arg);
        if (BLOCKED_OPTIONS.has(option)) {
            return `FFmpeg option '${option}' is not allowed`;
        }

        if (BOOLEAN_OPTIONS.has(option)) {
            continue;
        }

        expectValueFor = option;
    }

    if (expectValueFor !== null) {
        return `FFmpeg option '${expectValueFor}' is missing a value`;
    }

    if (inputCount === 0) {
        return "FFmpeg args must include at least one -i input";
    }

    return null;
}
