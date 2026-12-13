export interface KeySnippetInput {
  secret: string;
  baseURL: string;
  sdkEnv?: string;
  profile?: string;
}

export interface KeySnippets {
  envLines: string;
  curl: string;
  python: string;
  node: string;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildKeySnippets(input: KeySnippetInput): KeySnippets {
  const baseURL = input.baseURL.replace(/\/+$/, "");
  const secret = input.secret;
  const profile = input.profile ?? "openai";
  const envVar = input.sdkEnv || (profile === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY");
  const baseVar =
    envVar === "OPENAI_API_KEY"
      ? "OPENAI_BASE_URL"
      : envVar === "ANTHROPIC_API_KEY"
        ? "ANTHROPIC_BASE_URL"
        : "";

  const envList = [`export ${envVar}=${shellSingleQuote(secret)}`];
  if (baseVar && baseURL) {
    envList.push(`export ${baseVar}=${shellSingleQuote(baseURL)}`);
  }

  if (profile === "anthropic") {
    const endpoint = baseURL ? `${baseURL}/v1/messages` : "/v1/messages";
    return {
      envLines: envList.join("\n"),
      curl: [
        `curl -sS ${shellSingleQuote(endpoint)} \\`,
        `  -H "x-api-key: ${secret}" \\`,
        `  -H "anthropic-version: 2023-06-01" \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -d '{"model":"claude-3-5-sonnet-latest","max_tokens":128,"messages":[{"role":"user","content":"Hello"}]}'`,
      ].join("\n"),
      python: [
        "import anthropic",
        "",
        "client = anthropic.Anthropic(",
        `    api_key=${JSON.stringify(secret)},`,
        `    base_url=${JSON.stringify(baseURL)},`,
        ")",
        "msg = client.messages.create(",
        '    model="claude-3-5-sonnet-latest",',
        "    max_tokens=128,",
        '    messages=[{"role": "user", "content": "Hello"}],',
        ")",
        "print(msg.content)",
      ].join("\n"),
      node: [
        'import Anthropic from "@anthropic-ai/sdk";',
        "",
        "const client = new Anthropic({",
        `  apiKey: ${JSON.stringify(secret)},`,
        `  baseURL: ${JSON.stringify(baseURL)},`,
        "});",
        "const msg = await client.messages.create({",
        '  model: "claude-3-5-sonnet-latest",',
        "  max_tokens: 128,",
        '  messages: [{ role: "user", content: "Hello" }],',
        "});",
        "console.log(msg.content);",
      ].join("\n"),
    };
  }

  if (profile === "generic") {
    const endpoint = baseURL ? `${baseURL}/v1/chat/completions` : "/v1/chat/completions";
    return {
      envLines: envList.join("\n"),
      curl: [
        `curl -sS ${shellSingleQuote(endpoint)} \\`,
        `  -H "Authorization: Bearer ${secret}" \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -d '{"hello":"world"}'`,
      ].join("\n"),
      python: [
        "import urllib.request",
        "import json",
        "",
        `req = urllib.request.Request(`,
        `    ${JSON.stringify(endpoint)},`,
        '    data=json.dumps({"hello": "world"}).encode(),',
        `    headers={"Authorization": "Bearer " + ${JSON.stringify(secret)}, "Content-Type": "application/json"},`,
        ")",
        "with urllib.request.urlopen(req) as resp:",
        "    print(resp.read().decode())",
      ].join("\n"),
      node: [
        `const res = await fetch(${JSON.stringify(endpoint)}, {`,
        '  method: "POST",',
        "  headers: {",
        `    Authorization: "Bearer " + ${JSON.stringify(secret)},`,
        '    "Content-Type": "application/json",',
        "  },",
        '  body: JSON.stringify({ hello: "world" }),',
        "});",
        "console.log(await res.text());",
      ].join("\n"),
    };
  }

  const endpoint = baseURL ? `${baseURL}/chat/completions` : "/chat/completions";
  return {
    envLines: envList.join("\n"),
    curl: [
      `curl -sS ${shellSingleQuote(endpoint)} \\`,
      `  -H "Authorization: Bearer ${secret}" \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Hello"}]}'`,
    ].join("\n"),
    python: [
      "from openai import OpenAI",
      "",
      "client = OpenAI(",
      `    api_key=${JSON.stringify(secret)},`,
      `    base_url=${JSON.stringify(baseURL)},`,
      ")",
      "resp = client.chat.completions.create(",
      '    model="gpt-4o-mini",',
      '    messages=[{"role": "user", "content": "Hello"}],',
      ")",
      "print(resp.choices[0].message.content)",
    ].join("\n"),
    node: [
      'import OpenAI from "openai";',
      "",
      "const client = new OpenAI({",
      `  apiKey: ${JSON.stringify(secret)},`,
      `  baseURL: ${JSON.stringify(baseURL)},`,
      "});",
      "const resp = await client.chat.completions.create({",
      '  model: "gpt-4o-mini",',
      '  messages: [{ role: "user", content: "Hello" }],',
      "});",
      "console.log(resp.choices[0]?.message?.content);",
    ].join("\n"),
  };
}
