import React, { useEffect, useState } from 'react';
import {
  Wrench,
  Music,
  Scissors,
  Sliders,
  ShieldCheck,
  Key,
  Copy,
  Check,
  Volume2,
  Clock,
} from 'lucide-react';
import { computeFileSha256, formatBytes } from '../utils/sha256';

interface Props {
  notify: (type: 'ok' | 'err', text: string) => void;
}

type ToolSubTab = 'media' | 'image' | 'hash' | 'dev';

export const ToolboxView: React.FC<Props> = ({ notify }) => {
  const [subTab, setSubTab] = useState<ToolSubTab>('media');

  // 1. 音频处理状态
  const [mediaOp, setMediaOp] = useState<
    'mix_vocal_inst' | 'trim_for_applio' | 'convert' | 'normalize_audio'
  >('mix_vocal_inst');
  const [candidateFiles, setCandidateFiles] = useState<string[]>([]);
  const [inputRelPath, setInputRelPath] = useState('applio/audios/sample_test_48k.wav');
  const [secondInputPath, setSecondInputPath] = useState('');
  const [targetFormat, setTargetFormat] = useState('wav');
  const [startTime, setStartTime] = useState('00:00:00');
  const [endTime, setEndTime] = useState('00:01:30');
  const [vocalVol, setVocalVol] = useState(1.2);
  const [instVol, setInstVol] = useState(0.9);
  const [mediaRunning, setMediaRunning] = useState(false);
  const [lastOutputRel, setLastOutputRel] = useState<string | null>(null);

  // 2. 图片转换与缩放
  const [imgFile, setImgFile] = useState<File | null>(null);
  const [imgFormat, setImgFormat] = useState<'image/webp' | 'image/jpeg' | 'image/png'>(
    'image/webp'
  );
  const [imgQuality, setImgQuality] = useState(0.9);
  const [maxWidth, setMaxWidth] = useState<number>(0); // 0 = 原尺寸
  const [imgOutUrl, setImgOutUrl] = useState<string | null>(null);
  const [imgOutSize, setImgOutSize] = useState<number>(0);
  const [imgDims, setImgDims] = useState<string>('');

  // 3. 文件 SHA-256 校验
  const [hashFile, setHashFile] = useState<File | null>(null);
  const [hashProgress, setHashProgress] = useState(0);
  const [computedHash, setComputedHash] = useState('');
  const [expectedHash, setExpectedHash] = useState('');

  // 4. 编码、时间戳与密码工具
  const [devInput, setDevInput] = useState('');
  const [devOutput, setDevOutput] = useState('');
  const [copiedDev, setCopiedDev] = useState(false);
  const [tsInput, setTsInput] = useState<string>(() =>
    String(Math.floor(Date.now() / 1000))
  );
  const [tsResult, setTsResult] = useState<string>('');

  useEffect(() => {
    fetch('/api/applio/workspace')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d) return;
        const all: string[] = [];
        for (const list of [
          d.outputs || [],
          d.uvr_vocals || [],
          d.uvr_instrumentals || [],
          d.input_audios || [],
        ]) {
          for (const item of list) {
            if (item.rel_path && !all.includes(item.rel_path)) {
              all.push(item.rel_path);
            }
          }
        }
        setCandidateFiles(all);
        if (all.length > 0) {
          setInputRelPath(all[0]);
        }
        if (d.uvr_instrumentals?.length > 0) {
          setSecondInputPath(d.uvr_instrumentals[0].rel_path);
        } else if (all.length > 1) {
          setSecondInputPath(all[1]);
        }
      })
      .catch(() => {});
  }, []);

  const handleRunMediaTool = async (e: React.FormEvent) => {
    e.preventDefault();
    setMediaRunning(true);
    setLastOutputRel(null);
    try {
      const res = await fetch('/api/toolbox/media', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operation: mediaOp,
          input_rel_path: inputRelPath,
          second_input_rel_path: secondInputPath,
          target_format: targetFormat,
          start_time: startTime,
          end_time: endTime,
          vocal_volume: vocalVol,
          inst_volume: instVol,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '处理失败');
      setLastOutputRel(data.output_rel_path || null);
      notify('ok', data.message);
    } catch (err: any) {
      notify('err', err.message);
    } finally {
      setMediaRunning(false);
    }
  };

  const handleConvertImage = () => {
    if (!imgFile) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      const img = new Image();
      img.onload = () => {
        let targetW = img.width;
        let targetH = img.height;
        if (maxWidth > 0 && img.width > maxWidth) {
          const ratio = maxWidth / img.width;
          targetW = maxWidth;
          targetH = Math.round(img.height * ratio);
        }
        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(img, 0, 0, targetW, targetH);
        canvas.toBlob(
          (blob) => {
            if (!blob) return;
            if (imgOutUrl) URL.revokeObjectURL(imgOutUrl);
            setImgOutUrl(URL.createObjectURL(blob));
            setImgOutSize(blob.size);
            setImgDims(`${targetW} × ${targetH}`);
            notify('ok', '图片处理完成');
          },
          imgFormat,
          imgQuality
        );
      };
      img.src = ev.target?.result as string;
    };
    reader.readAsDataURL(imgFile);
  };

  const handleCheckFileHash = async (f: File) => {
    setHashFile(f);
    setComputedHash('');
    setHashProgress(0);
    const hex = await computeFileSha256(f, (p) => setHashProgress(p));
    setComputedHash(hex);
  };

  const generateRandomSecrets = () => {
    const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz!@#$%^&*';
    const pass16 = Array.from({ length: 16 }, () =>
      chars[Math.floor(Math.random() * chars.length)]
    ).join('');
    const pass6 = Array.from({ length: 6 }, () =>
      chars[Math.floor(Math.random() * 56)]
    ).join('');
    const uuid = crypto.randomUUID ? crypto.randomUUID() : 'uuid-not-supported';
    setDevOutput(
      `6位随机密码:   ${pass6}\n16位复杂密码:  ${pass16}\nUUID v4:       ${uuid}\n当前时间戳(秒): ${Math.floor(
        Date.now() / 1000
      )}`
    );
  };

  const decodeJwtPayload = () => {
    try {
      const parts = devInput.trim().split('.');
      if (parts.length < 2) throw new Error('不是有效的 JWT 格式 (header.payload.signature)');
      const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const jsonStr = decodeURIComponent(escape(atob(base64)));
      setDevOutput(JSON.stringify(JSON.parse(jsonStr), null, 2));
    } catch (e: any) {
      setDevOutput(`JWT 解析失败: ${e.message}`);
    }
  };

  const deduplicateLines = () => {
    const lines = devInput.split(/\r?\n/);
    const unique = Array.from(new Set(lines.filter((l) => l.trim().length > 0)));
    setDevOutput(
      `原始行数: ${lines.length}，去重后非空行数: ${unique.length}\n\n` + unique.join('\n')
    );
  };

  return (
    <div className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-medium text-[#1F1F1F] flex items-center gap-2">
            <Wrench className="w-5 h-5 text-[#0B57D0]" />
            常用工具箱
          </h2>
          <p className="text-xs text-[#444746] mt-1">
            音频混音裁剪、图片压缩转换、大文件 SHA-256 校验与常用编码工具。
          </p>
        </div>

        <div className="inline-flex rounded-full bg-[#F0F4F9] p-1 flex-wrap">
          <button
            onClick={() => setSubTab('media')}
            className={`px-4 py-2 rounded-full text-xs font-medium cursor-pointer ${
              subTab === 'media' ? 'bg-white text-[#0B57D0] shadow-2xs' : 'text-[#444746]'
            }`}
          >
            音频混音与裁剪
          </button>
          <button
            onClick={() => setSubTab('image')}
            className={`px-4 py-2 rounded-full text-xs font-medium cursor-pointer ${
              subTab === 'image' ? 'bg-white text-[#0B57D0] shadow-2xs' : 'text-[#444746]'
            }`}
          >
            图片转换与压缩
          </button>
          <button
            onClick={() => setSubTab('hash')}
            className={`px-4 py-2 rounded-full text-xs font-medium cursor-pointer ${
              subTab === 'hash' ? 'bg-white text-[#0B57D0] shadow-2xs' : 'text-[#444746]'
            }`}
          >
            文件校验
          </button>
          <button
            onClick={() => setSubTab('dev')}
            className={`px-4 py-2 rounded-full text-xs font-medium cursor-pointer ${
              subTab === 'dev' ? 'bg-white text-[#0B57D0] shadow-2xs' : 'text-[#444746]'
            }`}
          >
            编码与开发工具
          </button>
        </div>
      </div>

      {/* 1. 音频混音与裁剪 */}
      {subTab === 'media' && (
        <form
          onSubmit={handleRunMediaTool}
          className="space-y-4 bg-[#F8FAFD] p-5 rounded-2xl border border-[#E1E3E1]"
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <button
              type="button"
              onClick={() => setMediaOp('mix_vocal_inst')}
              className={`p-3.5 rounded-xl border text-left cursor-pointer ${
                mediaOp === 'mix_vocal_inst'
                  ? 'border-[#0B57D0] bg-[#D3E3FD]/40'
                  : 'border-[#E1E3E1] bg-white'
              }`}
            >
              <div className="text-xs font-medium text-[#041E49] flex items-center gap-1.5">
                <Sliders className="w-4 h-4 text-[#0B57D0]" />
                人声与伴奏混音
              </div>
              <p className="text-[11px] text-[#444746] mt-1">
                按比例混合人声与伴奏并输出 320k MP3
              </p>
            </button>

            <button
              type="button"
              onClick={() => setMediaOp('trim_for_applio')}
              className={`p-3.5 rounded-xl border text-left cursor-pointer ${
                mediaOp === 'trim_for_applio'
                  ? 'border-[#0B57D0] bg-[#D3E3FD]/40'
                  : 'border-[#E1E3E1] bg-white'
              }`}
            >
              <div className="text-xs font-medium text-[#1F1F1F] flex items-center gap-1.5">
                <Scissors className="w-4 h-4 text-[#0B57D0]" />
                音频片段裁剪
              </div>
              <p className="text-[11px] text-[#444746] mt-1">
                截取指定时间段并输出 48kHz WAV
              </p>
            </button>

            <button
              type="button"
              onClick={() => setMediaOp('normalize_audio')}
              className={`p-3.5 rounded-xl border text-left cursor-pointer ${
                mediaOp === 'normalize_audio'
                  ? 'border-[#0B57D0] bg-[#D3E3FD]/40'
                  : 'border-[#E1E3E1] bg-white'
              }`}
            >
              <div className="text-xs font-medium text-[#1F1F1F] flex items-center gap-1.5">
                <Volume2 className="w-4 h-4 text-[#0B57D0]" />
                音量标准化 (-16 LUFS)
              </div>
              <p className="text-[11px] text-[#444746] mt-1">
                平衡音量大小，避免忽大忽小或爆音
              </p>
            </button>

            <button
              type="button"
              onClick={() => setMediaOp('convert')}
              className={`p-3.5 rounded-xl border text-left cursor-pointer ${
                mediaOp === 'convert'
                  ? 'border-[#0B57D0] bg-[#D3E3FD]/40'
                  : 'border-[#E1E3E1] bg-white'
              }`}
            >
              <div className="text-xs font-medium text-[#1F1F1F] flex items-center gap-1.5">
                <Music className="w-4 h-4 text-[#0B57D0]" />
                音视频格式转换
              </div>
              <p className="text-[11px] text-[#444746] mt-1">
                支持转换为 WAV / FLAC / MP3 / MP4
              </p>
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-[#444746]">
                主输入文件（可从下拉框选择或直接输入网盘路径）
              </label>
              {candidateFiles.length > 0 && (
                <select
                  value={candidateFiles.includes(inputRelPath) ? inputRelPath : ''}
                  onChange={(e) => {
                    if (e.target.value) setInputRelPath(e.target.value);
                  }}
                  className="w-full px-3.5 py-2 rounded-xl bg-white border border-[#E1E3E1] text-xs font-mono-google"
                >
                  <option value="">-- 从网盘已有音频中选择 --</option>
                  {candidateFiles.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              )}
              <input
                type="text"
                required
                value={inputRelPath}
                onChange={(e) => setInputRelPath(e.target.value)}
                placeholder="例如 applio/outputs/vocal.wav"
                className="w-full px-3.5 py-2 rounded-xl bg-white border border-[#E1E3E1] text-xs font-mono-google"
              />
            </div>

            {mediaOp === 'mix_vocal_inst' && (
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-[#444746]">
                  伴奏输入文件
                </label>
                {candidateFiles.length > 0 && (
                  <select
                    value={candidateFiles.includes(secondInputPath) ? secondInputPath : ''}
                    onChange={(e) => {
                      if (e.target.value) setSecondInputPath(e.target.value);
                    }}
                    className="w-full px-3.5 py-2 rounded-xl bg-white border border-[#E1E3E1] text-xs font-mono-google"
                  >
                    <option value="">-- 从网盘已有音频中选择 --</option>
                    {candidateFiles.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                )}
                <input
                  type="text"
                  required
                  value={secondInputPath}
                  onChange={(e) => setSecondInputPath(e.target.value)}
                  placeholder="例如 applio/audios/uvr_instrumentals/inst.wav"
                  className="w-full px-3.5 py-2 rounded-xl bg-white border border-[#E1E3E1] text-xs font-mono-google"
                />
              </div>
            )}

            {mediaOp === 'convert' && (
              <div>
                <label className="block text-xs font-medium text-[#444746] mb-1">
                  目标格式
                </label>
                <select
                  value={targetFormat}
                  onChange={(e) => setTargetFormat(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-white border border-[#E1E3E1] text-xs"
                >
                  <option value="wav">WAV</option>
                  <option value="flac">FLAC</option>
                  <option value="mp3">MP3</option>
                  <option value="mp4">MP4</option>
                </select>
              </div>
            )}
          </div>

          {mediaOp === 'mix_vocal_inst' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs text-[#444746] mb-1">
                  人声音量: <strong className="font-mono-google">{vocalVol}x</strong>
                </label>
                <input
                  type="range"
                  min={0.2}
                  max={2.5}
                  step={0.1}
                  value={vocalVol}
                  onChange={(e) => setVocalVol(Number(e.target.value))}
                  className="w-full"
                />
              </div>
              <div>
                <label className="block text-xs text-[#444746] mb-1">
                  伴奏音量: <strong className="font-mono-google">{instVol}x</strong>
                </label>
                <input
                  type="range"
                  min={0.2}
                  max={2.5}
                  step={0.1}
                  value={instVol}
                  onChange={(e) => setInstVol(Number(e.target.value))}
                  className="w-full"
                />
              </div>
            </div>
          )}

          {mediaOp === 'trim_for_applio' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs text-[#444746] mb-1">起始时间 (HH:MM:SS)</label>
                <input
                  type="text"
                  value={startTime}
                  onChange={(e) => setStartTime(e.target.value)}
                  className="w-full px-3.5 py-2 rounded-xl bg-white border border-[#E1E3E1] text-xs font-mono-google"
                />
              </div>
              <div>
                <label className="block text-xs text-[#444746] mb-1">结束时间 (HH:MM:SS)</label>
                <input
                  type="text"
                  value={endTime}
                  onChange={(e) => setEndTime(e.target.value)}
                  className="w-full px-3.5 py-2 rounded-xl bg-white border border-[#E1E3E1] text-xs font-mono-google"
                />
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-4">
            <button
              type="submit"
              disabled={mediaRunning}
              className="px-6 py-2.5 rounded-full bg-[#0B57D0] text-white text-xs font-medium cursor-pointer"
            >
              {mediaRunning ? '正在处理...' : '开始处理'}
            </button>

            {lastOutputRel && (
              <div className="flex items-center gap-3 bg-white px-4 py-2 rounded-2xl border border-[#E1E3E1] text-xs">
                <span className="text-[#137333] font-medium">已输出: {lastOutputRel}</span>
                <audio
                  controls
                  src={`/api/drive/download?inline=1&scope=personal&path=${encodeURIComponent(
                    lastOutputRel
                  )}`}
                  className="h-8"
                />
              </div>
            )}
          </div>
        </form>
      )}

      {/* 2. 图片格式转换与压缩 */}
      {subTab === 'image' && (
        <div className="space-y-4 bg-[#F8FAFD] p-5 rounded-2xl border border-[#E1E3E1]">
          <div className="flex flex-wrap items-center gap-4">
            <input
              type="file"
              accept="image/*"
              onChange={(e) => setImgFile(e.target.files?.[0] || null)}
              className="text-xs"
            />
            <select
              value={imgFormat}
              onChange={(e) => setImgFormat(e.target.value as any)}
              className="px-3.5 py-2 rounded-xl bg-white border border-[#E1E3E1] text-xs"
            >
              <option value="image/webp">转换为 WebP</option>
              <option value="image/png">转换为 PNG</option>
              <option value="image/jpeg">转换为 JPEG</option>
            </select>

            <select
              value={maxWidth}
              onChange={(e) => setMaxWidth(Number(e.target.value))}
              className="px-3.5 py-2 rounded-xl bg-white border border-[#E1E3E1] text-xs"
            >
              <option value={0}>保持原图尺寸</option>
              <option value={1920}>限制最大宽度 1920px</option>
              <option value={1280}>限制最大宽度 1280px</option>
              <option value={800}>限制最大宽度 800px</option>
            </select>

            <div className="flex items-center gap-2 text-xs">
              <span>画质: {Math.round(imgQuality * 100)}%</span>
              <input
                type="range"
                min={0.1}
                max={1}
                step={0.05}
                value={imgQuality}
                onChange={(e) => setImgQuality(Number(e.target.value))}
              />
            </div>

            <button
              onClick={handleConvertImage}
              disabled={!imgFile}
              className="px-5 py-2 rounded-full bg-[#0B57D0] disabled:opacity-40 text-white text-xs font-medium cursor-pointer"
            >
              开始转换（自动清除 EXIF 信息）
            </button>
          </div>

          {imgOutUrl && (
            <div className="bg-white p-4 rounded-xl border border-[#E1E3E1] space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs">
                  输出大小:{' '}
                  <strong className="font-mono-google text-[#0B57D0]">
                    {formatBytes(imgOutSize)}
                  </strong>
                  {imgDims && <span className="ml-2 text-[#444746]">({imgDims})</span>}
                  {imgFile && (
                    <span className="ml-2 text-[#747775]">
                      原图: {formatBytes(imgFile.size)}
                    </span>
                  )}
                </div>
                <a
                  href={imgOutUrl}
                  download={`image_${Date.now()}.${imgFormat.split('/')[1]}`}
                  className="px-4 py-2 rounded-full bg-[#E6F4EA] text-[#137333] text-xs font-medium"
                >
                  下载图片
                </a>
              </div>
              <img
                src={imgOutUrl}
                alt="预览"
                className="max-h-64 rounded-xl border border-[#E1E3E1] object-contain"
              />
            </div>
          )}
        </div>
      )}

      {/* 3. 文件 SHA-256 校验 */}
      {subTab === 'hash' && (
        <div className="space-y-4 bg-[#F8FAFD] p-5 rounded-2xl border border-[#E1E3E1]">
          <div className="flex items-center gap-2 text-xs font-medium text-[#1F1F1F]">
            <ShieldCheck className="w-4 h-4 text-[#137333]" />
            本地计算文件 SHA-256 校验值（分块读取，支持大文件）
          </div>
          <input
            type="file"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) handleCheckFileHash(f);
            }}
            className="text-xs"
          />
          {hashFile && (
            <div className="bg-white p-4 rounded-xl border border-[#E1E3E1] space-y-2 text-xs">
              <div>
                文件: <strong>{hashFile.name}</strong> ({formatBytes(hashFile.size)}) — 进度:{' '}
                <strong className="font-mono-google">{hashProgress}%</strong>
              </div>
              {computedHash && (
                <div className="font-mono-google bg-[#F0F4F9] p-2.5 rounded-lg break-all text-[#0B57D0]">
                  {computedHash}
                </div>
              )}
              <input
                type="text"
                value={expectedHash}
                onChange={(e) => setExpectedHash(e.target.value)}
                placeholder="输入预期的 SHA-256 值进行比对..."
                className="w-full px-3 py-2 rounded-lg border border-[#E1E3E1] font-mono-google text-xs"
              />
              {expectedHash.trim() && computedHash && (
                <div
                  className={`font-medium ${
                    expectedHash.trim().toLowerCase() === computedHash.toLowerCase()
                      ? 'text-[#137333]'
                      : 'text-[#B3261E]'
                  }`}
                >
                  {expectedHash.trim().toLowerCase() === computedHash.toLowerCase()
                    ? '校验一致'
                    : '校验值不一致'}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* 4. 编码与日常开发工具 */}
      {subTab === 'dev' && (
        <div className="space-y-4 bg-[#F8FAFD] p-5 rounded-2xl border border-[#E1E3E1]">
          {/* 时间戳双向转换栏 */}
          <div className="bg-white p-3.5 rounded-xl border border-[#E1E3E1] flex flex-wrap items-center gap-3 text-xs">
            <span className="inline-flex items-center gap-1 font-medium text-[#1F1F1F]">
              <Clock className="w-3.5 h-3.5 text-[#0B57D0]" />
              时间戳转换:
            </span>
            <input
              type="text"
              value={tsInput}
              onChange={(e) => setTsInput(e.target.value)}
              placeholder="秒级或毫秒级时间戳 / 日期字符串"
              className="px-3 py-1.5 rounded-lg border border-[#E1E3E1] font-mono-google w-52"
            />
            <button
              type="button"
              onClick={() => {
                const raw = tsInput.trim();
                if (/^\d+$/.test(raw)) {
                  const num = Number(raw);
                  const ms = raw.length <= 10 ? num * 1000 : num;
                  setTsResult(new Date(ms).toLocaleString('zh-CN'));
                } else {
                  const ms = Date.parse(raw);
                  setTsResult(isNaN(ms) ? '格式无法解析' : `秒: ${Math.floor(ms / 1000)} | 毫秒: ${ms}`);
                }
              }}
              className="px-3.5 py-1.5 rounded-full bg-[#D3E3FD] text-[#041E49] font-medium cursor-pointer"
            >
              转换
            </button>
            {tsResult && (
              <span className="font-mono-google text-[#0B57D0] font-medium">{tsResult}</span>
            )}
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              onClick={() => {
                try {
                  setDevOutput(JSON.stringify(JSON.parse(devInput), null, 2));
                } catch (e: any) {
                  setDevOutput(`JSON 语法错误: ${e.message}`);
                }
              }}
              className="px-3.5 py-1.5 rounded-full bg-white border border-[#E1E3E1] hover:bg-[#D3E3FD] text-xs font-medium cursor-pointer"
            >
              JSON 格式化
            </button>
            <button
              onClick={() => {
                try {
                  setDevOutput(JSON.stringify(JSON.parse(devInput)));
                } catch (e: any) {
                  setDevOutput(`JSON 语法错误: ${e.message}`);
                }
              }}
              className="px-3.5 py-1.5 rounded-full bg-white border border-[#E1E3E1] hover:bg-[#D3E3FD] text-xs font-medium cursor-pointer"
            >
              JSON 压缩
            </button>
            <button
              onClick={() => {
                try {
                  setDevOutput(btoa(unescape(encodeURIComponent(devInput))));
                } catch (e: any) {
                  setDevOutput(e.message);
                }
              }}
              className="px-3.5 py-1.5 rounded-full bg-white border border-[#E1E3E1] hover:bg-[#D3E3FD] text-xs font-medium cursor-pointer"
            >
              Base64 编码
            </button>
            <button
              onClick={() => {
                try {
                  setDevOutput(decodeURIComponent(escape(atob(devInput.trim()))));
                } catch (e: any) {
                  setDevOutput(`Base64 解码失败: ${e.message}`);
                }
              }}
              className="px-3.5 py-1.5 rounded-full bg-white border border-[#E1E3E1] hover:bg-[#D3E3FD] text-xs font-medium cursor-pointer"
            >
              Base64 解码
            </button>
            <button
              onClick={() => setDevOutput(encodeURIComponent(devInput))}
              className="px-3.5 py-1.5 rounded-full bg-white border border-[#E1E3E1] hover:bg-[#D3E3FD] text-xs font-medium cursor-pointer"
            >
              URL 编码
            </button>
            <button
              onClick={() => {
                try {
                  setDevOutput(decodeURIComponent(devInput));
                } catch (e: any) {
                  setDevOutput(e.message);
                }
              }}
              className="px-3.5 py-1.5 rounded-full bg-white border border-[#E1E3E1] hover:bg-[#D3E3FD] text-xs font-medium cursor-pointer"
            >
              URL 解码
            </button>
            <button
              onClick={decodeJwtPayload}
              className="px-3.5 py-1.5 rounded-full bg-white border border-[#E1E3E1] hover:bg-[#D3E3FD] text-xs font-medium cursor-pointer"
            >
              JWT 解析
            </button>
            <button
              onClick={deduplicateLines}
              className="px-3.5 py-1.5 rounded-full bg-white border border-[#E1E3E1] hover:bg-[#D3E3FD] text-xs font-medium cursor-pointer"
            >
              文本按行去重
            </button>
            <button
              onClick={generateRandomSecrets}
              className="px-3.5 py-1.5 rounded-full bg-[#0B57D0] text-white text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
            >
              <Key className="w-3.5 h-3.5" />
              生成随机密码 / UUID
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <textarea
              rows={6}
              value={devInput}
              onChange={(e) => setDevInput(e.target.value)}
              placeholder="输入文本、JSON、Base64 或 JWT..."
              className="w-full p-3.5 rounded-xl bg-white border border-[#E1E3E1] font-mono-google text-xs outline-none focus:border-[#0B57D0]"
            />
            <div className="relative">
              <textarea
                rows={6}
                readOnly
                value={devOutput}
                placeholder="处理结果..."
                className="w-full p-3.5 rounded-xl bg-white border border-[#E1E3E1] font-mono-google text-xs outline-none"
              />
              {devOutput && (
                <button
                  onClick={() => {
                    navigator.clipboard.writeText(devOutput);
                    setCopiedDev(true);
                    setTimeout(() => setCopiedDev(false), 2000);
                  }}
                  className="absolute top-3 right-3 px-2.5 py-1 rounded-lg bg-[#D3E3FD] text-[#041E49] text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
                >
                  {copiedDev ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  {copiedDev ? '已复制' : '复制'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
