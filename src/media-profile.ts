/**
 * The iPhone, described to Jellyfin as accurately as we can.
 *
 * Jellyfin decides direct play / remux / transcode by matching each file
 * against this profile, so this object IS the quality policy. The house rule
 * (movies-tv/CLAUDE.md): never sacrifice quality for compatibility. That
 * means the profile must claim everything the phone really plays, so that
 * Jellyfin only ever does the least it can:
 *
 *   - MP4/MOV with H.264 or HEVC (8/10-bit, SDR/HDR10/HDR10+/HLG, Dolby
 *     Vision 5 and 8.x) and AAC/AC3/EAC3/ALAC/MP3/FLAC audio: direct play,
 *     the file's own bytes.
 *   - The same streams in MKV: Jellyfin cannot direct-play the container, so
 *     it remuxes to fMP4 HLS. The transcoding profile lists hevc AND h264 and
 *     copy is allowed, so the video stream is COPIED, not re-encoded.
 *   - TrueHD / DTS / DTS-HD / Opus default audio: not playable on iOS, so
 *     that one audio stream is transcoded (to AAC) while the video is copied.
 *   - Image subtitles (PGS, VobSub, DVB) are the only subtitles that are
 *     burned in, and only when that track is the one being shown. Text
 *     subtitles are delivered as WebVTT inside the HLS stream, or as a
 *     sidecar file for direct play.
 *   - Video is re-encoded only when the phone truly cannot decode it: AV1 on
 *     phones without an AV1 decoder (claimed as unsupported to be safe on
 *     every phone in the house), Dolby Vision profile 7 with an enhancement
 *     layer, and over-budget streams when away from home.
 *
 * Track choice is never made here. Audio and subtitle indexes are passed to
 * Jellyfin only when the person picked one, so the file's own defaults rule.
 */

export interface ProfileCondition {
  Condition: 'Equals' | 'NotEquals' | 'LessThanEqual' | 'GreaterThanEqual' | 'EqualsAny';
  Property: string;
  Value: string;
  IsRequired: boolean;
}

export interface DeviceProfile {
  Name: string;
  MaxStreamingBitrate: number;
  MaxStaticBitrate: number;
  MusicStreamingTranscodingBitrate: number;
  DirectPlayProfiles: Array<{ Container: string; Type: 'Video' | 'Audio'; VideoCodec?: string; AudioCodec?: string }>;
  TranscodingProfiles: Array<Record<string, unknown>>;
  ContainerProfiles: unknown[];
  CodecProfiles: Array<{ Type: string; Codec?: string; Conditions: ProfileCondition[]; ApplyConditions?: ProfileCondition[] }>;
  SubtitleProfiles: Array<{ Format: string; Method: 'Encode' | 'Embed' | 'External' | 'Hls' | 'Drop' }>;
}

/** Audio an iPhone (AVPlayer and Safari) decodes natively. */
export const IPHONE_AUDIO = ['aac', 'ac3', 'eac3', 'alac', 'mp3', 'flac'];
/** Audio the HLS remux may carry as-is (fMP4 segments). FLAC/ALAC are
 *  left out: Safari's HLS support for them inside fMP4 is unreliable. */
const HLS_AUDIO = ['aac', 'eac3', 'ac3', 'mp3'];

/**
 * Dynamic range types the phone displays correctly.
 *
 * DOVI (profile 5) and the profile 8.x variants are decoded natively by
 * AVFoundation. DOVIInvalid is a profile 8 stream whose RPU Jellyfin could
 * not validate; its base layer is plain HDR10, so claiming it keeps the video
 * copied rather than re-encoded (the survey flags it for a device test).
 * DOVIWithEL / DOVIWithELHDR10Plus (profile 7 dual layer) are deliberately
 * absent: no Apple device decodes the enhancement layer.
 */
export const IPHONE_RANGES = [
  'SDR', 'HDR10', 'HDR10Plus', 'HLG',
  'DOVI', 'DOVIWithHDR10', 'DOVIWithHDR10Plus', 'DOVIWithHLG', 'DOVIWithSDR', 'DOVIInvalid',
];

/** Subtitles that must be burned in when shown: bitmaps cannot be WebVTT. */
export const IMAGE_SUBTITLES = ['pgssub', 'pgs', 'dvdsub', 'vobsub', 'dvbsub', 'dvb_subtitle', 'xsub'];
const TEXT_SUBTITLES = ['srt', 'subrip', 'vtt', 'webvtt', 'ass', 'ssa', 'mov_text', 'ttml', 'sub', 'smi'];

const cond = (Condition: ProfileCondition['Condition'], Property: string, Value: string, IsRequired = false): ProfileCondition =>
  ({ Condition, Property, Value, IsRequired });

/**
 * @param maxBitrate bits/s Jellyfin may stream. At home this is effectively
 *   unlimited (the LAN carries any remux); away it is the upload budget.
 */
export function iphoneProfile(maxBitrate: number): DeviceProfile {
  const videoCodecs = 'hevc,h264';
  return {
    Name: 'casa iPhone',
    MaxStreamingBitrate: maxBitrate,
    MaxStaticBitrate: maxBitrate,
    MusicStreamingTranscodingBitrate: 384_000,
    DirectPlayProfiles: [
      { Container: 'mp4,m4v,mov', Type: 'Video', VideoCodec: videoCodecs, AudioCodec: IPHONE_AUDIO.join(',') },
    ],
    TranscodingProfiles: [
      {
        // fMP4 HLS: the only HLS flavour that can carry HEVC to an iPhone, and
        // the one that makes a remux a remux (video copied, not re-encoded).
        Container: 'mp4',
        Type: 'Video',
        Protocol: 'hls',
        Context: 'Streaming',
        VideoCodec: videoCodecs,
        // AAC first: it is what a TrueHD/DTS/Opus track is transcoded INTO.
        // eac3/ac3 are listed so they are copied, never transcoded.
        AudioCodec: HLS_AUDIO.join(','),
        MaxAudioChannels: '6',
        MinSegments: 1,
        BreakOnNonKeyFrames: true,
        CopyTimestamps: false,
        EnableSubtitlesInManifest: true,
      },
    ],
    ContainerProfiles: [],
    CodecProfiles: [
      {
        Type: 'Video',
        Codec: 'h264',
        Conditions: [
          // iOS decodes H.264 8-bit 4:2:0 only (High 10 / 4:2:2 are not decodable).
          cond('EqualsAny', 'VideoProfile', 'high|main|baseline|constrained baseline'),
          cond('LessThanEqual', 'VideoBitDepth', '8'),
          cond('LessThanEqual', 'VideoLevel', '52'),
          cond('EqualsAny', 'VideoRangeType', 'SDR'),
          cond('NotEquals', 'IsInterlaced', 'true'),
        ],
      },
      {
        Type: 'Video',
        Codec: 'hevc',
        Conditions: [
          cond('EqualsAny', 'VideoProfile', 'main|main 10'),
          cond('LessThanEqual', 'VideoBitDepth', '10'),
          cond('LessThanEqual', 'VideoLevel', '183'),
          cond('EqualsAny', 'VideoRangeType', IPHONE_RANGES.join('|')),
          // Apple requires the hvc1 (or dvh1) sample entry; Jellyfin rewrites
          // the tag on remux, and these are the tags a direct-played MP4 may carry.
          cond('EqualsAny', 'VideoCodecTag', 'hvc1|dvh1|hev1'),
          cond('NotEquals', 'IsInterlaced', 'true'),
        ],
      },
    ],
    SubtitleProfiles: [
      ...TEXT_SUBTITLES.map((Format) => ({ Format, Method: 'Hls' as const })),
      ...TEXT_SUBTITLES.map((Format) => ({ Format, Method: 'External' as const })),
      { Format: 'mov_text', Method: 'Embed' as const },
      ...IMAGE_SUBTITLES.map((Format) => ({ Format, Method: 'Encode' as const })),
    ],
  };
}

/** What Jellyfin's answer means, in the words the UI uses. */
export type PlayMethod = 'direct' | 'remux' | 'audio_transcode' | 'transcode';

const VIDEO_REASONS = new Set([
  'VideoCodecNotSupported', 'VideoProfileNotSupported', 'VideoLevelNotSupported',
  'VideoResolutionNotSupported', 'VideoBitDepthNotSupported', 'VideoFramerateNotSupported',
  'RefFramesNotSupported', 'AnamorphicVideoNotSupported', 'InterlacedVideoNotSupported',
  'VideoBitrateNotSupported', 'UnknownVideoStreamInfo', 'VideoRangeTypeNotSupported',
  'VideoCodecTagNotSupported', 'ContainerBitrateExceedsLimit', 'SubtitleCodecNotSupported',
]);
const AUDIO_REASONS = new Set([
  'AudioCodecNotSupported', 'AudioChannelsNotSupported', 'AudioProfileNotSupported',
  'AudioSampleRateNotSupported', 'AudioBitDepthNotSupported', 'AudioBitrateNotSupported',
  'UnknownAudioStreamInfo', 'SecondaryAudioNotSupported', 'AudioIsExternal',
]);

/**
 * Classify one Jellyfin MediaSource answer.
 *
 * The transcoding URL is the ground truth for what ffmpeg will do: Jellyfin
 * writes `VideoCodec=` / `AudioCodec=` and, when it can copy, leaves the
 * stream copy flags on. Reasons alone are not enough (a burn-in shows up as
 * SubtitleCodecNotSupported, which forces a video encode).
 */
export function classify(src: {
  SupportsDirectPlay?: boolean;
  SupportsDirectStream?: boolean;
  TranscodingUrl?: string | null;
  TranscodeReasons?: string[] | null;
}): { method: PlayMethod; video_transcoded: boolean; audio_transcoded: boolean; burn_in: boolean; reasons: string[] } {
  // Jellyfin 10.11 leaves the MediaSource field empty and writes the reasons
  // into the transcoding URL instead, so read both.
  let reasons = src.TranscodeReasons ?? [];
  if (reasons.length === 0 && src.TranscodingUrl) {
    const q = src.TranscodingUrl.split('?')[1] ?? '';
    reasons = (new URLSearchParams(q).get('TranscodeReasons') ?? '').split(',').filter(Boolean);
  }
  if (src.SupportsDirectPlay && !src.TranscodingUrl) {
    return { method: 'direct', video_transcoded: false, audio_transcoded: false, burn_in: false, reasons };
  }
  const burn_in = reasons.includes('SubtitleCodecNotSupported');
  const video = reasons.some((r) => VIDEO_REASONS.has(r));
  const audio = reasons.some((r) => AUDIO_REASONS.has(r));
  const method: PlayMethod = video ? 'transcode' : audio ? 'audio_transcode' : 'remux';
  return { method, video_transcoded: video, audio_transcoded: audio, burn_in, reasons };
}
