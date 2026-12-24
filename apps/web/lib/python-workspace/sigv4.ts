import { createHash, createHmac } from "node:crypto";

// AWS Signature Version 4 for one S3 request, as Cloudflare R2 checks it. Only what the workspace
// store needs: path-style addresses, headers instead of a signed query, and a signed body digest.

export type S3Credentials = { accessKeyId: string; secretAccessKey: string };

const sha256 = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) =>
  createHmac("sha256", key).update(data).digest();

/** RFC 3986, which is stricter than encodeURIComponent. */
const encode = (text: string) =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );

export function signS3Request(input: {
  method: "GET" | "PUT" | "DELETE" | "HEAD";
  /** Origin only, without a path. */
  endpoint: string;
  bucket: string;
  key: string;
  region: string;
  credentials: S3Credentials;
  headers?: Record<string, string>;
  body?: Uint8Array;
  now?: Date;
}): { url: string; headers: Record<string, string> } {
  const { method, credentials, region } = input;
  const { host, origin } = new URL(input.endpoint);
  // Without a bucket the endpoint names it, as in AWS's own examples.
  const path = [input.bucket, ...input.key.split("/")]
    .filter((part, index) => index || part)
    .map((part) => `/${encode(part)}`)
    .join("");
  const time = (input.now ?? new Date()).toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = time.slice(0, 8);
  const headers: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(input.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value.trim()]),
    ),
    host,
    "x-amz-content-sha256": sha256(input.body ?? ""),
    "x-amz-date": time,
  };
  const names = Object.keys(headers).sort();
  const signed = names.join(";");
  const canonical = [
    method,
    path,
    "",
    ...names.map((name) => `${name}:${headers[name]}`),
    "",
    signed,
    headers["x-amz-content-sha256"],
  ].join("\n");
  const scope = `${day}/${region}/s3/aws4_request`;
  const key = [region, "s3", "aws4_request"].reduce<Buffer>(
    (last, part) => hmac(last, part),
    hmac(`AWS4${credentials.secretAccessKey}`, day),
  );
  const signature = createHmac("sha256", key)
    .update(["AWS4-HMAC-SHA256", time, scope, sha256(canonical)].join("\n"))
    .digest("hex");
  // fetch sets the host itself and refuses to be told.
  const { host: _host, ...sent } = headers;
  return {
    url: origin + path,
    headers: {
      ...sent,
      authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
    },
  };
}
