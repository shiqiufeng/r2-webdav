/* ==================================================================
 * 大文件分片上传（R2 multipart upload）
 *
 * 为什么需要它：Cloudflare 边缘对单个请求体有硬上限 —— 免费 / Pro 计划
 * 100 MB、Business 200 MB，超了直接 413，而且是在**传输途中**掐断连接。
 * 浏览器拿不到 413（响应头还没来），XHR 的 upload 进度就永远停在断点，
 * 界面看起来就是「传到一半卡住不动」。135 MB 的 zip 必然踩中。
 *
 * 这里把大文件拆成 16 MiB 的片，每片单独一个 PUT，单片远小于上限；
 * 服务端用 R2 的原生 multipart 接口拼回去，最终对象与整包 PUT 完全一致
 * （同一个 key、同样的 metadata），WebDAV 客户端拿到的还是普通文件。
 *
 * 前端在文件 > 64 MiB 时自动走这条路，小文件保持原来的一次性 PUT。
 * ================================================================== */

import type { Env } from "./types";
import { DAV_HEADERS, encodePath, ifTokens, isReadOnly, keyOf, mimeOf, normalizePath, textResponse } from "./utils";
import { checkSpace, insufficientStorage, invalidateUsage } from "./quota";
import { checkLocks } from "./lock";
import { clearDirStatCache } from "./dirstat";

/** 分片大小：16 MiB。R2 要求除最后一片外每片 ≥ 5 MiB，且各片大小一致。 */
export const MPU_PART_SIZE = 16 * 1024 * 1024;

/** 超过这个大小由前端改走分片。留足余量：64 MiB < 边缘 100 MB 上限。 */
export const MPU_THRESHOLD = 64 * 1024 * 1024;

/** R2 单个 multipart 最多 10000 片 */
const MAX_PARTS = 10000;

/** 单片体积兜底：超过 90 MB 的片一律拒绝（边缘上限 100 MB，留 10 MB 余量） */
const MAX_PART_BODY = 90 * 1024 * 1024;

function json(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function fail(status: number, message: string): Response {
  return json(status, { error: message });
}

/** 把查询串/JSON 里的路径规范成「文件路径」，非法返回 null */
function filePathOf(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const p = normalizePath(trimmed.startsWith("/") ? trimmed : "/" + trimmed);
  if (p === "/" || p.endsWith("/")) return null;
  return p;
}

function lockedResponse(path: string): Response {
  const xml =
    '<?xml version="1.0" encoding="utf-8"?>\n' +
    '<D:error xmlns:D="DAV:"><D:lock-token-submitted><D:href>' +
    encodePath(path) +
    "</D:href></D:lock-token-submitted></D:error>";
  return new Response(xml, {
    status: 423,
    headers: { ...DAV_HEADERS, "Content-Type": 'application/xml; charset="utf-8"' },
  });
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const data = await request.json();
    return data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * 路由入口。命中返回 Response，不命中返回 null（交回主路由）。
 *
 *   POST /__api/mpu/create     { path, size }                 -> { uploadId, key, partSize }
 *   PUT  /__api/mpu/part       ?path=&uploadId=&part=N  body  -> { partNumber, etag }
 *   POST /__api/mpu/complete   { path, uploadId, parts,size } -> 201 / 204
 *   POST /__api/mpu/abort      { path, uploadId }             -> 204
 */
export async function handleMpuApi(
  request: Request,
  env: Env,
  url: URL
): Promise<Response | null> {
  const prefix = "/__api/mpu/";
  if (!url.pathname.startsWith(prefix)) return null;

  if (isReadOnly(env)) return fail(403, "Read-only mount");

  switch (url.pathname.slice(prefix.length)) {
    case "config":
      return json(200, { partSize: MPU_PART_SIZE, threshold: MPU_THRESHOLD });
    case "create":
      return request.method === "POST" ? mpuCreate(request, env) : fail(405, "Method Not Allowed");
    case "part":
      return request.method === "PUT" ? mpuPart(request, env, url) : fail(405, "Method Not Allowed");
    case "complete":
      return request.method === "POST" ? mpuComplete(request, env) : fail(405, "Method Not Allowed");
    case "abort":
      return request.method === "POST" ? mpuAbort(request, env) : fail(405, "Method Not Allowed");
    default:
      return textResponse(404, "Not Found");
  }
}

/* ---------------- create ---------------- */

async function mpuCreate(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  const path = filePathOf(body?.path);
  if (!path) return fail(400, "路径不合法");

  const size = Number(body?.size);
  if (!Number.isFinite(size) || size <= 0) return fail(400, "文件大小不合法");
  if (size > MPU_PART_SIZE * MAX_PARTS) return fail(413, "文件太大，分片数超出 R2 上限");

  const key = keyOf(path);

  /* 覆盖已有文件时只算增量 —— 与 handlePut 的算法保持一致 */
  const existing = await env.BUCKET.head(key);
  const space = await checkSpace(env, size - (existing?.size ?? 0));
  if (!space.ok) return insufficientStorage(space);

  const lock = await checkLocks(env, path, ifTokens(request), false);
  if (!lock.ok && lock.conflict) return lockedResponse(lock.conflict.path);

  const declared = typeof body?.contentType === "string" ? body.contentType.trim() : "";
  const contentType =
    !declared || declared === "application/octet-stream" ? mimeOf(path) : declared;

  try {
    const upload = await env.BUCKET.createMultipartUpload(key, {
      httpMetadata: { contentType },
    });
    return json(200, {
      key,
      uploadId: upload.uploadId,
      partSize: MPU_PART_SIZE,
      total: Math.ceil(size / MPU_PART_SIZE),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return fail(500, `创建分片上传失败：${message}`);
  }
}

/* ---------------- part ---------------- */

async function mpuPart(request: Request, env: Env, url: URL): Promise<Response> {
  const path = filePathOf(url.searchParams.get("path"));
  const uploadId = url.searchParams.get("uploadId") ?? "";
  const partNumber = Number(url.searchParams.get("part"));

  if (!path) return fail(400, "路径不合法");
  if (!uploadId) return fail(400, "缺少 uploadId");
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MAX_PARTS) {
    return fail(400, "partNumber 不合法");
  }

  /* 分片必须带 Content-Length：R2 的流式 uploadPart 需要知道长度，
     chunked 会退化成整片缓冲，反而更容易撞 Worker 的 128 MB 内存上限 */
  const rawLen = request.headers.get("Content-Length");
  const len = rawLen === null || rawLen === "" ? NaN : Number(rawLen);
  if (!Number.isFinite(len) || len <= 0) return fail(411, "分片必须带 Content-Length");
  if (len > MAX_PART_BODY) return fail(413, "单片体积超限");
  if (!request.body) return fail(400, "分片内容为空");

  try {
    const upload = env.BUCKET.resumeMultipartUpload(keyOf(path), uploadId);
    const part = await upload.uploadPart(partNumber, request.body);
    return json(200, { partNumber: part.partNumber, etag: part.etag });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return fail(500, `分片 ${partNumber} 上传失败：${message}`);
  }
}

/* ---------------- complete ---------------- */

interface IncomingPart {
  partNumber: number;
  etag: string;
}

function parseParts(raw: unknown): IncomingPart[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: IncomingPart[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") return null;
    const rec = item as Record<string, unknown>;
    const n = Number(rec.partNumber);
    const etag = typeof rec.etag === "string" ? rec.etag : "";
    if (!Number.isInteger(n) || n < 1 || n > MAX_PARTS || !etag) return null;
    out.push({ partNumber: n, etag });
  }
  out.sort((a, b) => a.partNumber - b.partNumber);
  /* partNumber 必须连续且不重复，否则 R2 会拒 */
  for (let i = 0; i < out.length; i++) {
    if (out[i].partNumber !== i + 1) return null;
  }
  return out;
}

async function mpuComplete(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  const path = filePathOf(body?.path);
  if (!path) return fail(400, "路径不合法");
  const uploadId = typeof body?.uploadId === "string" ? body.uploadId : "";
  if (!uploadId) return fail(400, "缺少 uploadId");
  const parts = parseParts(body?.parts);
  if (!parts) return fail(400, "parts 不合法（需连续、带 etag）");

  const lock = await checkLocks(env, path, ifTokens(request), false);
  if (!lock.ok && lock.conflict) return lockedResponse(lock.conflict.path);

  const key = keyOf(path);
  const existing = await env.BUCKET.head(key);

  try {
    const upload = env.BUCKET.resumeMultipartUpload(key, uploadId);
    const obj = await upload.complete(parts);
    clearDirStatCache(); // 父目录的大小/条目数变了
    invalidateUsage();
    return new Response(null, {
      status: existing ? 204 : 201,
      headers: {
        ...DAV_HEADERS,
        ETag: obj.httpEtag,
        "Last-Modified": obj.uploaded.toUTCString(),
        "Content-Length": "0",
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    /* 拼不起来就把半成品清掉，避免 R2 里留下永远不完整的分片占容量 */
    try {
      await env.BUCKET.resumeMultipartUpload(key, uploadId).abort();
    } catch {
      /* abort 失败不影响错误回执 */
    }
    return fail(500, `合并分片失败：${message}`);
  }
}

/* ---------------- abort ---------------- */

async function mpuAbort(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  const path = filePathOf(body?.path);
  if (!path) return fail(400, "路径不合法");
  const uploadId = typeof body?.uploadId === "string" ? body.uploadId : "";
  if (!uploadId) return fail(400, "缺少 uploadId");

  try {
    await env.BUCKET.resumeMultipartUpload(keyOf(path), uploadId).abort();
    return new Response(null, { status: 204, headers: { "Content-Length": "0" } });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return fail(500, `取消分片上传失败：${message}`);
  }
}
