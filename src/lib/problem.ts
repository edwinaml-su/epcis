import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

/** Error de dominio/HTTP que se serializa como RFC 7807 (application/problem+json). */
export class HttpProblem extends Error {
  constructor(
    public readonly status: ContentfulStatusCode,
    public readonly title: string,
    public readonly detail?: string,
    public readonly extra: Record<string, unknown> = {},
    public readonly headers: Record<string, string> = {},
  ) {
    super(detail ?? title);
    this.name = 'HttpProblem';
  }
}

const TYPE_BASE = 'https://ref.gs1.org/standards/epcis/2.0.0/errors#';

const typeFor = (status: number): string => {
  switch (status) {
    case 400:
      return 'urn:problem:validation';
    case 401:
      return 'urn:problem:unauthorized';
    case 403:
      return 'urn:problem:forbidden';
    case 404:
      return `${TYPE_BASE}NoSuchResourceException`;
    case 409:
      return 'urn:problem:conflict';
    case 413:
      return `${TYPE_BASE}CaptureLimitExceededException`;
    case 429:
      return 'urn:problem:rate-limited';
    default:
      return status >= 500 ? `${TYPE_BASE}ImplementationException` : 'about:blank';
  }
};

export function problemJson(
  c: Context,
  status: ContentfulStatusCode,
  title: string,
  detail?: string,
  extra: Record<string, unknown> = {},
) {
  const requestId = c.get('requestId') as string | undefined;
  return c.body(
    JSON.stringify({
      type: typeFor(status),
      title,
      status,
      ...(detail ? { detail } : {}),
      instance: c.req.path,
      ...(requestId ? { requestId } : {}),
      ...extra,
    }),
    status,
    { 'Content-Type': 'application/problem+json' },
  );
}
