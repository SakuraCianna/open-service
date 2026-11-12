import React, { useEffect, useRef, useState } from 'react';
import {
  Mic2,
  Music,
  Sliders,
  FolderOpen,
  Upload,
  RefreshCw,
  Play,
  Download,
  Box,
  CheckCircle2,
  ExternalLink,
  Unlock,
  Layers,
} from 'lucide-react';
import { formatBytes } from '../utils/sha256';

interface ApplioFileEntry {
  name: string;
  rel_path: string;
  scope: string;
  size: number;
  modified_at: number;
}

interface ApplioWorkspaceSnapshot {
  initialized: boolean;
  active_user_dir: string;
  occupied_by_email: string | null;
  gradio_running: boolean;
  gradio_url: string;
  container_status: string;
  container_note: string;
  models: ApplioFileEntry[];
  uvr_models: string[];
  input_audios: ApplioFileEntry[];
  uvr_vocals: ApplioFileEntry[];
  uvr_instrumentals: ApplioFileEntry[];
  outputs: ApplioFileEntry[];
  datasets: ApplioFileEntry[];
}

interface Props {
  userEmail: string;
  notify: (type: 'ok' | 'err', text: string) => void;
  onOpenDriveFolder: (folder: string) => void;
  onQuickUpload: (file: File, targetDir: string) => Promise<void>;
}

type StudioTab = 'uvr' | 'infer' | 'models' | 'gradio';

export const ApplioView: React.FC<Props> = ({
  userEmail,
  notify,
  onOpenDriveFolder,
  onQuickUpload,
}) => {
  const [wsData, setWsData] = useState<ApplioWorkspaceSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [subTab, setSubTab] = useState<StudioTab>('uvr');

  // UVR5 分离参数
  const [uvrInputPath, setUvrInputPath] = useState('');
  const [uvrModel, setUvrModel] = useState('UVR-MDX-NET-Voc_FT (人声伴奏高精度分离)');
  const [uvrMode, setUvrMode] = useState<'both' | 'vocal_only' | 'inst_only'>('both');
  const [uvrRunning, setUvrRunning] = useState(false);

  // RVC 变声与合成参数
  const [vocalPath, setVocalPath] = useState('');
  const [modelName, setModelName] = useState('default');
  const [pitchShift, setPitchShift] = useState<number>(0);
  const [addReverb, setAddReverb] = useState<boolean>(false);
  const [instPath, setInstPath] = useState<string>('');
  const [vocalVol, setVocalVol] = useState<number>(1.2);
  const [instVol, setInstVol] = useState<number>(0.9);
  const [outputFormat, setOutputFormat] = useState<'wav' | 'mp3'>('wav');
  const [inferRunning, setInferRunning] = useState(false);

  const audioUploadRef = useRef<HTMLInputElement | null>(null);
  const modelUploadRef = useRef<HTMLInputElement | null>(null);

  const loadWorkspace = async () => {
    try {
      const res = await fetch('/api/applio/workspace');
      if (res.ok) {
        const d: ApplioWorkspaceSnapshot = await res.json();
        setWsData(d);
        if (!uvrInputPath && d.input_audios.length > 0) {
          setUvrInputPath(d.input_audios[0].rel_path);
        }
        if (!vocalPath) {
          if (d.uvr_vocals.length > 0) {
            setVocalPath(d.uvr_vocals[0].rel_path);
          } else if (d.input_audios.length > 0) {
            setVocalPath(d.input_audios[0].rel_path);
          }
        }
        if (d.models.length > 0 && modelName === 'default') {
          setModelName(d.models[0].name);
        }
      }
    } catch {
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadWorkspace();
    // 自动激活当前用户的工作区绑定
    fetch('/api/applio/runtime', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'init_workspace' }),
    }).catch(() => {});
  }, []);

  const handleRunUvr = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!uvrInputPath) {
      notify('err', '请先选择或上传要分离的音频文件');
      return;
    }
    setUvrRunning(true);
    try {
      const res = await fetch('/api/applio/uvr', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          input_rel_path: uvrInputPath,
          mode: uvrMode,
          uvr_model: uvrModel,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '分离失败');
      notify('ok', data.message);
      await loadWorkspace();
      if (data.vocal_rel_path) setVocalPath(data.vocal_rel_path);
      if (data.inst_rel_path) setInstPath(data.inst_rel_path);
    } catch (err: any) {
      notify('err', err.message);
    } finally {
      setUvrRunning(false);
    }
  };

  const handleRunInfer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!vocalPath) {
      notify('err', '请选择输入干音文件');
      return;
    }
    setInferRunning(true);
    try {
      const res = await fetch('/api/applio/infer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          vocal_rel_path: vocalPath,
          model_name: modelName,
          pitch_shift: pitchShift,
          formant_shift: 1.0,
          add_reverb: addReverb,
          inst_rel_path: instPath,
          vocal_volume: vocalVol,
          inst_volume: instVol,
          output_format: outputFormat,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '处理失败');
      notify('ok', data.message);
      await loadWorkspace();
    } catch (err: any) {
      notify('err', err.message);
    } finally {
      setInferRunning(false);
    }
  };

  const handleRuntimeAction = async (action: 'init_workspace' | 'start_docker' | 'stop_docker') => {
    try {
      const res = await fetch('/api/applio/runtime', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const data = await res.json();
      if (res.ok) {
        notify('ok', data.message);
        loadWorkspace();
      } else {
        notify('err', data.error || '操作失败');
      }
    } catch (e: any) {
      notify('err', e.message);
    }
  };

  const candidateVocals = [
    ...(wsData?.uvr_vocals || []),
    ...(wsData?.input_audios || []),
  ];

  return (
    <div className="space-y-5">
      {/* 顶部工作区状态与导航栏 */}
      <div className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2.5">
              <h2 className="text-lg font-medium text-[#1F1F1F]">Applio 语音与 UVR5 分离</h2>
              <span className="px-2.5 py-0.5 rounded-full text-xs font-medium bg-[#E6F4EA] text-[#137333] inline-flex items-center gap-1">
                <CheckCircle2 className="w-3.5 h-3.5" />
                工作区已就绪
              </span>
            </div>
            <p className="text-xs text-[#444746] mt-1">
              当前挂载目录：<code className="font-mono-google text-[#0B57D0]">applio/</code>
              （音频、模型与生成结果均直接保存在你的个人网盘中）
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={audioUploadRef}
              type="file"
              accept="audio/*,video/*"
              className="hidden"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                if (f) {
                  await onQuickUpload(f, 'applio/audios');
                  await loadWorkspace();
                }
                e.target.value = '';
              }}
            />
            <button
              onClick={() => audioUploadRef.current?.click()}
              className="px-4 py-2 rounded-full bg-[#F0F4F9] hover:bg-[#E9EEF6] text-xs font-medium text-[#1F1F1F] inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5 text-[#0B57D0]" />
              上传音频
            </button>

            <button
              onClick={() => onOpenDriveFolder('applio')}
              className="px-4 py-2 rounded-full bg-[#F0F4F9] hover:bg-[#E9EEF6] text-xs font-medium text-[#1F1F1F] inline-flex items-center gap-1.5 cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5 text-[#0B57D0]" />
              在网盘中查看
            </button>

            <button
              onClick={loadWorkspace}
              className="p-2 rounded-full bg-[#F0F4F9] hover:bg-[#E9EEF6] text-[#444746] cursor-pointer"
              title="刷新列表"
            >
              <RefreshCw className="w-4 h-4" />
            </button>

            {wsData?.occupied_by_email === userEmail && (
              <button
                onClick={() => handleRuntimeAction('stop_docker')}
                className="px-3.5 py-2 rounded-full bg-[#FCE8E6] text-[#B3261E] text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
              >
                <Unlock className="w-3.5 h-3.5" />
                释放占用
              </button>
            )}
          </div>
        </div>

        {/* 子标签切换 */}
        <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[#E1E3E1]">
          <button
            onClick={() => setSubTab('uvr')}
            className={`px-4 py-2 rounded-full text-xs font-medium inline-flex items-center gap-1.5 transition cursor-pointer ${
              subTab === 'uvr'
                ? 'bg-[#D3E3FD] text-[#041E49]'
                : 'text-[#444746] hover:bg-[#F0F4F9]'
            }`}
          >
            <Layers className="w-3.5 h-3.5" />
            1. UVR5 人声与伴奏分离
          </button>

          <button
            onClick={() => setSubTab('infer')}
            className={`px-4 py-2 rounded-full text-xs font-medium inline-flex items-center gap-1.5 transition cursor-pointer ${
              subTab === 'infer'
                ? 'bg-[#D3E3FD] text-[#041E49]'
                : 'text-[#444746] hover:bg-[#F0F4F9]'
            }`}
          >
            <Mic2 className="w-3.5 h-3.5" />
            2. 变声推理与混音输出
          </button>

          <button
            onClick={() => setSubTab('models')}
            className={`px-4 py-2 rounded-full text-xs font-medium inline-flex items-center gap-1.5 transition cursor-pointer ${
              subTab === 'models'
                ? 'bg-[#D3E3FD] text-[#041E49]'
                : 'text-[#444746] hover:bg-[#F0F4F9]'
            }`}
          >
            <Box className="w-3.5 h-3.5" />
            3. 模型库 ({wsData?.models.length || 0})
          </button>

          <button
            onClick={() => setSubTab('gradio')}
            className={`px-4 py-2 rounded-full text-xs font-medium inline-flex items-center gap-1.5 transition cursor-pointer ${
              subTab === 'gradio'
                ? 'bg-[#D3E3FD] text-[#041E49]'
                : 'text-[#444746] hover:bg-[#F0F4F9]'
            }`}
          >
            <Sliders className="w-3.5 h-3.5" />
            4. Gradio 容器界面
          </button>
        </div>
      </div>

      {loading && (
        <div className="bg-white rounded-3xl border border-[#E1E3E1] p-12 text-center text-xs text-[#444746]">
          正在读取 Applio 工作区...
        </div>
      )}

      {/* ====================================================================
          SUB-TAB 1: UVR5 人声与伴奏分离
         ==================================================================== */}
      {!loading && subTab === 'uvr' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <form
            onSubmit={handleRunUvr}
            className="lg:col-span-5 bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-4 h-fit"
          >
            <h3 className="text-base font-medium text-[#1F1F1F]">分离人声与伴奏</h3>
            <p className="text-xs text-[#444746]">
              选择网盘内的歌曲或视频，分离后的干音与伴奏会自动存入{' '}
              <code className="font-mono-google">applio/audios/</code> 子目录。
            </p>

            <div>
              <label className="block text-xs font-medium text-[#444746] mb-1.5">
                选择待分离的音频或视频
              </label>
              {wsData && wsData.input_audios.length > 0 ? (
                <select
                  value={uvrInputPath}
                  onChange={(e) => setUvrInputPath(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#E1E3E1] bg-[#F8FAFD] text-xs font-mono-google"
                >
                  {wsData.input_audios.map((f) => (
                    <option key={f.rel_path} value={f.rel_path}>
                      {f.rel_path} ({formatBytes(f.size)})
                    </option>
                  ))}
                </select>
              ) : (
                <div className="p-3 rounded-xl bg-[#F8FAFD] border border-[#E1E3E1] text-xs text-[#747775]">
                  暂无音频文件，请点击右上角「上传音频」
                </div>
              )}
            </div>

            <div>
              <label className="block text-xs font-medium text-[#444746] mb-1.5">
                分离模型
              </label>
              <select
                value={uvrModel}
                onChange={(e) => setUvrModel(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-xl border border-[#E1E3E1] bg-[#F8FAFD] text-xs"
              >
                {wsData?.uvr_models.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-[#444746] mb-1.5">
                输出轨道
              </label>
              <div className="grid grid-cols-3 gap-2 text-xs">
                <button
                  type="button"
                  onClick={() => setUvrMode('both')}
                  className={`py-2 px-2 rounded-xl border font-medium cursor-pointer ${
                    uvrMode === 'both'
                      ? 'border-[#0B57D0] bg-[#D3E3FD]/50 text-[#041E49]'
                      : 'border-[#E1E3E1] text-[#444746]'
                  }`}
                >
                  人声 + 伴奏
                </button>
                <button
                  type="button"
                  onClick={() => setUvrMode('vocal_only')}
                  className={`py-2 px-2 rounded-xl border font-medium cursor-pointer ${
                    uvrMode === 'vocal_only'
                      ? 'border-[#0B57D0] bg-[#D3E3FD]/50 text-[#041E49]'
                      : 'border-[#E1E3E1] text-[#444746]'
                  }`}
                >
                  仅干音人声
                </button>
                <button
                  type="button"
                  onClick={() => setUvrMode('inst_only')}
                  className={`py-2 px-2 rounded-xl border font-medium cursor-pointer ${
                    uvrMode === 'inst_only'
                      ? 'border-[#0B57D0] bg-[#D3E3FD]/50 text-[#041E49]'
                      : 'border-[#E1E3E1] text-[#444746]'
                  }`}
                >
                  仅纯伴奏
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={uvrRunning || !uvrInputPath}
              className="w-full py-3 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] disabled:opacity-40 text-white text-xs font-medium cursor-pointer"
            >
              {uvrRunning ? '正在分离音频轨道...' : '开始分离'}
            </button>
          </form>

          {/* 右侧：分离结果试听与快捷流转 */}
          <div className="lg:col-span-7 space-y-5">
            <div className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-3">
              <h3 className="text-sm font-medium text-[#1F1F1F]">
                已分离的人声干音 ({wsData?.uvr_vocals.length || 0})
              </h3>
              {wsData?.uvr_vocals.length === 0 ? (
                <div className="py-6 text-center text-xs text-[#747775]">
                  尚未生成干音，在左侧选择音频并点击「开始分离」即可生成
                </div>
              ) : (
                <div className="space-y-2.5">
                  {wsData?.uvr_vocals.map((v) => (
                    <div
                      key={v.rel_path}
                      className="p-3.5 rounded-2xl bg-[#F8FAFD] border border-[#E1E3E1] space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-medium text-[#1F1F1F] truncate">{v.name}</span>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            onClick={() => {
                              setVocalPath(v.rel_path);
                              setSubTab('infer');
                            }}
                            className="px-3 py-1 rounded-full bg-[#D3E3FD] text-[#041E49] font-medium cursor-pointer"
                          >
                            送去变声推理
                          </button>
                          <a
                            href={`/api/drive/download?scope=personal&path=${encodeURIComponent(
                              v.rel_path
                            )}`}
                            download={v.name}
                            className="p-1.5 rounded-full hover:bg-[#E9EEF6] text-[#0B57D0]"
                            title="下载"
                          >
                            <Download className="w-3.5 h-3.5" />
                          </a>
                        </div>
                      </div>
                      <audio
                        controls
                        preload="none"
                        src={`/api/drive/download?inline=1&scope=personal&path=${encodeURIComponent(
                          v.rel_path
                        )}`}
                        className="w-full h-8"
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-3">
              <h3 className="text-sm font-medium text-[#1F1F1F]">
                已分离的伴奏轨 ({wsData?.uvr_instrumentals.length || 0})
              </h3>
              {wsData?.uvr_instrumentals.length === 0 ? (
                <div className="py-6 text-center text-xs text-[#747775]">暂无分离出的伴奏</div>
              ) : (
                <div className="space-y-2.5">
                  {wsData?.uvr_instrumentals.map((inst) => (
                    <div
                      key={inst.rel_path}
                      className="p-3.5 rounded-2xl bg-[#F8FAFD] border border-[#E1E3E1] space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-medium text-[#1F1F1F] truncate">{inst.name}</span>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            onClick={() => {
                              setInstPath(inst.rel_path);
                              setSubTab('infer');
                            }}
                            className="px-3 py-1 rounded-full bg-[#E9EEF6] text-[#1F1F1F] font-medium cursor-pointer"
                          >
                            设为混音伴奏
                          </button>
                          <a
                            href={`/api/drive/download?scope=personal&path=${encodeURIComponent(
                              inst.rel_path
                            )}`}
                            download={inst.name}
                            className="p-1.5 rounded-full hover:bg-[#E9EEF6] text-[#0B57D0]"
                            title="下载"
                          >
                            <Download className="w-3.5 h-3.5" />
                          </a>
                        </div>
                      </div>
                      <audio
                        controls
                        preload="none"
                        src={`/api/drive/download?inline=1&scope=personal&path=${encodeURIComponent(
                          inst.rel_path
                        )}`}
                        className="w-full h-8"
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ====================================================================
          SUB-TAB 2: 变声推理与混音合成
         ==================================================================== */}
      {!loading && subTab === 'infer' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <form
            onSubmit={handleRunInfer}
            className="lg:col-span-6 bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-4 h-fit"
          >
            <h3 className="text-base font-medium text-[#1F1F1F]">语音转换与混音输出</h3>

            <div>
              <label className="block text-xs font-medium text-[#444746] mb-1">
                输入干音文件
              </label>
              <select
                value={vocalPath}
                onChange={(e) => setVocalPath(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-xl border border-[#E1E3E1] bg-[#F8FAFD] text-xs font-mono-google"
              >
                {candidateVocals.map((f) => (
                  <option key={f.rel_path} value={f.rel_path}>
                    {f.rel_path}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-[#444746] mb-1">
                语音模型 / 预设音色
              </label>
              <select
                value={modelName}
                onChange={(e) => {
                  const val = e.target.value;
                  setModelName(val);
                  if (val === 'preset_female') setPitchShift(6);
                  if (val === 'preset_youth') setPitchShift(3);
                  if (val === 'preset_male') setPitchShift(-5);
                  if (val === 'preset_deep') setPitchShift(-7);
                  if (val === 'default') setPitchShift(0);
                }}
                className="w-full px-3.5 py-2.5 rounded-xl border border-[#E1E3E1] bg-[#F8FAFD] text-xs"
              >
                {wsData?.models.map((m) => (
                  <option key={m.rel_path} value={m.name}>
                    [模型] {m.name}
                  </option>
                ))}
                <option value="default">原音色干音增强 (0 半音 + 动态压缩)</option>
                <option value="preset_female">女声升调预设 (+6 半音)</option>
                <option value="preset_youth">少年音预设 (+3 半音)</option>
                <option value="preset_male">男声降调预设 (-5 半音)</option>
                <option value="preset_deep">低沉男声预设 (-7 半音)</option>
              </select>
            </div>

            <div>
              <div className="flex items-center justify-between text-xs mb-1">
                <span className="text-[#444746]">升降调 (半音)</span>
                <span className="font-mono-google font-semibold text-[#0B57D0]">
                  {pitchShift > 0 ? `+${pitchShift}` : pitchShift} 半音
                </span>
              </div>
              <input
                type="range"
                min={-12}
                max={12}
                step={1}
                value={pitchShift}
                onChange={(e) => setPitchShift(Number(e.target.value))}
                className="w-full"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-[#444746] mb-1">
                叠加伴奏轨（可选，选定后直接合成完整歌曲）
              </label>
              <select
                value={instPath}
                onChange={(e) => setInstPath(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-xl border border-[#E1E3E1] bg-[#F8FAFD] text-xs font-mono-google"
              >
                <option value="">不叠加伴奏（仅输出人声）</option>
                {wsData?.uvr_instrumentals.map((i) => (
                  <option key={i.rel_path} value={i.rel_path}>
                    {i.rel_path}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block text-xs text-[#444746] mb-1">
                  人声音量 ({vocalVol}x)
                </label>
                <input
                  type="range"
                  min={0.3}
                  max={2.5}
                  step={0.1}
                  value={vocalVol}
                  onChange={(e) => setVocalVol(Number(e.target.value))}
                  className="w-full"
                />
              </div>
              <div>
                <label className="block text-xs text-[#444746] mb-1">
                  伴奏音量 ({instVol}x)
                </label>
                <input
                  type="range"
                  min={0.2}
                  max={2.0}
                  step={0.1}
                  value={instVol}
                  onChange={(e) => setInstVol(Number(e.target.value))}
                  className="w-full"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <label className="inline-flex items-center gap-2 text-xs text-[#1F1F1F] cursor-pointer">
                <input
                  type="checkbox"
                  checked={addReverb}
                  onChange={(e) => setAddReverb(e.target.checked)}
                  className="rounded"
                />
                添加空间混响效果
              </label>

              <div className="flex items-center gap-2 text-xs">
                <span className="text-[#444746]">输出格式:</span>
                <select
                  value={outputFormat}
                  onChange={(e) => setOutputFormat(e.target.value as 'wav' | 'mp3')}
                  className="px-2.5 py-1 rounded-lg border border-[#E1E3E1] bg-[#F8FAFD]"
                >
                  <option value="wav">WAV</option>
                  <option value="mp3">MP3 (320k)</option>
                </select>
              </div>
            </div>

            <button
              type="submit"
              disabled={inferRunning || !vocalPath}
              className="w-full py-3 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] disabled:opacity-40 text-white text-xs font-medium cursor-pointer"
            >
              {inferRunning ? '正在生成音频...' : '开始生成'}
            </button>
          </form>

          {/* 右侧：生成结果列表 */}
          <div className="lg:col-span-6 bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-3 h-fit">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-medium text-[#1F1F1F]">
                生成结果 (applio/outputs) ({wsData?.outputs.length || 0})
              </h3>
              <button
                onClick={() => onOpenDriveFolder('applio/outputs')}
                className="text-xs text-[#0B57D0] hover:underline cursor-pointer"
              >
                在网盘打开
              </button>
            </div>

            {wsData?.outputs.length === 0 ? (
              <div className="py-12 text-center text-xs text-[#747775]">
                暂无生成记录
              </div>
            ) : (
              <div className="space-y-2.5 max-h-[520px] overflow-y-auto pr-1">
                {wsData?.outputs.map((out) => (
                  <div
                    key={out.rel_path}
                    className="p-3.5 rounded-2xl bg-[#F8FAFD] border border-[#E1E3E1] space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-[#1F1F1F] truncate">{out.name}</span>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="font-mono-google text-[11px] text-[#747775]">
                          {formatBytes(out.size)}
                        </span>
                        <a
                          href={`/api/drive/download?scope=personal&path=${encodeURIComponent(
                            out.rel_path
                          )}`}
                          download={out.name}
                          className="px-3 py-1 rounded-full bg-[#D3E3FD] text-[#041E49] font-medium inline-flex items-center gap-1"
                        >
                          <Download className="w-3 h-3" />
                          下载
                        </a>
                      </div>
                    </div>
                    <audio
                      controls
                      preload="none"
                      src={`/api/drive/download?inline=1&scope=personal&path=${encodeURIComponent(
                        out.rel_path
                      )}`}
                      className="w-full h-8"
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ====================================================================
          SUB-TAB 3: 模型库与训练集管理
         ==================================================================== */}
      {!loading && subTab === 'models' && (
        <div className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-medium text-[#1F1F1F]">语音模型管理 (applio/models)</h3>
              <p className="text-xs text-[#444746] mt-0.5">
                支持上传 RVC 的 <code className="font-mono-google">.pth</code> 权重文件与{' '}
                <code className="font-mono-google">.index</code> 特征索引文件。
              </p>
            </div>
            <div>
              <input
                ref={modelUploadRef}
                type="file"
                accept=".pth,.index,.onnx,.zip,.safetensors"
                className="hidden"
                onChange={async (e) => {
                  const f = e.target.files?.[0];
                  if (f) {
                    await onQuickUpload(f, 'applio/models');
                    await loadWorkspace();
                  }
                  e.target.value = '';
                }}
              />
              <button
                onClick={() => modelUploadRef.current?.click()}
                className="px-4 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5" />
                上传模型文件 (.pth / .index)
              </button>
            </div>
          </div>

          {wsData?.models.length === 0 ? (
            <div className="py-10 text-center text-xs text-[#747775] bg-[#F8FAFD] rounded-2xl border border-[#E1E3E1]">
              当前个人模型目录为空，可点击右上角上传 .pth 模型文件，或直接使用内置音色预设
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {wsData?.models.map((m) => (
                <div
                  key={`${m.scope}-${m.rel_path}`}
                  className="p-4 rounded-2xl bg-[#F8FAFD] border border-[#E1E3E1] flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-[#1F1F1F] truncate">{m.name}</div>
                    <div className="text-[11px] text-[#747775] font-mono-google mt-0.5">
                      {m.scope === 'public' ? '公共模型池' : '个人模型'} · {formatBytes(m.size)}
                    </div>
                  </div>
                  <button
                    onClick={() => {
                      setModelName(m.name);
                      setSubTab('infer');
                    }}
                    className="px-3 py-1.5 rounded-full bg-[#D3E3FD] text-[#041E49] text-xs font-medium shrink-0 cursor-pointer"
                  >
                    选用
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ====================================================================
          SUB-TAB 4: Gradio 容器面板 (:7860)
         ==================================================================== */}
      {!loading && subTab === 'gradio' && (
        <div className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h3 className="text-base font-medium text-[#1F1F1F]">
                Applio Gradio 容器 ({wsData?.container_status})
              </h3>
              <p className="text-xs text-[#444746] mt-0.5">
                日常人声分离与变声混音可直接使用上方内置页面；如需进行 RVC 模型训练或使用原生 Gradio 界面，可在此启动容器。
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={() => handleRuntimeAction('start_docker')}
                className="px-4 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Play className="w-3.5 h-3.5" />
                拉取并启动 Gradio 容器
              </button>
              {wsData?.gradio_running && (
                <a
                  href="/applio/gradio/"
                  target="_blank"
                  rel="noreferrer"
                  className="px-4 py-2 rounded-full bg-[#D3E3FD] text-[#041E49] text-xs font-medium inline-flex items-center gap-1.5"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  新窗口打开
                </a>
              )}
            </div>
          </div>

          {wsData?.gradio_running ? (
            <iframe
              src="/applio/gradio/"
              title="Applio Gradio WebUI"
              className="w-full h-[740px] rounded-2xl border border-[#E1E3E1] bg-[#F8FAFD]"
            />
          ) : (
            <div className="p-8 rounded-2xl bg-[#F8FAFD] border border-[#E1E3E1] text-center space-y-2">
              <div className="text-sm font-medium text-[#1F1F1F]">
                Gradio 容器当前未运行（7860 端口未开启）
              </div>
              <p className="text-xs text-[#444746] max-w-xl mx-auto">
                状态说明：{wsData?.container_note || '未启动'}。你可以直接点击上方「1. UVR5 人声与伴奏分离」或「2. 变声推理与混音输出」立即使用语音分离与合成功能，无需等待容器镜像下载。
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
