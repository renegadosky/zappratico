/**
 * Cliente de IA compatível com a API "OpenAI Chat Completions", feito para NÃO travar em produção:
 *  - timeout por tentativa (a requisição nunca fica pendurada)
 *  - novas tentativas automáticas em 429 / 5xx / rede / resposta vazia
 *  - modelo reserva (AI_FALLBACK_MODEL) na última tentativa
 *  - limite de tokens explícito e reenvio com mais espaço quando a resposta é cortada
 *  - leitura tolerante de JSON (cercas markdown, texto ao redor, JSON cortado)
 *
 * Variáveis de ambiente:
 *   AI_API_KEY          chave do provedor (obrigatória)
 *   AI_BASE_URL         padrão: Google Gemini (tem plano gratuito)
 *   AI_MODEL            padrão: gemini-2.5-flash
 *   AI_FALLBACK_MODEL   modelo reserva (padrão no Gemini: gemini-2.5-flash-lite)
 *   AI_TIMEOUT_MS       timeout por tentativa (padrão 40000)
 *   AI_REASONING_EFFORT "none" | "low" | "medium" | "high" (padrão "none" em modelos Gemini flash,
 *                       para o "raciocínio" interno não consumir a resposta e cortar o JSON)
 *
 * Exemplos de AI_BASE_URL:
 *   Gemini     https://generativelanguage.googleapis.com/v1beta/openai
 *   OpenAI     https://api.openai.com/v1
 *   Groq       https://api.groq.com/openai/v1
 *   OpenRouter https://openrouter.ai/api/v1
 */

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export class AiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
    this.name = "AiError";
  }
}

const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
const DEFAULT_MODEL = "gemini-2.5-flash";
const GEMINI_FALLBACK_MODEL = "gemini-2.5-flash-lite";
const MAX_ATTEMPTS = 3;

export function isAiConfigured(): boolean {
  return !!process.env.AI_API_KEY;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isRetryableStatus(status: number) {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

type Attempt = {
  content: string;
  finishReason: string | null;
};

async function requestOnce(args: {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: ChatMessage[];
  json: boolean;
  temperature?: number;
  maxTokens: number;
  reasoningEffort?: string;
  timeoutMs: number;
}): Promise<Attempt> {
  const res = await fetch(`${args.baseUrl}/chat/completions`, {
    method: "POST",
    signal: AbortSignal.timeout(args.timeoutMs),
    headers: { Authorization: `Bearer ${args.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: args.model,
      messages: args.messages,
      max_tokens: args.maxTokens,
      ...(args.temperature !== undefined && { temperature: args.temperature }),
      ...(args.json && { response_format: { type: "json_object" } }),
      ...(args.reasoningEffort && { reasoning_effort: args.reasoningEffort }),
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error("[ai] provider error", res.status, args.model, body.slice(0, 400));
    const retryAfter = Number(res.headers.get("retry-after"));
    const err = new AiError(
      res.status === 429
        ? "A IA está com muitas requisições no momento. Tente novamente em instantes."
        : res.status === 402
          ? "Créditos de IA esgotados no provedor."
          : res.status === 401 || res.status === 403
            ? "Chave de IA inválida ou sem permissão (confira AI_API_KEY)."
            : "Falha ao consultar o provedor de IA.",
      res.status,
    ) as AiError & { retryAfterMs?: number; badRequest?: string };
    if (Number.isFinite(retryAfter) && retryAfter > 0) err.retryAfterMs = Math.min(retryAfter * 1000, 8000);
    err.badRequest = res.status === 400 ? body : undefined;
    throw err;
  }

  const json: any = await res.json();
  const choice = json?.choices?.[0];
  const content = String(choice?.message?.content ?? "").trim();
  return { content, finishReason: choice?.finish_reason ?? null };
}

export async function chatCompletion(opts: {
  messages: ChatMessage[];
  json?: boolean;
  temperature?: number;
  /** Teto de tokens da resposta. Padrão 2048; use mais para respostas longas (ex.: gerar bot). */
  maxTokens?: number;
}): Promise<string> {
  const apiKey = process.env.AI_API_KEY;
  if (!apiKey) throw new AiError("IA não configurada (defina AI_API_KEY).", 503);

  const baseUrl = (process.env.AI_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const isGemini = baseUrl.includes("generativelanguage.googleapis.com");
  const primary = process.env.AI_MODEL || DEFAULT_MODEL;
  const fallback = process.env.AI_FALLBACK_MODEL || (isGemini ? GEMINI_FALLBACK_MODEL : "");
  const timeoutMs = Math.max(5000, Number(process.env.AI_TIMEOUT_MS) || 40_000);

  let reasoningEffort: string | undefined =
    process.env.AI_REASONING_EFFORT || (isGemini && /flash/i.test(primary) ? "none" : undefined);
  let maxTokens = opts.maxTokens ?? 2048;
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    // Última tentativa: usa o modelo reserva (se houver e for diferente).
    const model = attempt === MAX_ATTEMPTS && fallback && fallback !== primary ? fallback : primary;
    try {
      const out = await requestOnce({
        baseUrl,
        apiKey,
        model,
        messages: opts.messages,
        json: !!opts.json,
        temperature: opts.temperature,
        maxTokens,
        reasoningEffort: model === primary ? reasoningEffort : undefined,
        timeoutMs,
      });

      if (!out.content) throw new AiError("A IA devolveu uma resposta vazia.", 502);

      // Resposta cortada pelo limite de tokens: tenta de novo com mais espaço.
      if (out.finishReason === "length" && attempt < MAX_ATTEMPTS) {
        console.warn("[ai] resposta cortada (finish_reason=length); aumentando maxTokens", maxTokens);
        maxTokens = Math.min(maxTokens * 2, 16384);
        lastError = new AiError("Resposta da IA cortada.", 502);
        continue;
      }
      return out.content;
    } catch (e: any) {
      lastError = e;

      // O provedor recusou "reasoning_effort": repete sem ele, sem gastar a tentativa.
      if (e instanceof AiError && e.status === 400 && reasoningEffort && /reasoning/i.test(e.badRequest ?? "")) {
        reasoningEffort = undefined;
        attempt--;
        continue;
      }

      const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
      const networkError = e instanceof TypeError; // fetch failed
      const retryable =
        timedOut || networkError || (e instanceof AiError && (isRetryableStatus(e.status) || e.status === 502));
      if (!retryable || attempt === MAX_ATTEMPTS) break;

      const wait = e?.retryAfterMs ?? 700 * attempt * attempt;
      console.warn(`[ai] tentativa ${attempt} falhou (${timedOut ? "timeout" : (e?.message ?? e)}); nova tentativa em ${wait}ms`);
      await sleep(wait);
    }
  }

  if (lastError instanceof AiError) throw lastError;
  const timedOut = (lastError as any)?.name === "TimeoutError" || (lastError as any)?.name === "AbortError";
  throw new AiError(
    timedOut ? "A IA demorou demais para responder. Tente novamente." : "Não foi possível falar com a IA agora.",
    504,
  );
}

/**
 * Lê JSON devolvido por IA de forma tolerante: remove cercas ```json, ignora texto antes/depois
 * e tenta "fechar" JSON que foi cortado no meio. Devolve null se não houver como aproveitar.
 */
export function parseJsonLoose<T = any>(raw: string): T | null {
  if (!raw) return null;
  const text = raw
    .replace(/^﻿/, "")
    .replace(/```(?:json)?/gi, "")
    .trim();

  const tryParse = (s: string): T | null => {
    try {
      return JSON.parse(s) as T;
    } catch {
      return null;
    }
  };

  const direct = tryParse(text);
  if (direct !== null) return direct;

  const start = text.search(/[{[]/);
  if (start === -1) return null;
  const body = text.slice(start);

  const end = Math.max(body.lastIndexOf("}"), body.lastIndexOf("]"));
  if (end !== -1) {
    const sliced = tryParse(body.slice(0, end + 1));
    if (sliced !== null) return sliced;
  }
  return repairTruncatedJson<T>(body);
}

/** Fecha strings/colchetes/chaves abertos de um JSON cortado, descartando o trecho incompleto final. */
function repairTruncatedJson<T>(s: string): T | null {
  let attempts = 0;
  const floor = Math.max(1, s.length - 6000); // não descarta mais que ~6k caracteres
  for (let i = s.length; i > floor && attempts < 300; i--) {
    const ch = i === s.length ? "" : s[i];
    // pontos seguros de corte: fim do texto, antes de uma vírgula, ou depois de } ou ]
    let cut = -1;
    if (i === s.length) cut = s.length;
    else if (ch === ",") cut = i;
    else if (ch === "}" || ch === "]") cut = i + 1;
    if (cut < 0) continue;
    attempts++;
    const candidate = closeOpen(s.slice(0, cut));
    if (!candidate) continue;
    try {
      return JSON.parse(candidate) as T;
    } catch {
      /* tenta um corte anterior */
    }
  }
  return null;
}

function closeOpen(s: string): string | null {
  const stack: string[] = [];
  let inStr = false;
  let esc = false;
  for (const ch of s) {
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if (ch === "}" || ch === "]") {
      if (stack.pop() !== ch) return null;
    }
  }
  // Texto cortado no meio de uma string: não aproveitamos (evita mandar frase pela metade).
  if (inStr) return null;
  const out = s.replace(/,\s*$/, "");
  return out + stack.reverse().join("");
}
