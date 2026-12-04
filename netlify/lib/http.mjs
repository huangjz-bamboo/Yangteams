export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function fail(status, message) {
  throw new HttpError(status, message);
}

export function field(body, key, max, optional = false) {
  const raw = body?.[key] ?? '';
  if (typeof raw !== 'string') fail(400, '请输入有效文字。');
  const value = raw.trim();
  if ((!optional && !value) || [...value].length > max) {
    fail(400, '请输入 1 至 ' + max + ' 个字符。');
  }
  return value;
}

export function verifyOrigin(request) {
  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) {
    fail(403, '请从 Yangteams 页面提交。');
  }
}

export async function readBody(request, maxBytes = 65536) {
  verifyOrigin(request);
  const ct = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (ct !== 'application/json') {
    fail(403, '请从 Yangteams 页面提交。');
  }
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > maxBytes) fail(413, '提交格式无效。');
  let value;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    fail(400, '提交格式无效。');
  }
  if (!value || Array.isArray(value) || typeof value !== 'object') {
    fail(400, '提交格式无效。');
  }
  return value;
}

export async function readMultipart(request) {
  verifyOrigin(request);
  const ct = (request.headers.get('content-type') || '').toLowerCase();
  if (!ct.startsWith('multipart/form-data')) {
    fail(400, '请选择要上传的文件。');
  }
  try {
    return await request.formData();
  } catch {
    fail(400, '文件上传解析失败。');
  }
}

export function json(data, status = 200, headers = {}) {
  return Response.json(data, {
    status,
    headers: {
      'Cache-Control': 'private, no-store',
      'Netlify-CDN-Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      ...headers
    }
  });
}
