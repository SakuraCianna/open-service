pub fn supported(mode: &str) -> bool {
    matches!(mode, "audio_original" | "wav_applio" | "flac" | "mp4_best")
        || mp3_bitrate(mode).is_some()
}

pub fn mp3_bitrate(mode: &str) -> Option<&'static str> {
    match mode {
        "mp3_128k" => Some("128k"),
        "mp3_192k" => Some("192k"),
        "mp3_256k" => Some("256k"),
        "mp3_320k" => Some("320k"),
        _ => None,
    }
}

pub fn original_extension(codec: &str) -> &'static str {
    match codec {
        "aac" | "alac" => "m4a",
        "opus" => "opus",
        "vorbis" => "ogg",
        "mp3" => "mp3",
        "flac" => "flac",
        "pcm_s16le" | "pcm_s24le" | "pcm_s32le" | "pcm_f32le" | "pcm_f64le"
        | "pcm_u8" | "pcm_alaw" | "pcm_mulaw" => "wav",
        _ => "mka",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_explicit_modes_and_bitrates_are_supported() {
        for (mode, bitrate) in [("mp3_128k", "128k"), ("mp3_192k", "192k"),
                                ("mp3_256k", "256k"), ("mp3_320k", "320k")] {
            assert!(supported(mode));
            assert_eq!(mp3_bitrate(mode), Some(bitrate));
        }
        for mode in ["audio_original", "wav_applio", "flac", "mp4_best"] {
            assert!(supported(mode));
            assert_eq!(mp3_bitrate(mode), None);
        }
        for mode in ["", "mp3", "mp3_0k", "mp3_999k", "mp3_192k -y", "../../mp3_128k"] {
            assert!(!supported(mode));
        }
    }

    #[test]
    fn codec_names_only_choose_fixed_container_extensions() {
        for (codec, extension) in [("aac", "m4a"), ("alac", "m4a"), ("opus", "opus"),
                                  ("mp3", "mp3"), ("vorbis", "ogg"), ("flac", "flac"),
                                  ("pcm_s16le", "wav"), ("pcm_f32le", "wav"),
                                  ("pcm_s16be", "mka"), ("unknown", "mka"),
                                  ("../../outside", "mka")] {
            assert_eq!(original_extension(codec), extension);
        }
    }
}
