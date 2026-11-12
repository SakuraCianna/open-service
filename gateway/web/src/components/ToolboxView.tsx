import React, { useState } from 'react';
import {
  Wrench,
  Music,
  Scissors,
  Sliders,
  Image as ImageIcon,
  ShieldCheck,
  Code2,
  Key,
  FileSpreadsheet,
  Copy,
  Check,
} from 'lucide-react';
import { computeFileSha256, formatBytes } from '../utils/sha256';

interface Props {
  notify: (type: 'ok' | 'err', text: string) => void;
}

type ToolSubTab = 'media' | 'image' | 'hash_qr' | 'dev';

export const ToolboxView: React.FC<Props> = ({ notify }) => {
  const [subTab, setSubTab] = useState<ToolSubTab>('media');

  // 1. 音视频与 Applio/UVR5 混音切片工作台状态
  const [mediaOp, setMediaOp] = useState<'mix_vocal_inst' | 'trim_for_applio' | 'convert'>('mix_vocal_inst');
  const [inputRelPath, setInputRelPath] = useState('applio/outputs/vocal.wav');
  const [secondInputPath, setSecondInputPath] = useState('applio/audios/uvr_instrumentals/inst.wav');
  const [targetFormat, setTargetFormat] = useState('wav');
  const [startTime, setStartTime] = useState('00:00:00');
  const [endTime, setEndTime] = useState('00:01:30');
  const [vocalVol, setVocalVol] = useState(1.2);
  const [instVol, setInstVol] = useState(0.9);
  const [mediaRunning, setMediaRunning] = useState(false);

  // 2. 纯本地零延迟图片格式转换与 EXIF 隐私清理
  const [imgFile, setImgFile] = useState<File | null>(null);
  const [imgFormat, setImgFormat] = useState<'image/webp' | 'image/jpeg' | 'image/png'>('image/webp');
  const [imgQuality, setImgQuality] = useState(0.9);
  const [imgOutUrl, setImgOutUrl] = useState<string | null>(null);
  const [imgOutSize, setImgOutSize] = useState<number>(0);

  // 3. 大文件流式 SHA-256 校验器
  const [hashFile, setHashFile] = useState<File | null>(null);
  const [hashProgress, setHashProgress] = useState(0);
  const [computedHash, setComputedHash] = useState('');
  const [expectedHash, setExpectedHash] = useState('');

  // 4. 瑞士军刀：JSON / Base64 / 时间戳 / 随机强密码与 UUID
  const [devInput, setDevInput] = useState('');
  const [devOutput, setDevOutput] = useState('');
  const [copiedDev, setCopiedDev] = useState(false);

  const handleRunMediaTool = async (e: React.FormEvent) => {
    e.preventDefault();
    setMediaRunning(true);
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
        const canvas = document.createElement('canvas');
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(img, 0, 0);
        canvas.toBlob(
          (blob) => {
            if (!blob) return;
            if (imgOutUrl) URL.revokeObjectURL(imgOutUrl);
            setImgOutUrl(URL.createObjectURL(blob));
            setImgOutSize(blob.size);
            notify('ok', '图片转换并剥离 EXIF 定位隐私完成！');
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
      `6位好友轻密码: ${pass6}\n16位高强密码:  ${pass16}\nUUID v4:       ${uuid}\n当前 Unix 秒:   ${Math.floor(
        Date.now() / 1000
      )}`
    );
  };

  return (
    <div className="bg-white rounded-[28px] border border-[#E1E3E1] p-6 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-medium text-[#1F1F1F] flex items-center gap-2">
            <Wrench className="w-5 h-5 text-[#0B57D0]" />
            全能私享工具箱（AI 混音切片 · 图像隐私处理 · 完整性校验 · 开发瑞士军刀）
          </h2>
          <p className="text-xs text-[#444746] mt-1">
            所有工具均在你的私有服务器或本地浏览器内完成，零广告、不上传第三方野鸡网站。
          </p>
        </div>

        <div className="inline-flex rounded-full bg-[#F0F4F9] p-1 flex-wrap">
          <button
            onClick={() => setSubTab('media')}
            className={`px-4 py-2 rounded-full text-xs font-medium cursor-pointer ${
              subTab === 'media' ? 'bg-white text-[#0B57D0] shadow-2xs' : 'text-[#444746]'
            }`}
          >
            AI 混音与音视频转码
          </button>
          <button
            onClick={() => setSubTab('image')}
            className={`px-4 py-2 rounded-full text-xs font-medium cursor-pointer ${
              subTab === 'image' ? 'bg-white text-[#0B57D0] shadow-2xs' : 'text-[#444746]'
            }`}
          >
            图片转换与去 EXIF 隐私
          </button>
          <button
            onClick={() => setSubTab('hash_qr')}
            className={`px-4 py-2 rounded-full text-xs font-medium cursor-pointer ${
              subTab === 'hash_qr' ? 'bg-white text-[#0B57D0] shadow-2xs' : 'text-[#444746]'
            }`}
          >
            大文件 SHA-256 校验器
          </button>
          <button
            onClick={() => setSubTab('dev')}
            className={`px-4 py-2 rounded-full text-xs font-medium cursor-pointer ${
              subTab === 'dev' ? 'bg-white text-[#0B57D0] shadow-2xs' : 'text-[#444746]'
            }`}
          >
            编码 / JSON / 密码瑞士军刀
          </button>
        </div>
      </div>

      {/* 1. AI 混音与音视频转码 */}
      {subTab === 'media' && (
        <form onSubmit={handleRunMediaTool} className="space-y-4 bg-[#F8FAFD] p-5 rounded-2xl border border-[#E1E3E1]">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <button
              type="button"
              onClick={() => setMediaOp('mix_vocal_inst')}
              className={`p-3.5 rounded-xl border text-left cursor-pointer ${
                mediaOp === 'mix_vocal_inst' ? 'border-[#0B57D0] bg-[#D3E3FD]/40' : 'border-[#E1E3E1] bg-white'
              }`}
            >
              <div className="text-xs font-semibold text-[#041E49] flex items-center gap-1.5">
                <Sliders className="w-4 h-4 text-[#0B57D0]" />
                Applio 人声 + UVR5 伴奏混音合成
              </div>
              <p className="text-[11px] text-[#444746] mt-1">
                将推理后的人声与伴奏按音量比例合成为最终 320k MP3 歌曲
              </p>
            </button>

            <button
              type="button"
              onClick={() => setMediaOp('trim_for_applio')}
              className={`p-3.5 rounded-xl border text-left cursor-pointer ${
                mediaOp === 'trim_for_applio' ? 'border-[#0B57D0] bg-[#D3E3FD]/40' : 'border-[#E1E3E1] bg-white'
              }`}
            >
              <div className="text-xs font-semibold text-[#1F1F1F] flex items-center gap-1.5">
                <Scissors className="w-4 h-4 text-[#0B57D0]" />
                干音精准裁剪 (48kHz WAV)
              </div>
              <p className="text-[11px] text-[#444746] mt-1">
                截取指定时间段并自动标准化为 Applio 最佳干音格式
              </p>
            </button>

            <button
              type="button"
              onClick={() => setMediaOp('convert')}
              className={`p-3.5 rounded-xl border text-left cursor-pointer ${
                mediaOp === 'convert' ? 'border-[#0B57D0] bg-[#D3E3FD]/40' : 'border-[#E1E3E1] bg-white'
              }`}
            >
              <div className="text-xs font-semibold text-[#1F1F1F] flex items-center gap-1.5">
                <Music className="w-4 h-4 text-[#0B57D0]" />
                网盘音视频无损转码
              </div>
              <p className="text-[11px] text-[#444746] mt-1">
                直接将网盘内的视频或音频转换为 WAV / FLAC / MP3 / MP4
              </p>
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
            <div>
              <label className="block text-xs font-medium text-[#444746] mb-1">
                主输入文件（个人网盘相对路径）
              </label>
              <input
                type="text"
                required
                value={inputRelPath}
                onChange={(e) => setInputRelPath(e.target.value)}
                placeholder="例如 applio/outputs/my_vocal.wav"
                className="w-full px-3.5 py-2.5 rounded-xl bg-white border border-[#E1E3E1] text-xs font-mono-google"
              />
            </div>

            {mediaOp === 'mix_vocal_inst' && (
              <div>
                <label className="block text-xs font-medium text-[#444746] mb-1">
                  伴奏输入文件（个人网盘相对路径）
                </label>
                <input
                  type="text"
                  required
                  value={secondInputPath}
                  onChange={(e) => setSecondInputPath(e.target.value)}
                  placeholder="例如 applio/audios/uvr_instrumentals/inst.wav"
                  className="w-full px-3.5 py-2.5 rounded-xl bg-white border border-[#E1E3E1] text-xs font-mono-google"
                />
              </div>
            )}

            {mediaOp === 'convert' && (
              <div>
                <label className="block text-xs font-medium text-[#444746] mb-1">目标输出格式</label>
                <select
                  value={targetFormat}
                  onChange={(e) => setTargetFormat(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-white border border-[#E1E3E1] text-xs"
                >
                  <option value="wav">WAV (无损干音)</option>
                  <option value="flac">FLAC (无损压缩)</option>
                  <option value="mp3">MP3 (通用音频)</option>
                  <option value="mp4">MP4 (标准视频)</option>
                </select>
              </div>
            )}
          </div>

          {mediaOp === 'mix_vocal_inst' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs text-[#444746] mb-1">
                  人声音量倍率: <strong className="font-mono-google">{vocalVol}x</strong>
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
                  伴奏音量倍率: <strong className="font-mono-google">{instVol}x</strong>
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

          <button
            type="submit"
            disabled={mediaRunning}
            className="px-6 py-2.5 rounded-full bg-[#0B57D0] text-white text-xs font-medium cursor-pointer"
          >
            {mediaRunning ? '正在调用 FFmpeg 处理...' : '开始处理并输出至我的网盘'}
          </button>
        </form>
      )}

      {/* 2. 图片格式转换与剥离 EXIF 隐私 */}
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
              <option value="image/webp">转换为 WebP (高压缩无损感)</option>
              <option value="image/png">转换为 PNG (无损透明)</option>
              <option value="image/jpeg">转换为 JPEG</option>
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
              立即转换并抹除 EXIF 隐私
            </button>
          </div>

          {imgOutUrl && (
            <div className="bg-white p-4 rounded-xl border border-[#E1E3E1] flex items-center justify-between">
              <div className="text-xs">
                转换完成！输出大小:{' '}
                <strong className="font-mono-google text-[#0B57D0]">{formatBytes(imgOutSize)}</strong>
                {imgFile && (
                  <span className="ml-2 text-[#747775]">
                    (原图: {formatBytes(imgFile.size)})
                  </span>
                )}
              </div>
              <a
                href={imgOutUrl}
                download={`converted_${Date.now()}.${imgFormat.split('/')[1]}`}
                className="px-4 py-2 rounded-full bg-[#E6F4EA] text-[#137333] text-xs font-medium"
              >
                下载处理后的图片
              </a>
            </div>
          )}
        </div>
      )}

      {/* 3. 大文件流式 SHA-256 校验器 */}
      {subTab === 'hash_qr' && (
        <div className="space-y-4 bg-[#F8FAFD] p-5 rounded-2xl border border-[#E1E3E1]">
          <div className="flex items-center gap-2 text-xs font-semibold text-[#1F1F1F]">
            <ShieldCheck className="w-4 h-4 text-[#137333]" />
            任意 GB 级大文件流式 SHA-256 指纹核验（4MB 切片增量计算，不占内存）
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
                placeholder="粘贴分享页提供的预期 SHA-256 进行自动比对..."
                className="w-full px-3 py-2 rounded-lg border border-[#E1E3E1] font-mono-google text-xs"
              />
              {expectedHash.trim() && computedHash && (
                <div
                  className={`font-semibold ${
                    expectedHash.trim().toLowerCase() === computedHash.toLowerCase()
                      ? 'text-[#137333]'
                      : 'text-[#B3261E]'
                  }`}
                >
                  {expectedHash.trim().toLowerCase() === computedHash.toLowerCase()
                    ? '✅ 校验完全一致！文件未发生任何损坏或篡改'
                    : '❌ 哈希不匹配，文件可能未下载完整'}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* 4. 开发与日常瑞士军刀 */}
      {subTab === 'dev' && (
        <div className="space-y-4 bg-[#F8FAFD] p-5 rounded-2xl border border-[#E1E3E1]">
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
              JSON 格式化校验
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
              onClick={generateRandomSecrets}
              className="px-3.5 py-1.5 rounded-full bg-[#0B57D0] text-white text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
            >
              <Key className="w-3.5 h-3.5" />
              生成随机密钥 / UUID / 时间戳
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <textarea
              rows={6}
              value={devInput}
              onChange={(e) => setDevInput(e.target.value)}
              placeholder="在此输入待处理的 JSON / 文本 / Base64..."
              className="w-full p-3.5 rounded-xl bg-white border border-[#E1E3E1] font-mono-google text-xs outline-none focus:border-[#0B57D0]"
            />
            <div className="relative">
              <textarea
                rows={6}
                readOnly
                value={devOutput}
                placeholder="输出结果..."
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
