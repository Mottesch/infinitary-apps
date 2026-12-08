import type { SecureContext } from "node:tls";
import { Client, credentials, Metadata, type ServiceError } from "@grpc/grpc-js";
import type { UsageReportingRefusalReason } from "@shared/usage";

/**
 * OTLP over gRPC to one collector address, for Claude's forward and the
 * usage report alike (docs/usage-report.md, "Sending"): one unary Export call
 * per batch, carrying protobuf bytes someone else wrote, on a channel kept
 * between batches.
 */

export type GrpcSignal = "logs" | "metrics" | "traces";

const EXPORT: Record<GrpcSignal, string> = {
  logs: "/opentelemetry.proto.collector.logs.v1.LogsService/Export",
  metrics: "/opentelemetry.proto.collector.metrics.v1.MetricsService/Export",
  traces: "/opentelemetry.proto.collector.trace.v1.TraceService/Export",
};

/**
 * How long a kept channel stays connected with nothing to send. grpc-js
 * leaves an idle channel's connection unreferenced, so it never holds the
 * app open.
 */
const IDLE_MS = 30_000;

/**
 * Headers HTTP/2 forbids or gRPC sets itself: a setup's header of one of
 * these names would break the call, so it is left out.
 */
const NOT_METADATA = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "host",
  "te",
  "content-type",
  "content-length",
  "user-agent",
]);

/**
 * The call's gRPC status code, whether the collector sent it or grpc-js made
 * it up because no answer came (`answered` false), and why a batch was not
 * taken.
 */
export type GrpcAnswer = {
  code: number;
  answered: boolean;
  failure?: UsageReportingRefusalReason;
};

/** The certificate and TLS words in what Node and OpenSSL say when a secure connection fails. */
const SECURE_WORDS = /certificate|altnames|\bSSL\b|\bTLS|tlsv1/i;

/**
 * Why a call the collector never answered failed. grpc-js keeps only the
 * connection error's message ("No connection established. Last error: …"),
 * never its code, so a secure address's failure is read from Node's and
 * OpenSSL's own words for a certificate or handshake failure.
 */
function unansweredFailure(secure: boolean, error: ServiceError): UsageReportingRefusalReason {
  return secure && SECURE_WORDS.test(error.details ?? "") ? "secure-connection" : "unreachable";
}

export type GrpcCollector = {
  send(
    signal: GrpcSignal,
    body: Buffer,
    headers: Record<string, string>,
    timeoutMs: number,
  ): Promise<GrpcAnswer>;
};

/**
 * One collector's channel. `origin` is an http or https origin; a secure one
 * is reached with `secureContext`, the setup's certificate files or else the
 * computer's trusted list. Nothing is retried, so a batch is never delivered
 * twice. `note` hears each header left out, by name, once per channel;
 * header values never reach it.
 */
export function grpcCollector(
  origin: string,
  secureContext: SecureContext | undefined,
  note: (line: string) => void,
): GrpcCollector {
  const url = new URL(origin);
  const secure = url.protocol === "https:";
  const client = new Client(
    `${url.hostname}:${url.port || (secure ? "443" : "80")}`,
    secure && secureContext
      ? credentials.createFromSecureContext(secureContext)
      : secure
        ? credentials.createSsl()
        : credentials.createInsecure(),
    {
      "grpc.primary_user_agent": "infinitary",
      "grpc.client_idle_timeout_ms": IDLE_MS,
      "grpc.enable_retries": 0,
    },
  );
  const noted = new Set<string>();
  const leftOut = (name: string) => {
    if (noted.has(name)) return;
    noted.add(name);
    // i18n-exempt: a log line, never shown to a person
    note(`the reporting setup's ${name} header cannot go over gRPC; sending without it`);
  };
  const metadataOf = (headers: Record<string, string>): Metadata => {
    const metadata = new Metadata();
    for (const [given, value] of Object.entries(headers)) {
      const name = given.toLowerCase();
      if (NOT_METADATA.has(name) || name.startsWith("grpc-") || name.startsWith(":")) {
        leftOut(name);
        continue;
      }
      try {
        metadata.add(name, value);
      } catch {
        // grpc-js refuses a name or value gRPC metadata cannot carry, such as
        // a byte outside printable ASCII or a "-bin" name with text.
        leftOut(name);
      }
    }
    return metadata;
  };
  return {
    send: (signal, body, headers, timeoutMs) =>
      new Promise((resolve) => {
        const identity = (bytes: Buffer) => bytes;
        client.makeUnaryRequest(
          EXPORT[signal],
          identity,
          identity,
          body,
          metadataOf(headers),
          { deadline: Date.now() + timeoutMs },
          (error) => {
            if (!error) return resolve({ code: 0, answered: true });
            // A status the collector sent comes with its response metadata;
            // one grpc-js made up because no answer came has none.
            const answered = Object.keys(error.metadata?.getMap() ?? {}).length > 0;
            resolve(
              answered
                ? { code: error.code, answered, failure: "refused" }
                : { code: error.code, answered, failure: unansweredFailure(secure, error) },
            );
          },
        );
      }),
  };
}
