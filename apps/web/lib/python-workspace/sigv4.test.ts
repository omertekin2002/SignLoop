import { expect, it } from "vitest";
import { signS3Request } from "./sigv4";

const credentials = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
};
const base = {
  endpoint: "https://account.example.test",
  bucket: "bucket",
  region: "auto",
  credentials,
  now: new Date("2026-12-24T01:02:03.456Z"),
} as const;
const signature = (headers: Record<string, string>) =>
  /Signature=([0-9a-f]{64})$/.exec(headers.authorization!)![1];

it("signs the method, the encoded path, the time and the body's digest", () => {
  const { url, headers } = signS3Request({
    ...base,
    method: "PUT",
    key: "ws/a b+ş(1).5",
    body: Buffer.from("hello"),
    headers: { "Content-Type": "application/octet-stream" },
  });
  expect(url).toBe("https://account.example.test/bucket/ws/a%20b%2B%C5%9F%281%29.5");
  expect(headers).toMatchObject({
    "x-amz-date": "20261224T010203Z",
    "x-amz-content-sha256": "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    "content-type": "application/octet-stream",
  });
  expect(headers).not.toHaveProperty("host");
  expect(headers.authorization).toMatch(
    /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261224\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
  );
});

it("computes the signature of AWS's published S3 example", () => {
  // "GET Object" of the Signature Version 4 documentation, whose bucket is part of the host.
  const { headers } = signS3Request({
    method: "GET",
    endpoint: "https://examplebucket.s3.amazonaws.com",
    bucket: "",
    key: "test.txt",
    region: "us-east-1",
    credentials: { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" },
    headers: { Range: "bytes=0-9" },
    now: new Date("2013-05-24T00:00:00Z"),
  });
  expect(headers.authorization).toBe(
    "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
  );
});

it("gives every change of the request another signature", () => {
  const sign = (change: object) =>
    signature(signS3Request({ ...base, method: "GET", key: "a", ...change }).headers);
  const all = [
    sign({}),
    sign({ method: "DELETE" }),
    sign({ key: "b" }),
    sign({ bucket: "other" }),
    sign({ body: Buffer.from("x") }),
    sign({ now: new Date("2026-12-24T01:02:04Z") }),
    sign({ credentials: { ...credentials, secretAccessKey: "other" } }),
  ];
  expect(new Set(all).size).toBe(all.length);
  expect(sign({})).toBe(all[0]);
});
