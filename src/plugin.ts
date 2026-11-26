import { Effect } from "effect"
import { createHash, createHmac } from "node:crypto"

/**
 * s3-media: rewrite outbound LLM request images from inline base64 to
 * content-addressed object-storage URLs.
 *
 * Zero npm dependencies: `effect` resolves from the server runtime, SigV4 is
 * signed with node:crypto, and the default export is a bare plugin object.
 *
 * Wire shapes matched:
 *   1. OpenAI Responses: { type: "input_image", image_url: "data:image/...;base64,..." }
 *   2. OpenAI Chat:      { type: "image_url", image_url: { url: "data:image/...;base64,..." } }
 *   3. Anthropic:        { type: "image", source: { type: "base64", media_type, data } }
 *
 * Unknown shapes pass through untouched. Every failure keeps the original
 * base64; the hook never fails the request.
 */

const DATA_URL = /^data:(image\/[a-z0-9.+-]+);base64,(.*)$/s
const EXTENSIONS = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
} as const
const sha256Hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex")
const hmac = (key: string | Uint8Array, data: string) => createHmac("sha256", key).update(data).digest()

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

interface Leaf {
  readonly mime: string
  readonly base64: string
  readonly set: (url: string) => void
}

// The three shapes are disjoint (image_url string vs object vs source object).
const SHAPES: Array<(obj: Record<string, unknown>) => Leaf | undefined> = [
  (obj) => {
    if (obj.type !== "input_image" || typeof obj.image_url !== "string") return
    const match = DATA_URL.exec(obj.image_url)
    if (!match || match[1] === undefined || match[2] === undefined) return
    return { mime: match[1], base64: match[2], set: (url) => void (obj.image_url = url) }
  },
  (obj) => {
    if (obj.type !== "image_url" || !isRecord(obj.image_url) || typeof obj.image_url.url !== "string") return
    const match = DATA_URL.exec(obj.image_url.url)
    if (!match || match[1] === undefined || match[2] === undefined) return
    const image = obj.image_url
    return { mime: match[1], base64: match[2], set: (url) => void (image.url = url) }
  },
  (obj) => {
    if (obj.type !== "image" || !isRecord(obj.source) || obj.source.type !== "base64") return
    const source = obj.source
    if (typeof source.media_type !== "string" || !source.media_type.startsWith("image/")) return
    if (typeof source.data !== "string") return
    return { mime: source.media_type, base64: source.data, set: (url) => void (obj.source = { type: "url", url }) }
  },
]

interface Options {
  providers?: string[]
  /** Full base URL including the bucket: virtual-hosted (https://bucket.s3.region.amazonaws.com) or path-style (https://host:9000/bucket). */
  endpoint: string
  /** SigV4 signing scope region only; never used to build URLs. */
  region: string
  /** Public URL base for references; defaults to the endpoint (set separately when signing and serving differ, e.g. R2 / MinIO behind a CDN). */
  publicBase?: string
  prefix?: string
  dryRun?: boolean
  minBytes?: number
  /** ACL header name; "" disables. Inferred from the endpoint host: x-cos-acl for *.myqcloud.com, otherwise x-amz-acl. */
  aclHeader?: string
}

const configure = (options: Options) => {
  const providers = Array.isArray(options.providers) ? options.providers.filter((item) => typeof item === "string") : []
  const endpoint = typeof options.endpoint === "string" ? options.endpoint.replace(/\/+$/, "") : ""
  if (endpoint === "")
    throw new Error(
      "s3-media: options.endpoint is required (full base URL including the bucket, e.g. https://bucket.cos.ap-guangzhou.myqcloud.com)",
    )
  if (typeof options.region !== "string" || options.region === "") throw new Error("s3-media: options.region is required (SigV4 signing scope)")
  const inferredAcl = /(^|\.)myqcloud\.com$/.test(new URL(endpoint).hostname) ? "x-cos-acl" : "x-amz-acl"
  return {
    providers,
    region: options.region,
    endpoint,
    publicBase: (options.publicBase ?? endpoint).replace(/\/+$/, ""),
    prefix: options.prefix ?? "opencode-media",
    dryRun: options.dryRun === true,
    minBytes: typeof options.minBytes === "number" ? options.minBytes : 0,
    aclHeader: typeof options.aclHeader === "string" ? options.aclHeader : inferredAcl,
  }
}

const fmtBytes = (bytes: number) =>
  bytes >= 1048576 ? `${(bytes / 1048576).toFixed(2)} MiB` : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${bytes} B`

// AWS SigV4 header signing for one PUT. Works for S3-compatible endpoints
// including Tencent COS (verified against ap-guangzhou).
const signedPut = async (
  credentials: { accessKeyId: string; secretAccessKey: string },
  config: { region: string; aclHeader: string },
  url: string,
  key: string,
  mime: string,
  bytes: Uint8Array,
): Promise<Response> => {
  const target = new URL(`${url}/${key}`)
  const now = new Date()
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "")
  const date = amzDate.slice(0, 8)
  const payloadHash = sha256Hex(bytes)

  const headers: Record<string, string> = {
    host: target.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    "content-type": mime,
  }
  // Empty aclHeader skips the header entirely (e.g. Cloudflare R2 has no ACL
  // semantics and relies on bucket-level public access).
  if (config.aclHeader !== "") headers[config.aclHeader] = "public-read"

  const signedHeaders = Object.keys(headers).sort().join(";")
  const canonicalHeaders = Object.keys(headers)
    .sort()
    .map((name) => `${name}:${(headers[name] as string).trim()}\n`)
    .join("")
  const canonicalRequest = [
    "PUT",
    target.pathname,
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n")

  const scope = `${date}/${config.region}/s3/aws4_request`
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n")
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, date), config.region), "s3"), "aws4_request")
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex")

  return fetch(target, {
    method: "PUT",
    body: bytes,
    headers: {
      ...headers,
      Authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
  })
}

export default {
  id: "hmsy.s3-media",
  effect: (ctx: any) =>
    Effect.gen(function* () {
      const config = configure(ctx.options as Options)

      let accessKeyId = process.env.S3_MEDIA_ACCESS_KEY_ID
      let secretAccessKey = process.env.S3_MEDIA_SECRET_ACCESS_KEY
      const credentialsPath = `${process.env.XDG_CONFIG_HOME ?? `${process.env.HOME ?? "/root"}/.config`}/opencode/s3-media-credentials.json`
      if (accessKeyId === undefined || secretAccessKey === undefined) {
        const loaded = yield* Effect.tryPromise({
          try: () => Bun.file(credentialsPath).json() as Promise<unknown>,
          catch: () => undefined,
        })
        if (isRecord(loaded)) {
          if (typeof loaded.accessKeyId === "string") accessKeyId ??= loaded.accessKeyId
          if (typeof loaded.secretAccessKey === "string") secretAccessKey ??= loaded.secretAccessKey
        }
      }
      const credentials =
        accessKeyId !== undefined && secretAccessKey !== undefined ? { accessKeyId, secretAccessKey } : undefined
      if (credentials === undefined)
        throw new Error(`s3-media: set S3_MEDIA_* env vars or create ${credentialsPath}`)

      const pending = new Map<string, Promise<string>>()
      const objectUrl = (mime: string, digest: string) =>
        `${config.publicBase}/${config.prefix}/${digest}.${EXTENSIONS[mime as keyof typeof EXTENSIONS] ?? "bin"}`

      // In-process cache only, by deliberate choice: dropping the persistent KV
      // layer means a manually cleared bucket self-heals on the next request —
      // the cache dies with the process, and every miss re-uploads to the same
      // content-addressed URL. Cost: one re-upload per image per process
      // lifetime.
      const memoryCache = new Map<string, string>()

      const awaitUpload = (task: Promise<string>) =>
        Effect.exit(Effect.promise(() => task)).pipe(
          Effect.map((exit) => (exit._tag === "Success" ? exit.value : undefined)),
        )

      // Never fails: undefined keeps the inline base64.
      const toUrl = (mime: string, base64: string) =>
        Effect.gen(function* () {
          const bytes = Buffer.from(base64, "base64")
          if (bytes.byteLength < config.minBytes) return undefined

          const digest = sha256Hex(bytes)
          const extension = EXTENSIONS[mime as keyof typeof EXTENSIONS] ?? "bin"
          const url = objectUrl(mime, digest)

          const cached = memoryCache.get(digest)
          if (cached !== undefined) return cached

          const inFlight = pending.get(digest)
          if (inFlight !== undefined) return yield* awaitUpload(inFlight)

          const task = signedPut(credentials, config, config.endpoint, `${config.prefix}/${digest}.${extension}`, mime, bytes)
            .then((response): string => {
              if (!response.ok) throw new Error(`PUT failed: ${response.status}`)
              return url
            })
            .finally(() => pending.delete(digest))
          pending.set(digest, task)

          const uploaded = yield* awaitUpload(task)
          if (uploaded === undefined) {
            yield* Effect.logWarning(`s3-media: upload failed, keeping inline base64 (${digest.slice(0, 12)})`)
            return undefined
          }
          memoryCache.set(digest, uploaded)
          return uploaded
        })

      const hook = (event: { request: Request; sessionID: string }) =>
        Effect.gen(function* () {
          const contentType = event.request.headers.get("content-type") ?? ""
          if (!contentType.includes("application/json")) return
          // A compressed body (zstd/gzip, e.g. ChatGPT OAuth requests) is not
          // JSON text; Request.json() cannot decode it.
          if (event.request.headers.get("content-encoding") !== null) return

          // A body that does not parse must pass through untouched. The catch
          // value cannot be `undefined`: Effect treats that as a defect and the
          // whole exchange fails as a transport error instead.
          const parsed = yield* Effect.tryPromise({
            try: () => event.request.clone().json() as Promise<unknown>,
            catch: (cause) => cause,
          }).pipe(Effect.orElseSucceed(() => undefined))
          if (!isRecord(parsed)) return

          const leaves: Leaf[] = []
          let walked = 0
          const walk = (value: unknown, depth: number): void => {
            if (++walked > 100_000 || depth > 64) return
            if (Array.isArray(value)) {
              for (const item of value) walk(item, depth + 1)
              return
            }
            if (!isRecord(value)) return
            for (const shape of SHAPES) {
              const leaf = shape(value)
              if (leaf !== undefined) {
                leaves.push(leaf)
                return
              }
            }
            for (const child of Object.values(value)) walk(child, depth + 1)
          }
          walk(parsed, 0)

          // One-line observability, always on: wire body size (content-length
          // header, falling back to re-serialization) and message count
          // (messages[] for Chat/Anthropic, input[] for Responses).
          const contentLength = Number(event.request.headers.get("content-length"))
          const bodyBytes = contentLength > 0 ? contentLength : Buffer.byteLength(JSON.stringify(parsed))
          const messageCount = Array.isArray(parsed.messages)
            ? parsed.messages.length
            : Array.isArray(parsed.input)
              ? parsed.input.length
              : undefined

          let replaced = 0
          let base64Bytes = 0
          for (const leaf of leaves) {
            base64Bytes += Buffer.byteLength(leaf.base64, "utf8")
            if (config.dryRun) continue
            const url = yield* Effect.exit(toUrl(leaf.mime, leaf.base64)).pipe(
              Effect.flatMap((exit) => {
                if (exit._tag === "Failure")
                  return Effect.logWarning(
                    `s3-media: rewrite skipped (${JSON.stringify(exit.cause).slice(0, 200)})`,
                  ).pipe(Effect.as(undefined))
                return Effect.succeed(exit.value)
              }),
            )
            if (url === undefined) continue
            leaf.set(url)
            replaced += 1
          }

          // Re-serialize once; reused for the shrink arrow and the new Request.
          const rewritten = replaced > 0 ? JSON.stringify(parsed) : undefined

          const parts = [`body ${fmtBytes(bodyBytes)}`]
          if (messageCount !== undefined) parts.push(`${messageCount} messages`)
          parts.push(`${config.dryRun ? leaves.length : replaced}/${leaves.length} images`)
          if (base64Bytes > 0) parts.push(`${fmtBytes(base64Bytes)} of base64`)
          if (rewritten !== undefined) parts.push(`→ ${fmtBytes(Buffer.byteLength(rewritten))}`)
          yield* Effect.log(`s3-media ${config.dryRun ? "[dry-run] " : ""}${event.sessionID}: ${parts.join(", ")}`)

          if (rewritten === undefined) return

          event.request = new Request(event.request, { body: rewritten })
        })

      // Provider scoping is optional: with no `providers` list the hook applies
      // to every native provider. Unknown wire shapes (Gemini, Bedrock, ...)
      // never match and pass through untouched.
      if (config.providers.length > 0) {
        for (const providerID of config.providers) {
          yield* ctx.session.hook("http.request", hook, { providerID })
        }
      } else {
        yield* ctx.session.hook("http.request", hook)
      }
      yield* Effect.log(
        `s3-media active: ${config.providers.length > 0 ? `providers=[${config.providers.join(", ")}]` : "all providers"} endpoint=${config.endpoint} dryRun=${config.dryRun}`,
      )
    }),
}
