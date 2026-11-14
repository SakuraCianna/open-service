export const applioTargets = ['voice-model', 'index', 'inference-audio', 'blend-a', 'blend-b', 'batch-input', 'dataset'] as const;
export type ApplioTarget = typeof applioTargets[number];
export type ApplioImportKind = 'voice-model' | 'index' | 'audio' | 'batch-input' | 'dataset';
export interface ApplioPickRequest { requestId: string; target: ApplioTarget; source: 'drive' | 'upload' }
export const audioExtensions = ['wav', 'mp3', 'flac', 'ogg', 'opus', 'm4a', 'mp4', 'aac', 'alac', 'wma', 'aiff', 'webm', 'ac3'];
export const isDirectoryTarget = (target: ApplioTarget) => target === 'batch-input' || target === 'dataset';
export const importKind = (target: ApplioTarget): ApplioImportKind => target === 'blend-a' || target === 'blend-b' ? 'voice-model' : target === 'inference-audio' ? 'audio' : target;
export const safeDrivePath = (path: unknown): path is string => typeof path === 'string' && path.length > 0 && !/[\\:\x00-\x1f\x7f]/.test(path) && path.split('/').every(part => Boolean(part) && part !== '.' && part !== '..');
export function allowedPickerFile(target: ApplioTarget, name: string) {
  const extension = name.split('.').pop()?.toLowerCase();
  return target === 'index' ? extension === 'index' : target === 'voice-model' ? extension === 'pth' || extension === 'onnx'
    : target === 'blend-a' || target === 'blend-b' ? extension === 'pth' : audioExtensions.includes(extension || '');
}
export function readPickRequest(value: unknown): ApplioPickRequest | null {
  if (!value || typeof value !== 'object') return null;
  const data = value as Record<string, unknown>;
  if (data.type !== 'open-service:pick-file' || typeof data.requestId !== 'string' || !/^[A-Za-z0-9-]{1,80}$/.test(data.requestId)
    || !applioTargets.includes(data.target as ApplioTarget) || (data.source !== undefined && data.source !== 'drive' && data.source !== 'upload')) return null;
  return { requestId: data.requestId, target: data.target as ApplioTarget, source: data.source === 'upload' ? 'upload' : 'drive' };
}
export function importedPathMatches(target: ApplioTarget, path: unknown): path is string {
  if (!safeDrivePath(path)) return false;
  const prefix = target === 'dataset' ? 'applio/datasets/' : target === 'inference-audio' || target === 'batch-input' ? 'applio/audios/' : 'applio/models/';
  if (isDirectoryTarget(target) && path === prefix.slice(0, -1)) return true;
  return path.startsWith(prefix) && path.length > prefix.length && (isDirectoryTarget(target) || allowedPickerFile(target, path));
}
