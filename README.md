# opencode-s3-media-plugin

OpenCode V2 plugin that rewrites outbound LLM request images from inline base64
to content-addressed object-storage URLs. Turns O(n²) conversation upload
growth into O(n): each unique image is uploaded once, then referenced by URL;
the provider fetches it server-side.

## How it works

Intercepts the `session.http.request` hook and matches the three wire shapes
produced by opencode's protocol lowering:

1. OpenAI Responses — `{ type: "input_image", image_url: "data:image/...;base64,..." }`
2. OpenAI Chat — `{ type: "image_url", image_url: { url: "data:image/...;base64,..." } }`
3. Anthropic — `{ type: "image", source: { type: "base64", media_type, data } }`

Matched base64 payloads are uploaded to your object store under a
content-addressed key (`<prefix>/<sha256>.<ext>`, idempotent) with hand-rolled
AWS SigV4 signing (zero heavy dependencies), and the request body is rewritten
to reference the public URL. Unknown shapes (Gemini `inlineData`, Bedrock
`source.bytes`, anything else) never match and pass through untouched.

Safety properties:

- Upload failure silently keeps the inline base64 — the hook never fails a request.
- Memory-only cache (per process lifetime): a manually cleared bucket
  self-heals on the next request, re-uploading to the same content-addressed URL.
- `dryRun: true` observes and logs what would be rewritten without changing anything.

## Install

```sh
git clone <this repo> ~/opencode-s3-media-plugin
cd ~/opencode-s3-media-plugin && bun install
```

Credentials — create `~/.config/opencode/s3-media-credentials.json` (chmod 600):

```json
{ "accessKeyId": "...", "secretAccessKey": "..." }
```

or set `S3_MEDIA_ACCESS_KEY_ID` / `S3_MEDIA_SECRET_ACCESS_KEY` in the server
environment.

Register in `~/.config/opencode/opencode.json`:

```jsonc
{
  "plugins": [
    {
      "package": "/home/hmsy/opencode-s3-media-plugin/src/plugin.ts",
      "options": {
        "endpoint": "https://bucket.cos.ap-guangzhou.myqcloud.com",
        "region": "ap-guangzhou",
        "dryRun": false
      }
    }
  ]
}
```

## Options

| Option | Required | Default | Notes |
| --- | --- | --- | --- |
| `endpoint` | ✅ | — | Full base URL including the bucket. Virtual-hosted (`https://bucket.s3.region.amazonaws.com`) or path-style (`https://host:9000/bucket`). Works with any SigV4 store: AWS S3, Tencent COS, Cloudflare R2, MinIO, Backblaze B2, … |
| `region` | ✅ | — | SigV4 signing scope only; never used to build URLs. R2 uses `"auto"`. |
| `publicBase` | — | `endpoint` | Set when signing and public serving differ (R2 `r2.dev`, MinIO behind a CDN). |
| `aclHeader` | — | inferred | `x-cos-acl` for `*.myqcloud.com`, otherwise `x-amz-acl`. `""` disables the ACL header (R2). |
| `prefix` | — | `opencode-media` | Object key prefix. |
| `providers` | — | all | Provider-ID allowlist. Default applies to every native provider; unknown wire shapes still pass through untouched. Verify per provider that its upstream actually fetches image URLs before relying on vision. |
| `dryRun` | — | `false` | Log what would be rewritten, change nothing. |
| `logBody` | — | `false` | Pretty-print every JSON request body to the log after rewriting, with strings longer than 200 chars (base64, data URLs, long prose) truncated to a 160-char head. Note: logs conversation content into `opencode.log`. |
| `minBytes` | — | `0` | Skip images smaller than this many decoded bytes. |

## Observing

```sh
grep "s3-media" ~/.local/share/opencode/log/opencode.log | tail
# s3-media ses_xxx: 3/3 images, 14.20 MiB of base64
```

With `"logBody": true` each request also gets its effective body pretty-printed
(long strings elided, rewritten URLs kept whole):

```
s3-media ses_xxx: request body
{
  "model": "claude-sonnet-4-5",
  "messages": [
    {
      "role": "user",
      "content": [
        { "type": "text", "text": "what is in this image?" },
        {
          "type": "image",
          "source": {
            "type": "url",
            "url": "https://bucket.cos.ap-guangzhou.myqcloud.com/opencode-media/9f2c….png"
          }
        }
      ]
    }
  ]
}
```

## Known trade-offs

- Token cost is unchanged — images are still billed as model input; this saves
  your upload bandwidth and request serialization size only.
- Providers whose upstream does not fetch image URLs will silently not see the
  image. Verified working: OpenAI (documented), Anthropic (documented),
  opencode Zen gateway (tested). Scope with `providers` if in doubt.
- Title/compaction requests and AI-SDK-package models do not pass through the
  hook and keep inline base64.
