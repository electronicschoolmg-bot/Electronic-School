export class ApiError extends Error {
  status: number;
  data: Record<string, unknown>;

  constructor(message: string, status: number, data: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

let inMemoryToken: string | null = null;

export function setAuthToken(token: string | null) {
  inMemoryToken = token;
}

export function getAuthToken(): string | null {
  return inMemoryToken;
}

export async function apiRequest<T = any>(
  path: string,
  options?: {
    method?: string;
    body?: unknown;
    isCsv?: boolean;
    headers?: Record<string, string>;
  },
): Promise<T> {
  const method = options?.method ?? 'GET';
  const headers: Record<string, string> = {
    ...(options?.headers ?? {}),
  };
  if (inMemoryToken) {
    headers['Authorization'] = `Bearer ${inMemoryToken}`;
  }
  if (options?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch {
    throw new ApiError('تعذر الاتصال بالخادم. تحقق من اتصال الإنترنت.', 0);
  }

  if (options?.isCsv) {
    const text = await res.text();
    if (!res.ok) {
      throw new ApiError('تعذر تصدير الملف.', res.status);
    }
    return text as unknown as T;
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(
      String((data as Record<string, unknown>)?.error ?? 'حدث خطأ أثناء تنفيذ العملية.'),
      res.status,
      data as Record<string, unknown>,
    );
  }
  return data as T;
}
