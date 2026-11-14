use crate::{err_resp, AppState};
use axum::{
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    response::Response,
    Json,
};
use serde::{Deserialize, Serialize};
use std::{path::Path, process::Stdio, sync::Arc, time::Duration};
use tokio::io::AsyncReadExt;

#[derive(Deserialize)]
pub struct PreviewQuery {
    path: String,
}

#[derive(Debug, Serialize)]
pub struct AudioPreview {
    duration: f64,
    peaks: Vec<f32>,
    name: String,
}

async fn preview(path: &Path) -> Result<AudioPreview, Response> {
    let probe = tokio::time::timeout(
        Duration::from_secs(20),
        crate::storage::local_media_command("ffprobe")
            .args([
                "-v",
                "error",
                "-select_streams",
                "a:0",
                "-show_entries",
                "format=duration:stream=duration",
                "-of",
                "json",
            ])
            .arg(path)
            .output(),
    )
    .await
    .map_err(|_| err_resp(StatusCode::GATEWAY_TIMEOUT, "读取音频信息超时"))?
    .map_err(|_| err_resp(StatusCode::SERVICE_UNAVAILABLE, "音频预览暂时不可用"))?;
    let data: serde_json::Value = serde_json::from_slice(&probe.stdout)
        .map_err(|_| err_resp(StatusCode::BAD_REQUEST, "无法读取这份音频"))?;
    let duration = data
        .pointer("/format/duration")
        .or_else(|| data.pointer("/streams/0/duration"))
        .and_then(|v| v.as_str())
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v > 0.0 && *v <= 21600.0)
        .ok_or_else(|| err_resp(StatusCode::BAD_REQUEST, "无法生成波形，可直接试听原文件"))?;
    if !probe.status.success()
        || data
            .get("streams")
            .and_then(|v| v.as_array())
            .is_none_or(|v| v.is_empty())
    {
        return Err(err_resp(StatusCode::BAD_REQUEST, "文件中没有音轨"));
    }
    let mut command = crate::storage::local_media_command("ffmpeg");
    command
        .args(["-v", "error", "-nostdin", "-i"])
        .arg(path)
        .args([
            "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = command
        .spawn()
        .map_err(|_| err_resp(StatusCode::SERVICE_UNAVAILABLE, "音频预览暂时不可用"))?;
    let mut output = child.stdout.take().unwrap();
    let work = async {
        let mut peaks = vec![0.0f32; 640];
        let samples_per_bar = (duration * 8000.0 / 640.0).ceil().max(1.0) as u64;
        let mut sample_index = 0u64;
        let mut buffer = [0u8; 65536];
        let mut pending: Option<u8> = None;
        loop {
            let count = output
                .read(&mut buffer)
                .await
                .map_err(|_| err_resp(StatusCode::BAD_REQUEST, "波形读取中断"))?;
            if count == 0 {
                break;
            }
            let mut index = 0;
            if let Some(first) = pending.take() {
                let value = i16::from_le_bytes([first, buffer[0]]) as f32 / 32768.0;
                let bin = (sample_index / samples_per_bar).min(639) as usize;
                peaks[bin] = peaks[bin].max(value.abs());
                sample_index += 1;
                index = 1;
            }
            while index + 1 < count {
                let value = i16::from_le_bytes([buffer[index], buffer[index + 1]]) as f32 / 32768.0;
                let bin = (sample_index / samples_per_bar).min(639) as usize;
                peaks[bin] = peaks[bin].max(value.abs());
                sample_index += 1;
                index += 2;
            }
            if index < count {
                pending = Some(buffer[index]);
            }
        }
        let status = child
            .wait()
            .await
            .map_err(|_| err_resp(StatusCode::BAD_REQUEST, "无法生成波形"))?;
        if !status.success() || sample_index == 0 {
            return Err(err_resp(
                StatusCode::BAD_REQUEST,
                "无法生成波形，可直接试听原文件",
            ));
        }
        Ok(AudioPreview {
            duration,
            peaks,
            name: path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into(),
        })
    };
    tokio::time::timeout(Duration::from_secs(90), work)
        .await
        .map_err(|_| {
            err_resp(
                StatusCode::GATEWAY_TIMEOUT,
                "波形生成超时，可直接试听原文件",
            )
        })?
}

pub async fn waveform(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<PreviewQuery>,
) -> Result<Json<AudioPreview>, Response> {
    let user = state.require_service(&headers, "toolbox").await?;
    state.require_service(&headers, "drive").await?;
    let root = state.storage_root.join("users").join(&user.storage_dir);
    let path = crate::storage::safe_user_input(&root, &query.path).await?;
    Ok(Json(preview(&path).await?))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn waveform_contains_real_bounded_audio_peaks() {
        let root = crate::storage::test_dir("waveform").await;
        let path = root.join("signal.wav");
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36u32 + 16000).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&8000u32.to_le_bytes());
        wav.extend_from_slice(&16000u32.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&16000u32.to_le_bytes());
        for n in 0..8000 {
            let sample = if n < 4000 {
                (n as f32 * 0.3).sin() * 16000.0
            } else {
                0.0
            };
            wav.extend_from_slice(&(sample as i16).to_le_bytes());
        }
        tokio::fs::write(&path, wav).await.unwrap();
        let view = preview(&path).await.unwrap();
        assert!((view.duration - 1.0).abs() < 0.01);
        assert_eq!(view.peaks.len(), 640);
        assert!(view.peaks[..280].iter().any(|value| *value > 0.4));
        assert!(view.peaks[350..].iter().all(|value| *value < 0.01));
        tokio::fs::remove_dir_all(root).await.unwrap();
    }
}
