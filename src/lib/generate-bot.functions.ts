import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { AiError, chatCompletion, isAiConfigured, parseJsonLoose } from "@/server/ai.server";

const InputSchema = z.object({
  description: z.string().min(1).max(4000),
  segment: z.string().max(200).optional().default(""),
  audience: z.string().max(500).optional().default(""),
  goal: z.string().max(200).optional().default("vendas"),
  tone_preference: z.string().max(200).optional().default(""),
  ticket: z.string().max(200).optional().default(""),
});

/** Gera um bot de vendas completo (persona, fluxo, produtos...) via IA. */
export const generateBot = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => InputSchema.parse(data))
  .handler(async ({ data }) => {
    const { description, segment, audience, goal, tone_preference, ticket } = data;
    if (!isAiConfigured()) throw new Error("IA não configurada (defina AI_API_KEY no servidor).");

    const systemPrompt = `Você é uma estrategista sênior de bots de vendas no WhatsApp para pequenos e médios negócios brasileiros.
Sua tarefa é projetar um bot COMPLETO, PROFISSIONAL e PRONTO PARA USO — não um esqueleto genérico.

Princípios obrigatórios:
1. PERSONA com nome próprio, voz consistente e papel claro (ex: "Lia, consultora de estilo").
2. COPYWRITING persuasivo: gatilhos (escassez, prova social, autoridade, reciprocidade) usados com bom senso.
3. ESTRUTURA de funil: abertura → qualificação → apresentação de valor → catálogo → quebra de objeção → fechamento → pós-venda.
4. PORTUGUÊS BRASILEIRO natural, com emojis pontuais (1–2 por mensagem, nunca demais).
5. NUNCA pedir nome ou endereço logo de cara. Só na hora de fechar o pedido.
6. Tom adequado ao segmento (luxo ≠ delivery ≠ infoproduto).
7. Quebras de objeção específicas do nicho (preço, prazo, confiança, dúvida técnica).
8. CTAs claros em todo bloco de venda.

Tipos de bloco permitidos no flow:
- message: { type, text }
- menu: { type, text, options[] }
- question: { type, text, field }   // field em snake_case
- catalog: { type, text }
- address: { type, text }
- payment: { type, text, methods[] }
- upsell: { type, text }
- cross_sell: { type, text }
- objection: { type, text }         // resposta pronta a objeção comum
- social_proof: { type, text }      // depoimento/case
- urgency: { type, text }           // escassez/tempo limitado
- human_handoff: { type, text }
- post_sale: { type, text }
- followup: { type, text, delay_hours }  // mensagem de recuperação

Use 10 a 14 blocos. Cada texto deve parecer escrito por um humano vendedor experiente do nicho.`;

    const userPrompt = `Segmento: ${segment || "geral"}
Público-alvo: ${audience || "não especificado"}
Objetivo principal: ${goal}
Tom desejado: ${tone_preference || "decidir conforme o segmento"}
Ticket médio: ${ticket || "não informado"}

Descrição do negócio:
${description}

Gere:
- nome do bot (com personalidade)
- tagline curta
- tom de voz
- persona (1 frase descrevendo quem é o bot)
- 3 a 5 propostas de valor curtas (value_props)
- 3 ganchos de abertura distintos (opening_hooks) — frases para iniciar conversa
- 3 a 5 objeções comuns com resposta pronta (objection_handlers)
- fluxo completo de 10 a 14 blocos (flow)
- 3 a 5 sugestões de produtos com nome, descrição curta e preço em reais (suggested_products)
- 3 mensagens promocionais prontas (promotional_messages)
- 3 KPIs que o lojista deve acompanhar (kpis)`;

    const messages = [
      { role: "system" as const, content: systemPrompt },
      {
        role: "user" as const,
        content: userPrompt + `\n\nResponda SOMENTE com JSON válido (sem markdown, sem texto extra) no formato exato:\n{\n  "bot_name": "string",\n  "tagline": "string",\n  "persona": "string",\n  "tone": "formal|casual|engraçado|vendedor|premium|neutro|consultivo|amigável",\n  "value_props": ["3 a 5 strings"],\n  "opening_hooks": ["exatamente 3 strings"],\n  "objection_handlers": [{"objection":"string","response":"string"}],\n  "flow": [{"type":"string","text":"string","options":["opcional"],"field":"opcional","methods":["opcional"],"delay_hours":0}],\n  "suggested_products": [{"name":"string","description":"string","price_brl":0}],\n  "promotional_messages": ["exatamente 3 strings"],\n  "kpis": ["exatamente 3 strings"]\n}`,
      },
    ];

    // Até 2 rodadas: se a IA devolver algo inutilizável (JSON quebrado / sem fluxo), tenta de novo.
    let lastErr = "A IA não conseguiu gerar o bot. Tente novamente.";
    for (let round = 1; round <= 2; round++) {
      let raw = "";
      try {
        raw = await chatCompletion({ json: true, messages, maxTokens: 8192 });
      } catch (e) {
        if (e instanceof AiError) throw new Error(e.message);
        throw e;
      }

      const parsed = parseJsonLoose<Record<string, any>>(raw);
      const normalized = parsed && typeof parsed === "object" ? normalizeBot(parsed) : null;
      if (normalized) return normalized;
      console.warn(`[generate-bot] resposta inutilizável na rodada ${round}`, raw.slice(0, 200));
      lastErr = "A IA devolveu uma resposta incompleta. Tente novamente.";
    }
    throw new Error(lastErr);
  });

const strArr = (v: unknown, max: number): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").slice(0, max) : [];

/** Garante o formato que a tela espera (evita quebrar a UI se a IA omitir campos). Retorna null se não há fluxo. */
function normalizeBot(p: Record<string, any>): Record<string, unknown> | null {
  const flow = (Array.isArray(p.flow) ? p.flow : [])
    .filter((b: any) => b && typeof b === "object" && typeof b.text === "string" && b.text.trim())
    .slice(0, 30)
    .map((b: any) => ({
      ...b,
      type: typeof b.type === "string" && b.type ? b.type : "message",
      options: Array.isArray(b.options) ? b.options.filter((o: unknown) => typeof o === "string") : undefined,
    }));
  if (flow.length === 0) return null;

  return {
    ...p,
    bot_name: typeof p.bot_name === "string" && p.bot_name.trim() ? p.bot_name.trim() : "Meu Bot",
    tagline: typeof p.tagline === "string" ? p.tagline : "",
    persona: typeof p.persona === "string" ? p.persona : "",
    tone: typeof p.tone === "string" ? p.tone : "casual",
    value_props: strArr(p.value_props, 6),
    opening_hooks: strArr(p.opening_hooks, 5),
    promotional_messages: strArr(p.promotional_messages, 5),
    kpis: strArr(p.kpis, 5),
    objection_handlers: (Array.isArray(p.objection_handlers) ? p.objection_handlers : [])
      .filter((o: any) => o && typeof o.objection === "string" && typeof o.response === "string")
      .slice(0, 8),
    suggested_products: (Array.isArray(p.suggested_products) ? p.suggested_products : [])
      .filter((x: any) => x && typeof x.name === "string" && x.name.trim())
      .slice(0, 20)
      .map((x: any) => ({
        name: x.name.trim(),
        description: typeof x.description === "string" ? x.description : "",
        price_brl: Number.isFinite(Number(x.price_brl)) && Number(x.price_brl) >= 0 ? Number(x.price_brl) : 0,
      })),
    flow,
  };
}
