use std::{io, process::ExitStatus, sync::{Arc, atomic::{AtomicBool, Ordering}}, time::{Duration, Instant}};

use dashmap::DashMap;
use serde_json::Value;
use tokio::{io::{AsyncRead, AsyncReadExt}, process::Command, sync::watch};

use super::DownloadExtractTask;

pub(super) const CANCELLED: &str = "下载已取消";
const PROGRESS_PREFIX: &[u8] = b"OPEN_SERVICE_PROGRESS:";
const MAX_LINE: usize = 16 * 1024;
const MAX_CAPTURE: usize = 64 * 1024;

#[derive(Debug)]
pub(super) struct DownloadControl {
    sender: watch::Sender<bool>,
    process_cleanup_failed: AtomicBool,
}

impl DownloadControl {
    pub(super) fn new() -> Arc<Self> {
        Arc::new(Self { sender: watch::channel(false).0, process_cleanup_failed: AtomicBool::new(false) })
    }

    pub(super) fn cancel(&self) { self.sender.send_replace(true); }
    pub(super) fn is_cancelled(&self) -> bool { *self.sender.borrow() }
    pub(super) fn cleanup_failed(&self) -> bool { self.process_cleanup_failed.load(Ordering::Relaxed) }

    pub(super) async fn cancelled(&self) {
        let mut receiver = self.sender.subscribe();
        let _ = receiver.wait_for(|cancelled| *cancelled).await;
    }
}

#[derive(Clone)]
pub(super) struct TaskRun {
    tasks: Arc<DashMap<String, DownloadExtractTask>>,
    id: String,
    pub(super) control: Arc<DownloadControl>,
}

impl TaskRun {
    pub(super) fn new(tasks: Arc<DashMap<String, DownloadExtractTask>>, task: &DownloadExtractTask) -> Self {
        Self { tasks, id: task.id.clone(), control: task.control.clone() }
    }

    pub(super) async fn wait<T>(&self, future: impl std::future::Future<Output = T>) -> Result<T, String> {
        tokio::select! {
            biased;
            _ = self.control.cancelled() => Err(CANCELLED.into()),
            result = future => Ok(result),
        }
    }

    pub(super) fn phase(&self, phase: &str) -> Result<(), String> {
        let mut task = self.tasks.get_mut(&self.id).ok_or_else(|| CANCELLED.to_string())?;
        if self.control.is_cancelled() || !matches!(task.status.as_str(), "queued" | "running") {
            return Err(CANCELLED.into());
        }
        task.status = "running".into();
        task.phase = phase.into();
        task.cancellable = phase != "saving";
        task.progress_percent = None;
        task.speed_bytes_per_sec = None;
        task.eta_seconds = None;
        if phase == "downloading" {
            task.downloaded_bytes = 0;
            task.total_bytes = None;
        }
        Ok(())
    }

    pub(super) fn progress(&self, value: DownloadProgress) {
        if let Some(mut task) = self.tasks.get_mut(&self.id) {
            if task.status != "running" || task.phase == "saving" || self.control.is_cancelled() { return; }
            task.phase = "downloading".into();
            task.downloaded_bytes = value.downloaded;
            task.total_bytes = value.total;
            task.progress_percent = value.percent;
            task.speed_bytes_per_sec = value.speed;
            task.eta_seconds = value.eta;
        }
    }

    pub(super) fn cleanup_warning(&self) {
        if let Some(mut task) = self.tasks.get_mut(&self.id) {
            task.detail = Some("Temporary task files could not be removed".into());
        }
    }
}

#[derive(Debug)]
pub(super) struct DownloadProgress {
    pub(super) downloaded: u64,
    pub(super) total: Option<u64>,
    pub(super) percent: Option<f64>,
    pub(super) speed: Option<f64>,
    pub(super) eta: Option<f64>,
}

impl DownloadProgress {
    pub(super) fn new(downloaded: u64, total: Option<u64>, speed: Option<f64>, eta: Option<f64>) -> Self {
        let total = total.filter(|value| *value > 0);
        let speed = speed.filter(|value| value.is_finite() && *value > 0.0);
        let percent = total.map(|total| (downloaded as f64 / total as f64 * 100.0).clamp(0.0, 100.0));
        let eta = total.and_then(|total| {
            if downloaded > total { return None; }
            eta.filter(|value| value.is_finite() && *value >= 0.0)
                .or_else(|| speed.map(|speed| (total - downloaded) as f64 / speed))
        });
        Self { downloaded, total, percent, speed, eta }
    }
}

fn parse_progress(line: &[u8]) -> Option<DownloadProgress> {
    let json = line.strip_prefix(PROGRESS_PREFIX)?;
    let value: Value = serde_json::from_slice(json).ok()?;
    let downloaded = value.get("downloaded_bytes")?.as_u64()?;
    Some(DownloadProgress::new(downloaded, value.get("total_bytes").and_then(Value::as_u64),
        value.get("speed").and_then(Value::as_f64), value.get("eta").and_then(Value::as_f64)))
}

pub(super) const YTDLP_TEMPLATE: &str = "download:OPEN_SERVICE_PROGRESS:{\"downloaded_bytes\":%(progress.downloaded_bytes)j,\"total_bytes\":%(progress.total_bytes|null)j,\"speed\":%(progress.speed|null)j,\"eta\":%(progress.eta|null)j}";

pub(super) struct TransferMeter {
    started: Instant,
    published: Instant,
    total: Option<u64>,
}

impl TransferMeter {
    pub(super) fn new(total: Option<u64>) -> Self {
        Self { started: Instant::now(), published: Instant::now(), total }
    }

    pub(super) fn publish(&mut self, run: &TaskRun, downloaded: u64, finished: bool) {
        if !finished && self.published.elapsed() < Duration::from_millis(250) { return; }
        self.published = Instant::now();
        let elapsed = self.started.elapsed().as_secs_f64();
        let speed = (elapsed > 0.0).then_some(downloaded as f64 / elapsed);
        run.progress(DownloadProgress::new(downloaded, self.total, speed, None));
    }
}

pub(super) struct ProcessOutput {
    pub(super) status: ExitStatus,
    pub(super) stdout: Vec<u8>,
}

#[derive(Debug)]
pub(super) enum ProcessError { Io(io::Error), Cancelled, TimedOut, TerminationFailed }

struct ProcessGroup(Option<u32>);

impl ProcessGroup {
    fn kill(&self) {
        #[cfg(unix)]
        if let Some(pid) = self.0 {
            // Only groups created with process_group(0) below are owned here.
            unsafe { libc::kill(-(pid as i32), libc::SIGKILL); }
        }
    }

    async fn wait_gone(&mut self) -> bool {
        #[cfg(unix)]
        if let Some(pid) = self.0 {
            for _ in 0..200 {
                if unsafe { libc::kill(-(pid as i32), 0) } == -1
                    && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
                    self.0 = None;
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            return false;
        }
        self.0 = None;
        true
    }
}

impl Drop for ProcessGroup { fn drop(&mut self) { self.kill(); } }

async fn read_stream(mut reader: impl AsyncRead + Unpin, run: &TaskRun, progress: bool, capture: bool) -> io::Result<Vec<u8>> {
    let mut captured = Vec::new();
    let mut line = Vec::new();
    let mut overflow = false;
    let mut buffer = [0; 4096];
    let mut last_progress = Instant::now() - Duration::from_secs(1);
    loop {
        let count = reader.read(&mut buffer).await?;
        if count == 0 { break; }
        for &byte in &buffer[..count] {
            if byte == b'\n' {
                if !overflow {
                    let parsed = progress.then(|| parse_progress(&line)).flatten();
                    if let Some(value) = parsed {
                        if last_progress.elapsed() >= Duration::from_millis(200)
                            || value.total == Some(value.downloaded) {
                            run.progress(value);
                            last_progress = Instant::now();
                        }
                    } else if capture && !line.starts_with(PROGRESS_PREFIX) && captured.len() + line.len() < MAX_CAPTURE {
                        captured.extend_from_slice(&line);
                        captured.push(b'\n');
                    }
                }
                line.clear(); overflow = false;
            } else if line.len() < MAX_LINE { line.push(byte); } else { overflow = true; }
        }
    }
    if capture && !overflow && !line.starts_with(PROGRESS_PREFIX) && captured.len() + line.len() <= MAX_CAPTURE {
        captured.extend_from_slice(&line);
    }
    Ok(captured)
}

pub(super) async fn run_process(command: &mut Command, run: &TaskRun, duration: Duration, progress: bool) -> Result<ProcessOutput, ProcessError> {
    if run.control.is_cancelled() { return Err(ProcessError::Cancelled); }
    #[cfg(unix)]
    command.process_group(0);
    command.kill_on_drop(true).stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
    let mut child = command.spawn().map_err(ProcessError::Io)?;
    let mut group = ProcessGroup(child.id());
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let outcome = tokio::select! {
        biased;
        _ = run.control.cancelled() => Err(ProcessError::Cancelled),
        _ = tokio::time::sleep(duration) => Err(ProcessError::TimedOut),
        result = async {
            let (stdout, _, status) = tokio::try_join!(read_stream(stdout, run, progress, true), read_stream(stderr, run, progress, false), child.wait())?;
            Ok::<_, io::Error>(ProcessOutput { status, stdout })
        } => result.map_err(ProcessError::Io),
    };
    group.kill();
    if outcome.is_err() {
        let _ = child.start_kill();
        let _ = child.wait().await;
    }
    if !group.wait_gone().await {
        run.control.process_cleanup_failed.store(true, Ordering::Relaxed);
        return Err(ProcessError::TerminationFailed);
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;

    fn fixture() -> TaskRun {
        let tasks = Arc::new(DashMap::new());
        let task = DownloadExtractTask {
            id:"fixture-download".into(), user_email:"owner@example.test".into(), url:"https://example.test/audio".into(),
            format_mode:"audio_original".into(), target_folder:"downloads".into(), status:"running".into(), phase:"resolving".into(),
            progress_percent:None, downloaded_bytes:0, total_bytes:None, speed_bytes_per_sec:None, eta_seconds:None, cancellable:true,
            control:DownloadControl::new(), progress_msg:String::new(), progress_code:String::new(), progress_params:serde_json::json!({}),
            detail:None, output_file:None, created_at:1,
        };
        let run = TaskRun::new(tasks.clone(), &task);
        tasks.insert(task.id.clone(), task);
        run
    }

    #[test]
    fn download_progress_uses_exact_totals_and_rejects_malformed_values() {
        let progress = parse_progress(br#"OPEN_SERVICE_PROGRESS:{"downloaded_bytes":100,"total_bytes":400,"speed":50,"eta":null}"#).unwrap();
        assert_eq!(progress.percent, Some(25.0));
        assert_eq!(progress.eta, Some(6.0));
        let unknown = parse_progress(br#"OPEN_SERVICE_PROGRESS:{"downloaded_bytes":100,"total_bytes":"NA","total_bytes_estimate":400,"speed":50,"eta":6}"#).unwrap();
        assert_eq!(unknown.downloaded,100); assert_eq!(unknown.speed,Some(50.0));
        assert!(unknown.total.is_none() && unknown.percent.is_none() && unknown.eta.is_none());
        // yt-dlp emits a bare NA for missing numeric fields unless the template
        // explicitly supplies null; the whole progress line would be discarded.
        for field in ["total_bytes", "speed", "eta"] {
            assert!(YTDLP_TEMPLATE.contains(&format!("%(progress.{field}|null)j")));
        }
        let missing = parse_progress(br#"OPEN_SERVICE_PROGRESS:{"downloaded_bytes":1024,"total_bytes":null,"speed":null,"eta":null}"#).unwrap();
        assert_eq!(missing.downloaded,1024);
        assert!(missing.total.is_none() && missing.percent.is_none() && missing.speed.is_none() && missing.eta.is_none());
        assert!(parse_progress(br#"OPEN_SERVICE_PROGRESS:{"downloaded_bytes":1024,"total_bytes":NA,"speed":50,"eta":NA}"#).is_none());
        for line in [br#"OPEN_SERVICE_PROGRESS:{"downloaded_bytes":-1}"#.as_slice(),
                     br#"OPEN_SERVICE_PROGRESS:{"downloaded_bytes":"100"}"#,
                     b"OPEN_SERVICE_PROGRESS:not-json", b"filename.mp3"] {
            assert!(parse_progress(line).is_none());
        }
        let value = DownloadProgress::new(100,Some(0),Some(f64::INFINITY),Some(-2.0));
        assert!(value.percent.is_none() && value.speed.is_none() && value.eta.is_none());
    }

    #[tokio::test]
    async fn progress_streams_drop_oversized_lines_and_keep_file_output_separate() {
        let run = fixture();
        let (mut writer, reader) = tokio::io::duplex(2048);
        let producer = tokio::spawn(async move {
            writer.write_all(&vec![b'x';MAX_LINE*3]).await.unwrap();
            writer.write_all(b"\nOPEN_SERVICE_PROGRESS:{\"downloaded_bytes\":200,\"total_bytes\":400,\"speed\":50,\"eta\":4}\n/workspace/storage/jobs_tmp/fixture.mp3\n").await.unwrap();
        });
        let output = read_stream(reader, &run, true, true).await.unwrap();
        producer.await.unwrap();
        assert_eq!(output,b"/workspace/storage/jobs_tmp/fixture.mp3\n");
        let task = run.tasks.get(&run.id).unwrap();
        assert_eq!(task.progress_percent,Some(50.0));
        assert_eq!(task.phase,"downloading");
        drop(task);
        let (mut writer, reader) = tokio::io::duplex(512);
        writer.write_all(b"private diagnostic\nOPEN_SERVICE_PROGRESS:{\"downloaded_bytes\":400,\"total_bytes\":400}\n").await.unwrap();
        drop(writer);
        assert!(read_stream(reader,&run,true,false).await.unwrap().is_empty());
        assert_eq!(run.tasks.get(&run.id).unwrap().progress_percent,Some(100.0));
    }

    #[tokio::test]
    async fn queued_wait_cancels_before_a_slot_and_progress_cannot_revive_a_cancelled_task() {
        let run = fixture();
        let semaphore = Arc::new(tokio::sync::Semaphore::new(0));
        let waiting = run.clone();
        let worker = tokio::spawn(async move { waiting.wait(semaphore.acquire_owned()).await });
        run.tasks.get_mut(&run.id).unwrap().status = "cancelling".into();
        run.control.cancel();
        assert!(tokio::time::timeout(Duration::from_secs(1),worker).await.unwrap().unwrap().is_err());
        run.progress(DownloadProgress::new(9,Some(10),Some(1.0),Some(1.0)));
        assert_eq!(run.tasks.get(&run.id).unwrap().status,"cancelling");
        assert_eq!(run.tasks.get(&run.id).unwrap().downloaded_bytes,0);
        assert!(run.phase("saving").is_err());
    }

    #[cfg(unix)]
    async fn live_process_check(phase: &str, timeout: bool) {
        let run = fixture(); run.phase(phase).unwrap();
        let root = crate::storage::project_root().join("target/test-data").join(format!("download-process-{}",crate::generate_session_token()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let pid_file = root.join("pids.json");
        let mut command = crate::storage::scoped_command("python3");
        command.args(["-B","-c", "import json,os,subprocess,sys,time; child=subprocess.Popen([sys.executable,'-B','-c','import time; time.sleep(60)']); open(sys.argv[1],'w').write(json.dumps([os.getpid(),child.pid])); time.sleep(60)"])
            .arg(&pid_file);
        let worker_run = run.clone();
        let worker = tokio::spawn(async move { run_process(&mut command,&worker_run,
            if timeout {Duration::from_secs(2)} else {Duration::from_secs(60)},false).await });
        for _ in 0..100 {
            if tokio::fs::try_exists(&pid_file).await.unwrap() {break;}
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let pids: Vec<i32> = serde_json::from_slice(&tokio::fs::read(&pid_file).await.unwrap()).unwrap();
        assert_eq!(unsafe {libc::getpgid(pids[1])},pids[0]);
        if !timeout {run.control.cancel();}
        let result = tokio::time::timeout(Duration::from_secs(5),worker).await.unwrap().unwrap();
        assert!(if timeout {matches!(result,Err(ProcessError::TimedOut))} else {matches!(result,Err(ProcessError::Cancelled))});
        for pid in pids { assert_eq!(unsafe {libc::kill(pid,0)},-1,"Owned process {pid} survived"); }
        assert!(!run.control.cleanup_failed());
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn processing_cancel_reaps_parent_and_descendant_group() { live_process_check("processing",false).await; }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_timeout_reaps_parent_and_descendant_group() { live_process_check("processing",true).await; }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn real_ffmpeg_processing_cancel_stops_after_output_begins() {
        let run=fixture(); run.phase("processing").unwrap();
        let root=crate::storage::project_root().join("target/test-data").join(format!("download-ffmpeg-{}",crate::generate_session_token()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let source=root.join("source.wav"); let output=root.join("processing.wav");
        let mut wav=Vec::new(); wav.extend_from_slice(b"RIFF"); wav.extend_from_slice(&16036u32.to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt "); wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes()); wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&8000u32.to_le_bytes()); wav.extend_from_slice(&16000u32.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes()); wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data"); wav.extend_from_slice(&16000u32.to_le_bytes()); wav.resize(16044,0);
        tokio::fs::write(&source,wav).await.unwrap();
        let mut command=crate::storage::local_media_command("ffmpeg");
        command.args(["-v","error","-nostdin","-n","-re","-stream_loop","-1","-i"]).arg(&source)
            .args(["-c:a","pcm_s16le","-flush_packets","1"]).arg(&output);
        let worker_run=run.clone();
        let worker=tokio::spawn(async move {run_process(&mut command,&worker_run,Duration::from_secs(60),false).await});
        for _ in 0..400 {
            if tokio::fs::metadata(&output).await.is_ok_and(|metadata|metadata.len()>44) {break;}
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(tokio::fs::metadata(&output).await.unwrap().len()>44,"Real FFmpeg must write media before cancellation");
        let output_arg=output.to_string_lossy();
        let pid=std::fs::read_dir("/proc").unwrap().filter_map(Result::ok)
            .filter_map(|entry|entry.file_name().to_str().and_then(|name|name.parse::<i32>().ok()))
            .find(|pid|std::fs::read(format!("/proc/{pid}/cmdline")).is_ok_and(|bytes|
                bytes.split(|byte|*byte==0).any(|arg|arg==output_arg.as_bytes())))
            .expect("The real FFmpeg child is present");
        assert_eq!(unsafe {libc::getpgid(pid)},pid);
        run.control.cancel();
        assert!(matches!(tokio::time::timeout(Duration::from_secs(5),worker).await.unwrap().unwrap(),Err(ProcessError::Cancelled)));
        assert_eq!(unsafe {libc::kill(-pid,0)},-1);
        assert!(!run.control.cleanup_failed());
        tokio::fs::remove_dir_all(root).await.unwrap();
    }
}
