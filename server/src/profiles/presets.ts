// The presets (SPEC §5), the LLM platforms and then other APIs, as data. Changing one means raising its version, or no
// upstream ever sees the change; a test holds this.
//
// The LLM allowlists leave out batch, files, fine-tune, and multipart audio and image routes (SPEC §7). An LLM preset's
// name is also its section in the price table, so renaming one loses its prices.
import type { Auth } from "./profile.ts";

// Everything about an upstream that a preset supplies: where it is and how it authenticates.
export type Spec = {
  profile: string;
  host: string;
  port: number;
  tls: boolean;
  serverName: string; // the TLS server name, when it is not host
  paths: string[];
  injectUsage: boolean;
  auth: Auth;
  sdkEnv: string; // the variable an SDK reads its key from
  sdkBasePath: string; // appended to kman's URL to make an SDK's base URL
};

// A template for a well-known upstream. An upstream copies its spec once, when it is added, and changes only when the
// operator syncs it.
export type Preset = { name: string; title: string; version: number; spec: Spec };

const header = (template: string): Auth => ({ style: "header", header: template, basicUsername: "" });
const bearer = header("Authorization: Bearer {key}");

type Entry = Omit<Preset, "spec"> & { spec: Omit<Spec, "port" | "tls" | "serverName" | "injectUsage" | "sdkBasePath"> & { injectUsage?: true; sdkBasePath?: string } };

const entries: Entry[] = [
  { name: "openai", title: "OpenAI", version: 1, spec: {
    profile: "openai", host: "api.openai.com", injectUsage: true,
    auth: bearer, sdkEnv: "OPENAI_API_KEY", sdkBasePath: "/v1",
    paths: [
      "POST /v1/chat/completions",
      "POST /v1/completions",
      "POST /v1/embeddings",
      "POST /v1/responses",
      "POST /v1/responses/**",
      "GET /v1/responses/**",
      "POST /v1/images/generations",
      "POST /v1/audio/speech",
      "POST /v1/moderations",
      "GET /v1/models",
      "GET /v1/models/*",
    ],
  } },
  { name: "anthropic", title: "Anthropic", version: 1, spec: {
    profile: "anthropic", host: "api.anthropic.com",
    auth: header("x-api-key: {key}"), sdkEnv: "ANTHROPIC_API_KEY",
    paths: [
      "POST /v1/messages",
      "POST /v1/messages/count_tokens",
      "POST /v1/complete",
      "GET /v1/models",
      "GET /v1/models/*",
    ],
  } },
  { name: "openrouter", title: "OpenRouter", version: 1, spec: {
    profile: "openai", host: "openrouter.ai", injectUsage: true,
    auth: bearer, sdkEnv: "OPENROUTER_API_KEY", sdkBasePath: "/api/v1",
    paths: [
      "POST /api/v1/chat/completions",
      "GET /api/v1/models",
      "GET /api/v1/models/*",
    ],
  } },
  { name: "gemini", title: "Google Gemini (OpenAI-compatible)", version: 1, spec: {
    profile: "openai", host: "generativelanguage.googleapis.com", injectUsage: true,
    auth: bearer, sdkEnv: "GEMINI_API_KEY", sdkBasePath: "/v1beta/openai",
    paths: [
      "POST /v1beta/openai/chat/completions",
      "POST /v1beta/openai/embeddings",
      "GET /v1beta/openai/models",
      "GET /v1beta/openai/models/**",
    ],
  } },
  { name: "groq", title: "Groq", version: 1, spec: {
    profile: "openai", host: "api.groq.com", injectUsage: true,
    auth: bearer, sdkEnv: "GROQ_API_KEY", sdkBasePath: "/openai/v1",
    paths: [
      "POST /openai/v1/chat/completions",
      "POST /openai/v1/responses",
      "GET /openai/v1/models",
      "GET /openai/v1/models/**",
    ],
  } },
  { name: "mistral", title: "Mistral", version: 1, spec: {
    profile: "openai", host: "api.mistral.ai",
    auth: bearer, sdkEnv: "MISTRAL_API_KEY", sdkBasePath: "/v1",
    paths: [
      "POST /v1/chat/completions",
      "POST /v1/fim/completions",
      "POST /v1/embeddings",
      "GET /v1/models",
      "GET /v1/models/*",
    ],
  } },
  { name: "deepseek", title: "DeepSeek", version: 1, spec: {
    profile: "openai", host: "api.deepseek.com", injectUsage: true,
    auth: bearer, sdkEnv: "DEEPSEEK_API_KEY",
    paths: [
      "POST /chat/completions",
      "POST /v1/chat/completions",
      "GET /models",
      "GET /v1/models",
    ],
  } },
  { name: "xai", title: "xAI (Grok)", version: 1, spec: {
    profile: "openai", host: "api.x.ai", injectUsage: true,
    auth: bearer, sdkEnv: "XAI_API_KEY", sdkBasePath: "/v1",
    paths: [
      "POST /v1/chat/completions",
      "POST /v1/responses",
      "GET /v1/responses/*",
      "GET /v1/models",
      "GET /v1/models/*",
    ],
  } },
  { name: "together", title: "Together AI", version: 1, spec: {
    profile: "openai", host: "api.together.xyz", injectUsage: true,
    auth: bearer, sdkEnv: "TOGETHER_API_KEY", sdkBasePath: "/v1",
    paths: [
      "POST /v1/chat/completions",
      "POST /v1/completions",
      "POST /v1/embeddings",
      "GET /v1/models",
    ],
  } },
  { name: "fireworks", title: "Fireworks AI", version: 1, spec: {
    profile: "openai", host: "api.fireworks.ai", injectUsage: true,
    auth: bearer, sdkEnv: "FIREWORKS_API_KEY", sdkBasePath: "/inference/v1",
    paths: [
      "POST /inference/v1/chat/completions",
      "POST /inference/v1/completions",
      "POST /inference/v1/embeddings",
    ],
  } },
  { name: "cerebras", title: "Cerebras", version: 1, spec: {
    profile: "openai", host: "api.cerebras.ai",
    auth: bearer, sdkEnv: "CEREBRAS_API_KEY", sdkBasePath: "/v1",
    paths: [
      "POST /v1/chat/completions",
      "POST /v1/completions",
      "GET /v1/models",
      "GET /v1/models/*",
    ],
  } },

  { name: "stripe", title: "Stripe", version: 1, spec: {
    profile: "generic", host: "api.stripe.com",
    auth: bearer, sdkEnv: "STRIPE_SECRET_KEY",
    paths: [
      "POST /v1/payment_intents",
      "GET /v1/payment_intents/*",
      "POST /v1/payment_intents/*",
      "POST /v1/payment_intents/*/confirm",
      "POST /v1/payment_intents/*/cancel",
      "POST /v1/checkout/sessions",
      "GET /v1/checkout/sessions/*",
      "POST /v1/customers",
      "GET /v1/customers",
      "GET /v1/customers/*",
      "POST /v1/customers/*",
      "GET /v1/charges",
      "GET /v1/charges/*",
      "GET /v1/prices",
      "GET /v1/products",
      "GET /v1/subscriptions",
      "GET /v1/subscriptions/*",
      "GET /v1/invoices",
      "GET /v1/invoices/*",
    ],
  } },
  { name: "github", title: "GitHub", version: 1, spec: {
    profile: "generic", host: "api.github.com",
    auth: bearer, sdkEnv: "GITHUB_TOKEN",
    paths: [
      "GET /user",
      "GET /user/repos",
      "GET /repos/**",
      "GET /orgs/*/repos",
      "GET /search/**",
      "POST /repos/*/*/issues",
      "PATCH /repos/*/*/issues/*",
      "POST /repos/*/*/issues/*/comments",
      "POST /repos/*/*/pulls",
      "POST /repos/*/*/pulls/*/reviews",
    ],
  } },
  { name: "slack", title: "Slack", version: 1, spec: {
    profile: "generic", host: "slack.com",
    auth: bearer, sdkEnv: "SLACK_BOT_TOKEN", sdkBasePath: "/api",
    paths: [
      "POST /api/auth.test",
      "POST /api/chat.postMessage",
      "POST /api/chat.postEphemeral",
      "POST /api/chat.update",
      "POST /api/reactions.add",
      "* /api/conversations.list",
      "* /api/conversations.history",
      "* /api/conversations.replies",
      "* /api/users.info",
      "POST /api/files.getUploadURLExternal",
      "POST /api/files.completeUploadExternal",
    ],
  } },
  { name: "twilio", title: "Twilio", version: 1, spec: {
    profile: "generic", host: "api.twilio.com",
    auth: { style: "basic", header: "", basicUsername: "" }, sdkEnv: "TWILIO_AUTH_TOKEN",
    paths: [
      "POST /2010-04-01/Accounts/*/Messages.json",
      "GET /2010-04-01/Accounts/*/Messages.json",
      "GET /2010-04-01/Accounts/*/Messages/*",
      "POST /2010-04-01/Accounts/*/Calls.json",
      "GET /2010-04-01/Accounts/*/Calls/*",
    ],
  } },
  { name: "sendgrid", title: "SendGrid", version: 1, spec: {
    profile: "generic", host: "api.sendgrid.com",
    auth: bearer, sdkEnv: "SENDGRID_API_KEY",
    paths: [
      "POST /v3/mail/send",
      "GET /v3/templates",
      "GET /v3/templates/*",
    ],
  } },
  { name: "resend", title: "Resend", version: 1, spec: {
    profile: "generic", host: "api.resend.com",
    auth: bearer, sdkEnv: "RESEND_API_KEY",
    paths: [
      "POST /emails",
      "POST /emails/batch",
      "GET /emails/*",
    ],
  } },
  { name: "postmark", title: "Postmark", version: 1, spec: {
    profile: "generic", host: "api.postmarkapp.com",
    auth: header("X-Postmark-Server-Token: {key}"), sdkEnv: "POSTMARK_SERVER_TOKEN",
    paths: [
      "POST /email",
      "POST /email/batch",
      "POST /email/withTemplate",
      "POST /email/batchWithTemplates",
      "GET /messages/outbound",
      "GET /messages/outbound/*/details",
    ],
  } },
  { name: "cloudflare", title: "Cloudflare", version: 1, spec: {
    profile: "generic", host: "api.cloudflare.com",
    auth: bearer, sdkEnv: "CLOUDFLARE_API_TOKEN", sdkBasePath: "/client/v4",
    paths: [
      "GET /client/v4/user/tokens/verify",
      "GET /client/v4/zones",
      "GET /client/v4/zones/*",
      "GET /client/v4/zones/*/dns_records",
      "GET /client/v4/zones/*/dns_records/*",
      "POST /client/v4/zones/*/dns_records",
      "PATCH /client/v4/zones/*/dns_records/*",
      "DELETE /client/v4/zones/*/dns_records/*",
      "POST /client/v4/zones/*/purge_cache",
    ],
  } },
  { name: "linear", title: "Linear", version: 1, spec: {
    profile: "generic", host: "api.linear.app",
    auth: header("Authorization: {key}"), sdkEnv: "LINEAR_API_KEY",
    paths: [
      "POST /graphql",
    ],
  } },
  { name: "notion", title: "Notion", version: 1, spec: {
    profile: "generic", host: "api.notion.com",
    auth: bearer, sdkEnv: "NOTION_TOKEN",
    paths: [
      "GET /v1/users/me",
      "POST /v1/search",
      "POST /v1/pages",
      "GET /v1/pages/*",
      "PATCH /v1/pages/*",
      "GET /v1/databases/*",
      "POST /v1/databases/*/query",
      "GET /v1/data_sources/*",
      "POST /v1/data_sources/*/query",
      "GET /v1/blocks/*",
      "GET /v1/blocks/*/children",
      "PATCH /v1/blocks/*/children",
    ],
  } },
];

// Every preset, in display order. The caller may change what it gets. Every one is on 443 over TLS.
export function presets(): Preset[] {
  return entries.map(({ spec, ...preset }) => ({
    ...preset,
    spec: { port: 443, tls: true, serverName: "", injectUsage: false, sdkBasePath: "", ...spec, paths: [...spec.paths], auth: { ...spec.auth } },
  }));
}
