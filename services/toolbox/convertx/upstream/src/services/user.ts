import { Elysia } from "elysia";
import { requestLocale, errorBody } from '../helpers/i18n';

export interface CoreIdentity {
  id: number;
  storageDir: string;
}

export function isSafeStorageDir(value: string): boolean {
  return /^[a-zA-Z0-9._-]{1,128}$/.test(value) && value !== "." && value !== "..";
}

// Core strips external identity headers before proxying over the private network.
export function readCoreIdentity(request: Request): CoreIdentity | null {
  const id = request.headers.get("x-open-service-user-id") ?? "";
  const storageDir = request.headers.get("x-open-service-storage-dir") ?? "";
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) return null;
  if (!isSafeStorageDir(storageDir)) return null;
  return { id: Number(id), storageDir };
}

export const userService = new Elysia({ name: "user/service" }).macro("auth", {
  resolve({ request, status }) {
    const user = readCoreIdentity(request);
    if (!user) return status(401, errorBody(requestLocale(request), null, 'error.login'));
    return { user };
  },
});
