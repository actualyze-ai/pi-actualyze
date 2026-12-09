export const ACTUALYZE_PROVIDER_ID = "actualyze";
export const ACTUALYZE_PROVIDER_NAME = "Actualyze";
/**
 * A target label that names `https://<label>.actualyze.ai`, read from the
 * environment and from saved logins, which Actualyze Desktop writes with it.
 * `ACTUALYZE_URL` names any server.
 */
export const ACTUALYZE_TARGET_ENV = "ACTUALYZE_TARGET";
export const ACTUALYZE_API_KEY_ENV = "ACTUALYZE_API_KEY";
/**
 * Address of the Actualyze server, such as `https://actualyze.example.com`,
 * the variable Actualyze Desktop sets for the runs it launches.
 */
export const ACTUALYZE_URL_ENV = "ACTUALYZE_URL";
/**
 * Full OpenAI base URL of the Actualyze server a launcher points one run at,
 * such as `https://actualyze.example.com/openai/v1`.
 */
export const ACTUALYZE_OPENAI_BASE_URL_ENV = "ACTUALYZE_OPENAI_BASE_URL";
/** pi CLI flag (`--actualyze-url <address>`) that selects a server. */
export const ACTUALYZE_URL_FLAG = "actualyze-url";
/** pi CLI flag (`--actualyze-target <label>`) that selects a target label. */
export const ACTUALYZE_TARGET_FLAG = "actualyze-target";
/** Target value (`ACTUALYZE_TARGET=-`) that selects no `*.actualyze.ai` target and so no default. */
export const ACTUALYZE_NO_TARGET = "-";
/** Production target (https://app.actualyze.ai), used when nothing names a server. */
export const ACTUALYZE_DEFAULT_TARGET = "app";
export const ACTUALYZE_API_PATH = "/openai/v1";
/** Request header through which Actualyze records which agent and run made a call. */
export const ACTUALYZE_REQUEST_METADATA_HEADER = "X-Actualyze-Request-Metadata";
export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAX_TOKENS = 16_384;
export const DEFAULT_REQUEST_BUDGET_MS = 10_000;
/**
 * How long pi's start waits for the catalog the extension fetches on a stored
 * key when the command line names no Actualyze model. pi's own refresh fetches
 * it later, so an endpoint that does not answer delays such a start by at most
 * this.
 */
export const STARTUP_CATALOG_BUDGET_MS = 3_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
export const MAX_MODEL_ID_LENGTH = 512;
