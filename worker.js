/**
 * J.A.R.V.I.S · Cloudflare Core (Worker)
 *
 * Contrato (POST JSON):
 *   { action: "chat",   messages, imageBase64? } -> { text, provider }
 *   { action: "search", query }                  -> { results: [{ title, url, content, snippet, source, date? }], provider }
 *   { action: "image",  prompt }                 -> { imageDataUrl, provider }
 *   { action: "tts",    text, voice? }           -> áudio binário (audio/wav ou audio/mpeg)
 *   Erros                                        -> { error } com status HTTP
 *
 * Secrets opcionais (Settings > Variables and Secrets):
 *   GEMINI_KEY (aceita várias chaves separadas por vírgula), GROQ_KEY, OPENROUTER_KEY, MISTRAL_KEY,
 *   NVIDIA_KEY, TAVILY_KEY, JINA_KEY, APP_TOKEN
 * Variáveis opcionais: GROQ_VISION_MODEL, OPENROUTER_VISION_MODEL (troca o modelo de visão sem editar o código)
 * Binding opcional: AI (Workers AI)
 *
 * Logs: só ação, provedor, status HTTP e motivo da falha. Nunca chaves, token, texto do usuário ou imagens.
 */

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

const GEMINI_TEXT_MODELS = ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-2.0-flash-lite"];
const GEMINI_VISION_MODELS = ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"];
const GROQ_VISION_DEFAULT = "meta-llama/llama-4-scout-17b-16e-instruct";
const OPENROUTER_VISION_DEFAULTS = [
  "google/gemma-3-27b-it:free",
  "mistralai/mistral-small-3.2-24b-instruct:free",
  "qwen/qwen2.5-vl-72b-instruct:free"
];

// Prazos totais por ação. Ficam abaixo dos timeouts do frontend (chat 45 s, visão 60 s, pesquisa 35 s).
const CHAT_BUDGET_MS = 40000;
const VISION_BUDGET_MS = 55000;

// ~4 MB de imagem (limite de base64 do Groq); o frontend já envia JPEG de até 1024 px.
const MAX_IMAGE_B64 = 5600000;

const UA_BROWSER =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const UA_API = "JarvisCloudflareCore/1.1 (+https://github.com/Fabricio0dev/J.A.R.V.I.S)";

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "*";
    const cors = {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Jarvis-Token",
      "Vary": "Origin"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors });
    }

    if (request.method !== "POST") {
      return jsonResponse({ error: "Método não permitido." }, 405, cors);
    }

    // Proteção opcional contra uso não autorizado da URL do Worker
    if (env.APP_TOKEN) {
      const clientToken = request.headers.get("X-Jarvis-Token");
      if (clientToken !== env.APP_TOKEN) {
        log("warn", "auth", "pedido recusado: X-Jarvis-Token ausente ou incorreto");
        return jsonResponse({ error: "Acesso não autorizado ao núcleo." }, 401, cors);
      }
    }

    let body;
    try {
      body = await request.json();
    } catch (_) {
      return jsonResponse({ error: "Corpo da requisição não é um JSON válido." }, 400, cors);
    }
    if (!body || typeof body !== "object") {
      return jsonResponse({ error: "Corpo da requisição inválido." }, 400, cors);
    }
    const action = body.action || "chat";

    try {
      // =========================================================
      // ROTA 1: VOZ NEURAL MASCULINA (GOOGLE GEMINI TTS)
      // =========================================================
      if (action === "tts") {
        if (!env.GEMINI_KEY) {
          return jsonResponse({ error: "GEMINI_KEY não configurada." }, 404, cors);
        }

        // Vozes masculinas naturais do Gemini: "Charon" (grave/elegante), "Fenrir" ou "Orus"
        const voiceName = body.voice || "Charon";
        const cleanText = String(body.text || "").trim().slice(0, 1500);
        if (!cleanText) {
          return jsonResponse({ error: "Texto vazio para síntese." }, 400, cors);
        }

        const keys = splitKeys(env.GEMINI_KEY);

        // Prioridade 1: Gemini 2.5 Flash TTS nativo (retorna PCM 24kHz -> convertido para WAV)
        for (let ki = 0; ki < keys.length; ki++) {
          try {
            const ttsRes = await fetchT(
              `${GEMINI_BASE}/models/gemini-2.5-flash-preview-tts:generateContent?key=${encodeURIComponent(keys[ki])}`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  contents: [{ parts: [{ text: cleanText }] }],
                  generationConfig: {
                    responseModalities: ["AUDIO"],
                    speechConfig: {
                      voiceConfig: {
                        prebuiltVoiceConfig: { voiceName }
                      }
                    }
                  }
                })
              },
              22000
            );

            if (ttsRes.ok) {
              const data = await ttsRes.json();
              const base64Pcm = data.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
              if (base64Pcm) {
                const wavBuffer = pcmBase64ToWav(base64Pcm, 24000);
                return new Response(wavBuffer, {
                  status: 200,
                  headers: { ...cors, "Content-Type": "audio/wav" }
                });
              }
              log("warn", "tts", `gemini-tts chave#${ki + 1} respondeu sem áudio`);
            } else {
              log("warn", "tts", `gemini-tts chave#${ki + 1} HTTP ${ttsRes.status}`);
            }
          } catch (e) {
            log("warn", "tts", `gemini-tts chave#${ki + 1} falhou`, { err: errMsg(e) });
          }
        }

        // Prioridade 2 (Fallback): Google Cloud Text-to-Speech (pt-BR-Neural2-B) usando a mesma chave
        for (let ki = 0; ki < keys.length; ki++) {
          try {
            const gcRes = await fetchT(
              `https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(keys[ki])}`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  input: { text: cleanText },
                  voice: { languageCode: "pt-BR", name: "pt-BR-Neural2-B" },
                  audioConfig: { audioEncoding: "MP3", speakingRate: 1.04, pitch: -1.5 }
                })
              },
              15000
            );
            if (gcRes.ok) {
              const gcData = await gcRes.json();
              if (gcData.audioContent) {
                const mp3Bytes = base64ToUint8Array(gcData.audioContent);
                return new Response(mp3Bytes, {
                  status: 200,
                  headers: { ...cors, "Content-Type": "audio/mpeg" }
                });
              }
            } else {
              log("warn", "tts", `cloud-tts chave#${ki + 1} HTTP ${gcRes.status}`);
            }
          } catch (e) {
            log("warn", "tts", `cloud-tts chave#${ki + 1} falhou`, { err: errMsg(e) });
          }
        }

        return jsonResponse({ error: "Cota de voz Gemini temporariamente indisponível." }, 502, cors);
      }

      // =========================================================
      // ROTA 2: GERAÇÃO DE IMAGENS (CLOUDFLARE FLUX-1 SCHNELL)
      // =========================================================
      if (action === "image") {
        if (!env.AI) {
          return jsonResponse({ error: "Binding AI da Cloudflare não ativado." }, 404, cors);
        }
        const prompt = String(body.prompt || "").trim().slice(0, 800);
        if (!prompt) {
          return jsonResponse({ error: "Descrição vazia para gerar imagem." }, 400, cors);
        }
        try {
          const result = await env.AI.run("@cf/black-forest-labs/flux-1-schnell", { prompt, steps: 4 });
          if (result && result.image) {
            return jsonResponse({
              imageDataUrl: `data:image/jpeg;base64,${result.image}`,
              provider: "cloudflare-flux-1"
            }, 200, cors);
          }
          log("warn", "image", "flux-1-schnell respondeu sem imagem");
        } catch (e) {
          log("error", "image", "flux-1-schnell falhou", { err: errMsg(e) });
        }
        return jsonResponse({ error: "Falha ao gerar imagem." }, 502, cors);
      }

      // =========================================================
      // ROTA 3: PESQUISA WEB + LEITURA DE LINKS
      // =========================================================
      if (action === "search") {
        const [status, payload] = await handleSearch(body, env);
        return jsonResponse(payload, status, cors);
      }

      // =========================================================
      // ROTA 4: CÉREBRO MULTI-IA COM FAILOVER SILENCIOSO (CHAT + VISÃO)
      // =========================================================
      const messages = normalizeMessages(body.messages);

      // 4A. Visão ("Olho de Deus"): só provedores que de fato enxergam a imagem.
      if (body.imageBase64) {
        const [status, payload] = await handleVision(messages, body, env);
        return jsonResponse(payload, status, cors);
      }

      if (!messages.some(m => m.role === "user" && m.content.trim())) {
        return jsonResponse({ error: "Nenhuma mensagem do usuário para responder." }, 400, cors);
      }

      const deadline = Date.now() + CHAT_BUDGET_MS;

      // 4B. Fila de provedores compatíveis com OpenAI (Groq -> OpenRouter -> Mistral -> NVIDIA)
      const openAiProviders = [
        env.GROQ_KEY && {
          name: "groq",
          url: GROQ_URL,
          key: env.GROQ_KEY,
          model: "llama-3.3-70b-versatile"
        },
        env.OPENROUTER_KEY && {
          name: "openrouter-free",
          url: OPENROUTER_URL,
          key: env.OPENROUTER_KEY,
          model: "openrouter/free"
        },
        env.MISTRAL_KEY && {
          name: "mistral",
          url: "https://api.mistral.ai/v1/chat/completions",
          key: env.MISTRAL_KEY,
          model: "mistral-small-latest"
        },
        env.NVIDIA_KEY && {
          name: "nvidia-nim",
          url: "https://integrate.api.nvidia.com/v1/chat/completions",
          key: env.NVIDIA_KEY,
          model: "meta/llama-3.3-70b-instruct"
        }
      ].filter(Boolean);

      for (const p of openAiProviders) {
        const ms = remaining(deadline, 20000);
        if (!ms) break;
        try {
          const text = await callOpenAI(p.url, p.key, p.model, messages, ms);
          if (text) {
            return jsonResponse({ text, provider: p.name }, 200, cors);
          }
          log("warn", "chat", `${p.name} respondeu sem texto`);
        } catch (e) {
          // Salta silenciosamente para a próxima IA
          log("warn", "chat", `${p.name} falhou`, { err: errMsg(e) });
        }
      }

      // 4C. Backup Google Gemini (suporta múltiplas chaves separadas por vírgula)
      if (env.GEMINI_KEY && remaining(deadline)) {
        const gem = await callGemini(env.GEMINI_KEY, messages, null, deadline);
        if (gem) {
          return jsonResponse({ text: gem.text, provider: "gemini" }, 200, cors);
        }
      }

      // 4D. Backup Nativo Cloudflare Workers AI
      if (env.AI && remaining(deadline)) {
        try {
          const cfRes = await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
            messages,
            max_tokens: 800
          });
          if (cfRes && cfRes.response) {
            return jsonResponse({ text: cfRes.response, provider: "cloudflare-ai" }, 200, cors);
          }
          log("warn", "chat", "cloudflare-ai respondeu sem texto");
        } catch (e) {
          log("warn", "chat", "cloudflare-ai falhou", { err: errMsg(e) });
        }
      }

      log("error", "chat", "todos os provedores de texto falharam");
      return jsonResponse({ error: "Todos os provedores na nuvem atingiram o limite momentâneo." }, 502, cors);

    } catch (err) {
      log("error", action, "erro interno não tratado", { err: errMsg(err) });
      return jsonResponse({ error: errMsg(err) || "Erro interno no Worker." }, 500, cors);
    }
  }
};

// =====================================================================
// PESQUISA
// =====================================================================

async function handleSearch(body, env) {
  const query = String(body.query || "").trim().slice(0, 500);
  if (!query) {
    return [400, { error: "Consulta de pesquisa vazia." }];
  }

  // A. Link na consulta: lê a página (Jina Reader -> raspagem nativa)
  const urlMatch = query.match(/https?:\/\/[^\s<>"'`]+/i);
  if (urlMatch) {
    return linkScraper(trimUrl(urlMatch[0]), env);
  }

  // Prioridade 1: Tavily Search API
  if (env.TAVILY_KEY) {
    try {
      const tav = await timed(9000, "tavily", async signal => {
        const r = await fetch("https://api.tavily.com/search", {
          method: "POST",
          signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            api_key: env.TAVILY_KEY,
            query,
            search_depth: "basic",
            max_results: 5
          })
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      });
      const results = dedupe((tav.results || []).map(x =>
        mk({ title: x.title, url: x.url, content: x.content, date: x.published_date })
      ));
      if (results.length) {
        return [200, { results, provider: "tavily" }];
      }
      log("warn", "search", "tavily respondeu sem resultados");
    } catch (e) {
      log("warn", "search", "tavily falhou; usando APIs abertas", { err: errMsg(e) });
    }
  }

  // B. Pipeline de APIs abertas, sem chave, em paralelo
  return [200, await openSearch(query, env)];
}

/* ---------- A. Leitura de links ---------- */

async function linkScraper(rawUrl, env) {
  const target = safePublicUrl(rawUrl);
  if (!target) {
    log("warn", "link", "URL recusada (inválida ou não pública)");
    return [400, { error: "URL inválida ou não pública: só http/https em endereços públicos, nas portas padrão." }];
  }
  const host = target.hostname.replace(/^www\./, "");

  // 1. Jina Reader (funciona sem chave, com limite de uso; JINA_KEY aumenta o limite)
  try {
    const text = await timed(12000, "jina", async signal => {
      const headers = { "Accept": "text/plain", "User-Agent": UA_API };
      if (env.JINA_KEY) headers["Authorization"] = `Bearer ${env.JINA_KEY}`;
      const r = await fetch(`https://r.jina.ai/${target.href}`, { headers, signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return (await r.text()).trim();
    });
    if (text.length >= 200) {
      const title = (text.match(/^Title:\s*(.+)$/m) || [])[1];
      return [200, {
        results: [mk({ title: title || "Conteúdo da Página", url: target.href, content: text.slice(0, 6000), source: host, max: 6000 })],
        provider: "jina-reader"
      }];
    }
    log("warn", "link", "jina devolveu conteúdo curto demais; tentando raspagem nativa");
  } catch (e) {
    log("warn", "link", "jina falhou; tentando raspagem nativa", { err: errMsg(e) });
  }

  // 2. Raspagem nativa pelo próprio Worker
  try {
    const page = await nativeScrape(target);
    if (page.text.length < 40) throw new Error("a página não tem texto legível (pode depender de JavaScript)");
    return [200, {
      results: [mk({ title: page.title || "Conteúdo da Página", url: page.url, content: page.text, source: new URL(page.url).hostname.replace(/^www\./, ""), max: 5000 })],
      provider: "native-scraper"
    }];
  } catch (e) {
    log("error", "link", "raspagem nativa falhou", { err: errMsg(e) });
    return [502, { error: `Não consegui ler a página (${errMsg(e)}).` }];
  }
}

async function nativeScrape(startUrl) {
  return timed(12000, "native-scraper", async signal => {
    let url = startUrl;
    let res;
    for (let hop = 0; hop <= 4; hop++) {
      res = await fetch(url.href, {
        redirect: "manual",
        signal,
        headers: {
          "User-Agent": UA_BROWSER,
          "Accept": "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
          "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.7"
        }
      });
      const loc = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (!loc) break;
      const next = safePublicUrl(new URL(loc, url).href);
      if (!next) throw new Error("redirecionamento para endereço não permitido");
      url = next;
      res = null;
    }
    if (!res) throw new Error("redirecionamentos demais");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct && !/text\/html|application\/xhtml|text\/plain|text\/xml|application\/xml/.test(ct)) {
      throw new Error(`tipo de conteúdo não suportado (${ct.split(";")[0]})`);
    }
    const buf = await readCapped(res, 1500000);
    const page = htmlToText(decodeBody(buf, ct), ct);
    return { url: url.href, title: page.title, text: page.text.slice(0, 5000) };
  });
}

async function readCapped(res, max) {
  if (!res.body) return new Uint8Array(await res.arrayBuffer()).slice(0, max);
  const reader = res.body.getReader();
  const chunks = [];
  let n = 0;
  while (n < max) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    n += value.byteLength;
  }
  try { await reader.cancel(); } catch (_) {}
  const out = new Uint8Array(Math.min(n, max));
  let o = 0;
  for (const c of chunks) {
    const take = Math.min(c.byteLength, out.length - o);
    out.set(c.subarray(0, take), o);
    o += take;
    if (o >= out.length) break;
  }
  return out;
}

function decodeBody(buf, ct) {
  let cs = (ct.match(/charset=["']?([\w-]+)/i) || [])[1];
  if (!cs) {
    const head = new TextDecoder("utf-8").decode(buf.subarray(0, 4096));
    cs = (head.match(/<meta[^>]+charset=["']?([\w-]+)/i) || [])[1];
  }
  try {
    return new TextDecoder((cs || "utf-8").toLowerCase()).decode(buf);
  } catch (_) {
    return new TextDecoder("utf-8").decode(buf);
  }
}

function htmlToText(html, ct) {
  if (/text\/plain/.test(ct || "")) return { title: "", text: tidy(html) };
  const title = tidy(decodeEntities((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "")).slice(0, 200);
  let s = html.replace(/<!--[\s\S]*?-->/g, " ").replace(/<head\b[\s\S]*?<\/head>/gi, " ");
  for (const tag of ["script", "style", "noscript", "nav", "svg", "iframe", "template", "footer", "form", "head"]) {
    s = s.replace(new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}\\s*>`, "gi"), " ");
  }
  s = s.replace(/<(script|style)\b[\s\S]*$/i, " "); // tag sem fechamento até o fim do documento
  // Prefere o miolo da página (<article> ou <main>) quando ele tem texto suficiente
  for (const tag of ["article", "main"]) {
    const m = s.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
    if (m && stripTags(m[1]).length >= 500) { s = m[1]; break; }
  }
  return { title, text: stripTags(s) };
}

function stripTags(s) {
  return tidy(decodeEntities(
    s.replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article|\/blockquote)\b[^>]*>/gi, "\n").replace(/<[^>]+>/g, " ")
  ));
}

function tidy(s) {
  return String(s || "")
    .replace(/[ \t\f\v ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const ENTITIES = (() => {
  const e = {
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…",
    laquo: "«", raquo: "»", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", bull: "•", middot: "·",
    copy: "©", reg: "®", trade: "™", deg: "°", ordm: "º", ordf: "ª", euro: "€", sect: "§"
  };
  const marks = { acute: "́", grave: "̀", circ: "̂", tilde: "̃", uml: "̈", cedil: "̧" };
  const bases = { acute: "aeiouyAEIOUY", grave: "aeiouAEIOU", circ: "aeiouAEIOU", tilde: "aonAON", uml: "aeiouAEIOU", cedil: "cC" };
  for (const k of Object.keys(marks)) for (const b of bases[k]) e[b + k] = (b + marks[k]).normalize("NFC");
  return e;
})();

function decodeEntities(s) {
  return String(s || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : m;
    }
    return ENTITIES[e] ?? ENTITIES[e.toLowerCase()] ?? m;
  });
}

// Só endereços públicos: impede que o Worker seja usado para alcançar redes internas.
function safePublicUrl(raw) {
  let u;
  try { u = new URL(raw); } catch (_) { return null; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
  if (u.port && u.port !== "80" && u.port !== "443") return null;
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h.includes(".") && !h.includes(":")) return null;
  if (/(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain|home\.arpa)$/.test(h)) return null;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const [a, b] = h.split(".").map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224 ||
        (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return null;
  }
  if (h.includes(":") && (h === "::1" || h === "::" || /^(fc|fd|fe[89ab])/.test(h) || h.startsWith("::ffff:"))) return null;
  u.hash = "";
  return u;
}

function trimUrl(u) {
  return u.replace(/[)\].,;:!?'"»”]+$/, "");
}

/* ---------- B. APIs abertas sem chave ---------- */

const FX_RE = /d[oó]lar|\beuro\b|bitcoin|\bbtc\b|\bmoedas?\b|c[aâ]mbio|\busd\b|\beur\b/i;
const WX_RE = /\b(clima|previs[aã]o|temperatura|chuva|chover|chovendo|umidade|graus|frio|calor)\b|\btempo\s+(em|no|na|para|pra|hoje|amanh[ãa]|agora)(?=\s|$)/i;

async function openSearch(query, env) {
  const q = simplifyQuery(query) || query;
  // Ordem = prioridade de exibição: dados mais específicos primeiro.
  const tasks = [];
  if (FX_RE.test(query)) tasks.push(["awesomeapi", fx()]);
  const city = weatherCity(query);
  if (city) tasks.push(["clima", weather(city)]);
  if (env.GROQ_KEY) tasks.push(["groq-compound", groqCompound(query, env.GROQ_KEY)]);
  tasks.push(["duckduckgo", ddg(q)]);
  tasks.push(["wikipedia", wiki(q)]);

  const settled = await Promise.allSettled(tasks.map(t => t[1]));
  const used = [];
  const all = [];
  settled.forEach((s, i) => {
    const name = tasks[i][0];
    if (s.status === "fulfilled" && s.value && s.value.length) {
      used.push(name);
      all.push(...s.value);
    } else {
      log("warn", "search", `${name} sem dados`, s.status === "rejected" ? { err: errMsg(s.reason) } : undefined);
    }
  });

  const results = dedupe(all).slice(0, 10);
  const provider = used.includes("groq-compound") ? "groq-compound+public-open-apis" : "public-open-apis";
  if (!results.length) {
    log("warn", "search", "nenhuma fonte aberta trouxe resultado para esta consulta");
    return { results: [], provider, sources: [], note: "Nenhuma fonte aberta encontrou dados para esta consulta." };
  }
  log("log", "search", `${results.length} resultados`, { sources: used });
  return { results, provider, sources: used };
}

function simplifyQuery(q) {
  return q
    .replace(/[?!¿¡]+/g, " ")
    .replace(/^\s*(jarvis[,\s]+)?(por favor[,\s]+)?/i, "")
    .replace(/^\s*(pesquis[ae]r?|busc[ae]r?|procur[ae]r?|me (diga|fale|conte|explique)|voc[eê] sabe|sabe me dizer)\s+(sobre\s+|se\s+)?/i, "")
    .replace(/^\s*(o que (é|são|foi|era|significa)|quem (é|foi|são|era|eram)|qual (é|foi|era)|quais (são|foram)|onde (fica|é|está))\s+/i, "")
    .replace(/^\s*(o|a|os|as|um|uma)\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function weatherCity(q) {
  if (!WX_RE.test(q)) return null;
  const m = q.replace(/[?!.,;:]+/g, " ").match(/.*\b(?:em|no|na|para|pra)\s+(.+)$/i);
  if (!m) return null;
  const c = m[1]
    .split(/\s+(?:hoje|amanh[ãa]|agora|neste|nesta|este|esta|esse|essa|semana|fim|durante|de manh[ãa]|[àa] tarde|[àa] noite|pela|pelo|vai|est[áa])(?=\s|$)/i)[0]
    .trim();
  if (!c || c.split(/\s+/).length > 5 || /^(hoje|amanh[ãa]|agora)$/i.test(c)) return null;
  return c;
}

async function getJson(url, label, ms = 7000, init = {}) {
  return timed(ms, label, async signal => {
    const r = await fetch(url, {
      ...init,
      signal,
      headers: { "User-Agent": UA_API, "Accept": "application/json", ...(init.headers || {}) }
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  });
}

// 1. DuckDuckGo Instant Answers
async function ddg(q) {
  const d = await getJson(
    `https://api.duckduckgo.com/?q=${encodeURIComponent(q)}&format=json&no_html=1&skip_disambig=1&no_redirect=1&kl=br-pt`,
    "duckduckgo", 7000
  );
  const out = [];
  const fallbackUrl = `https://duckduckgo.com/?q=${encodeURIComponent(q)}`;
  if (typeof d.Answer === "string" && d.Answer.trim()) {
    out.push(mk({ title: d.Heading || "Resposta direta", url: d.AbstractURL || fallbackUrl, content: d.Answer, source: "DuckDuckGo" }));
  }
  if (d.AbstractText) {
    out.push(mk({ title: d.Heading || q, url: d.AbstractURL || fallbackUrl, content: d.AbstractText, source: d.AbstractSource || "DuckDuckGo" }));
  }
  if (d.Definition) {
    out.push(mk({ title: `Definição: ${d.Heading || q}`, url: d.DefinitionURL || fallbackUrl, content: d.Definition, source: d.DefinitionSource || "DuckDuckGo" }));
  }
  const related = [];
  const walk = list => (list || []).forEach(t => {
    if (Array.isArray(t.Topics)) walk(t.Topics);
    else if (t.Text && t.FirstURL) related.push(t);
  });
  walk(d.RelatedTopics);
  if (related.length) {
    const top = related.slice(0, 4);
    out.push(mk({
      title: d.Heading ? `Tópicos relacionados: ${d.Heading}` : "Tópicos relacionados",
      url: top[0].FirstURL,
      content: top.map(t => `• ${t.Text}`).join("\n"),
      source: "DuckDuckGo"
    }));
  }
  return out;
}

// 2. Wikipédia em português: opensearch (títulos) -> busca textual -> resumos
async function wiki(q) {
  const base = "https://pt.wikipedia.org";
  const os = await getJson(
    `${base}/w/api.php?action=opensearch&origin=*&search=${encodeURIComponent(q)}&limit=3&namespace=0&format=json`,
    "wikipedia", 6000
  );
  let titles = Array.isArray(os?.[1]) ? os[1] : [];
  if (!titles.length) {
    const s = await getJson(
      `${base}/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=3&format=json&origin=*`,
      "wikipedia-busca", 6000
    );
    titles = (s?.query?.search || []).map(x => x.title);
  }
  const sums = await Promise.allSettled(titles.slice(0, 3).map(t =>
    getJson(`${base}/api/rest_v1/page/summary/${encodeURIComponent(t.replace(/ /g, "_"))}`, "wikipedia-resumo", 6000)
  ));
  return sums.map((s, i) => {
    const v = s.status === "fulfilled" ? s.value : null;
    if (!v || !v.extract || v.type === "disambiguation") return null;
    return mk({
      title: v.title || titles[i],
      url: v.content_urls?.desktop?.page || `${base}/wiki/${encodeURIComponent(titles[i].replace(/ /g, "_"))}`,
      content: v.extract,
      date: v.timestamp,
      source: "Wikipédia"
    });
  }).filter(Boolean);
}

// 3. AwesomeAPI (cotações)
async function fx() {
  const url = "https://economia.awesomeapi.com.br/last/USD-BRL,EUR-BRL,BTC-BRL";
  const d = await getJson(url, "awesomeapi", 6000);
  const names = { USDBRL: "Dólar (USD → BRL)", EURBRL: "Euro (EUR → BRL)", BTCBRL: "Bitcoin (BTC → BRL)" };
  let newest = "";
  const lines = Object.keys(names).filter(k => d?.[k]?.bid).map(k => {
    const x = d[k];
    if (x.create_date && x.create_date > newest) newest = x.create_date;
    return `${names[k]}: R$ ${brl(Number(x.bid))} (variação no dia ${x.pctChange ?? "?"}%, atualizado em ${x.create_date || "?"})`;
  });
  if (!lines.length) return [];
  return [mk({ title: "Cotações atualizadas", url, content: lines.join("\n"), date: newest, source: "AwesomeAPI" })];
}

function brl(v) {
  if (!isFinite(v)) return "?";
  const [i, f] = v.toFixed(v < 10 ? 4 : 2).split(".");
  return i.replace(/\B(?=(\d{3})+(?!\d))/g, ".") + "," + f;
}

// 4. Clima: Open-Meteo, com HG Brasil de reserva
async function weather(city) {
  try {
    return await openMeteo(city);
  } catch (e) {
    log("warn", "search", "open-meteo falhou; tentando HG Brasil", { err: errMsg(e) });
  }
  return hgBrasil(city);
}

const WMO = {
  0: "céu limpo", 1: "predominantemente limpo", 2: "parcialmente nublado", 3: "nublado",
  45: "nevoeiro", 48: "nevoeiro com geada", 51: "garoa fraca", 53: "garoa", 55: "garoa forte",
  56: "garoa congelante", 57: "garoa congelante forte", 61: "chuva fraca", 63: "chuva moderada", 65: "chuva forte",
  66: "chuva congelante", 67: "chuva congelante forte", 71: "neve fraca", 73: "neve", 75: "neve forte", 77: "grãos de neve",
  80: "pancadas de chuva fracas", 81: "pancadas de chuva", 82: "pancadas de chuva fortes", 85: "pancadas de neve",
  86: "pancadas de neve fortes", 95: "trovoadas", 96: "trovoadas com granizo", 99: "trovoadas com granizo forte"
};

async function openMeteo(city) {
  const g = await getJson(
    `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=pt&format=json`,
    "open-meteo-geo", 6000
  );
  const p = g?.results?.[0];
  if (!p) throw new Error("cidade não encontrada");
  const f = await getJson(
    `https://api.open-meteo.com/v1/forecast?latitude=${p.latitude}&longitude=${p.longitude}` +
    "&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m" +
    "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=3",
    "open-meteo", 6000
  );
  const c = f?.current;
  if (!c || c.temperature_2m == null) throw new Error("previsão sem dados atuais");
  const place = [p.name, p.admin1, p.country].filter(Boolean).join(", ");
  const lines = [
    `Agora em ${place}: ${c.temperature_2m}°C (sensação de ${c.apparent_temperature}°C), ${WMO[c.weather_code] || "condição não informada"}, umidade ${c.relative_humidity_2m}%, vento ${c.wind_speed_10m} km/h.`
  ];
  const d = f.daily || {};
  const label = ["Hoje", "Amanhã", "Depois de amanhã"];
  (d.time || []).slice(0, 3).forEach((day, i) => {
    lines.push(`${label[i]} (${day}): ${WMO[d.weather_code?.[i]] || "—"}, mínima ${d.temperature_2m_min?.[i]}°C, máxima ${d.temperature_2m_max?.[i]}°C, chance de chuva ${d.precipitation_probability_max?.[i] ?? "?"}%.`);
  });
  return [mk({ title: `Previsão do tempo · ${p.name}`, url: "https://open-meteo.com/", content: lines.join("\n"), date: c.time, source: "Open-Meteo" })];
}

async function hgBrasil(city) {
  const d = await getJson(`https://api.hgbrasil.com/weather?format=json-cors&city_name=${encodeURIComponent(city)}`, "hgbrasil", 6000);
  const r = d?.results;
  if (!r || r.temp == null) return [];
  // Sem cidade reconhecida o HG devolve uma cidade padrão: descarta para não informar o clima do lugar errado.
  const want = fold(city).split(",")[0].trim();
  if (!fold(r.city || r.city_name || "").includes(want)) {
    log("warn", "search", "hgbrasil devolveu outra cidade; descartado");
    return [];
  }
  const lines = [`Agora em ${r.city}: ${r.temp}°C, ${r.description}, umidade ${r.humidity}%, vento ${r.wind_speedy}.`];
  (r.forecast || []).slice(0, 3).forEach(f => {
    lines.push(`${f.weekday} ${f.date}: ${f.description}, mínima ${f.min}°C, máxima ${f.max}°C, chance de chuva ${f.rain_probability ?? "?"}%.`);
  });
  return [mk({ title: `Previsão do tempo · ${r.city}`, url: "https://hgbrasil.com/status/weather", content: lines.join("\n"), date: r.date, source: "HG Brasil" })];
}

function fold(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

// Groq Compound: busca web integrada do Groq (usa GROQ_KEY, se existir)
async function groqCompound(query, key) {
  return timed(18000, "groq-compound", async signal => {
    const r = await fetch(GROQ_URL, {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${key}` },
      body: JSON.stringify({
        model: "groq/compound-mini",
        messages: [{ role: "user", content: query }],
        max_tokens: 700
      })
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const d = await r.json();
    const msg = d.choices?.[0]?.message || {};
    const out = [];
    if (msg.content) out.push(mk({ title: "Pesquisa em tempo real", url: "", content: msg.content, source: "Groq Compound" }));
    (msg.executed_tools || []).forEach(t => {
      (t?.search_results?.results || []).slice(0, 4).forEach(x => {
        if (x && x.url) out.push(mk({ title: x.title, url: x.url, content: x.content }));
      });
    });
    return out;
  });
}

/* ---------- Normalização dos resultados ---------- */

function mk({ title, url, content, date, source, max = 3000 }) {
  const text = tidy(content).slice(0, max);
  const safe = url ? safePublicUrl(url) : null;
  const href = safe ? safe.href : "";
  const r = {
    title: tidy(title).slice(0, 200) || "Resultado",
    url: href,
    content: text,
    snippet: text.replace(/\s+/g, " ").slice(0, 300),
    source: source || (href ? new URL(href).hostname.replace(/^www\./, "") : "")
  };
  if (date) r.date = String(date);
  return r;
}

function dedupe(list) {
  const seen = new Set();
  return list.filter(r => {
    if (!r || !r.content) return false;
    const k = (r.url ? r.url.replace(/\/$/, "").toLowerCase() : "") + "|" + (r.url ? "" : r.content.slice(0, 80).toLowerCase());
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// =====================================================================
// VISÃO
// =====================================================================

class ImageInputError extends Error {}

const IMAGE_MIMES = ["image/jpeg", "image/png", "image/webp", "image/gif", "image/heic", "image/heif"];

/**
 * Aceita data URL ("data:image/png;base64,...") ou base64 puro.
 * Devolve { data: base64 puro e limpo, mimeType: detectado pelos primeiros bytes, dataUrl }.
 */
function getRawBase64(imageStr, mimeHint) {
  if (typeof imageStr !== "string") throw new ImageInputError("imagem ausente ou em formato não textual");
  let s = imageStr.trim();
  let declared = "";
  const m = s.match(/^data:(image\/[\w.+-]+)?((?:;[\w.+-]+=[\w.+-]+)*);base64,/i);
  if (m) {
    declared = (m[1] || "").toLowerCase();
    s = s.slice(m[0].length);
  } else if (/^data:/i.test(s)) {
    throw new ImageInputError("data URL sem codificação base64");
  }
  s = s.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  if (s.length < 100) throw new ImageInputError("imagem corrompida ou vazia (menos de 100 caracteres de base64)");
  if (!/^[A-Za-z0-9+/]+$/.test(s)) throw new ImageInputError("base64 com caracteres inválidos");
  if (s.length % 4 === 1) throw new ImageInputError("base64 truncado");
  s += "=".repeat((4 - (s.length % 4)) % 4);
  if (s.length > MAX_IMAGE_B64) {
    throw new ImageInputError(`imagem grande demais (${(s.length * 0.75 / 1048576).toFixed(1)} MB; limite de cerca de 4 MB)`);
  }
  const mimeType = sniffMime(s) || normMime(declared) || normMime(mimeHint) || "image/jpeg";
  return { data: s, mimeType, dataUrl: `data:${mimeType};base64,${s}` };
}

function sniffMime(b64) {
  let b;
  try { b = atob(b64.slice(0, 24)); } catch (_) { return ""; }
  const c = i => b.charCodeAt(i);
  if (c(0) === 0xff && c(1) === 0xd8 && c(2) === 0xff) return "image/jpeg";
  if (b.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (b.startsWith("GIF87a") || b.startsWith("GIF89a")) return "image/gif";
  if (b.startsWith("RIFF") && b.slice(8, 12) === "WEBP") return "image/webp";
  if (b.slice(4, 8) === "ftyp") {
    const brand = b.slice(8, 12);
    if (/^hei[cxs]|^hev[cx]/.test(brand)) return "image/heic";
    if (/^mif1|^msf1|^heif/.test(brand)) return "image/heif";
  }
  return "";
}

function normMime(m) {
  m = String(m || "").toLowerCase().trim();
  if (m === "image/jpg" || m === "image/pjpeg") m = "image/jpeg";
  return IMAGE_MIMES.includes(m) ? m : "";
}

async function handleVision(messages, body, env) {
  let image;
  try {
    image = getRawBase64(body.imageBase64, body.imageMime);
  } catch (e) {
    log("warn", "vision", "imagem recusada", { err: errMsg(e) });
    return [400, { error: `Imagem inválida: ${errMsg(e)}.` }];
  }
  log("log", "vision", "imagem recebida", { mime: image.mimeType, kb: Math.round(image.data.length * 0.75 / 1024) });

  const deadline = Date.now() + VISION_BUDGET_MS;

  // 1. Gemini (inline_data com base64 puro)
  if (env.GEMINI_KEY) {
    const gem = await callGemini(env.GEMINI_KEY, messages, image, deadline);
    if (gem) return [200, { text: gem.text, provider: "gemini-vision" }];
  }

  // 2. Backup no formato OpenAI (image_url com data URL completa), só em modelos com visão
  const visionMessages = toOpenAIVisionMessages(messages, image);
  const providers = [
    env.GROQ_KEY && {
      name: "groq-vision",
      url: GROQ_URL,
      key: env.GROQ_KEY,
      models: [env.GROQ_VISION_MODEL || GROQ_VISION_DEFAULT]
    },
    env.OPENROUTER_KEY && {
      name: "openrouter-vision",
      url: OPENROUTER_URL,
      key: env.OPENROUTER_KEY,
      models: env.OPENROUTER_VISION_MODEL ? [env.OPENROUTER_VISION_MODEL] : OPENROUTER_VISION_DEFAULTS
    }
  ].filter(Boolean);

  for (const p of providers) {
    for (const model of p.models) {
      const ms = remaining(deadline, 25000);
      if (!ms) break;
      try {
        const text = await callOpenAI(p.url, p.key, model, visionMessages, ms);
        if (!text) {
          log("warn", "vision", `${p.name} (${model}) respondeu sem texto`);
          continue;
        }
        if (saysBlind(text)) {
          log("warn", "vision", `${p.name} (${model}) respondeu que não vê a imagem; tentando o próximo`);
          continue;
        }
        return [200, { text, provider: p.name }];
      } catch (e) {
        log("warn", "vision", `${p.name} (${model}) falhou`, { err: errMsg(e) });
      }
    }
  }

  // Sem visão disponível: não cai para modelos só de texto, que responderiam sem ver a foto.
  const why = env.GEMINI_KEY || env.GROQ_KEY || env.OPENROUTER_KEY
    ? "Nenhum provedor com visão respondeu agora."
    : "Nenhum provedor com visão configurado no Worker (GEMINI_KEY, GROQ_KEY ou OPENROUTER_KEY).";
  log("error", "vision", why);
  return [502, { error: why }];
}

function saysBlind(t) {
  return /\b(n[aã]o (consigo|posso|sou capaz de) (ver|visualizar|enxergar|analisar) (a |essa |esta |nenhuma )?(imagem|foto)|n[aã]o (h[aá]|vejo|recebi) (nenhuma )?(imagem|foto)|nenhuma imagem (foi )?(anexada|enviada|recebida)|(can(no|')t|unable to) (see|view) (the |any )?image|no image (was )?(provided|attached))/i.test(t.slice(0, 400));
}

function visionPrompt(q) {
  return `Análise técnica do que você está vendo nesta imagem: ${q || "descreva com precisão o que aparece nela."}`;
}

// Gemini: system -> systemInstruction; assistant -> model; imagem só na última mensagem "user".
function toGeminiContents(messages, image) {
  const system = messages.filter(m => m.role === "system").map(m => m.content).filter(Boolean).join("\n\n");
  const conv = messages
    .filter(m => m.role !== "system")
    .map(m => ({ role: m.role === "assistant" ? "model" : "user", text: m.content.trim() }))
    .filter(m => m.text);
  while (conv.length && conv[0].role === "model") conv.shift();
  const merged = [];
  for (const m of conv) {
    const last = merged[merged.length - 1];
    if (last && last.role === m.role) last.text += "\n\n" + m.text;
    else merged.push({ ...m });
  }
  let lastUser = merged.map(m => m.role).lastIndexOf("user");
  if (image && lastUser < 0) {
    merged.push({ role: "user", text: "" });
    lastUser = merged.length - 1;
  }
  const contents = merged.map((m, i) => {
    if (image && i === lastUser) {
      return {
        role: "user",
        parts: [
          { text: visionPrompt(m.text) },
          { inline_data: { mime_type: image.mimeType, data: image.data } }
        ]
      };
    }
    return { role: m.role, parts: [{ text: m.text }] };
  });
  return { system, contents };
}

function toOpenAIVisionMessages(messages, image) {
  const out = messages.filter(m => m.content.trim() || m.role === "user").map(m => ({ role: m.role, content: m.content }));
  let li = out.map(m => m.role).lastIndexOf("user");
  if (li < 0) {
    out.push({ role: "user", content: "" });
    li = out.length - 1;
  }
  out[li] = {
    role: "user",
    content: [
      { type: "text", text: `Análise técnica desta imagem. ${out[li].content}`.trim() },
      { type: "image_url", image_url: { url: image.dataUrl } }
    ]
  };
  return out;
}

// =====================================================================
// CLIENTES DE IA
// =====================================================================

async function callGemini(rawKeys, messages, image, deadline) {
  const keys = splitKeys(rawKeys);
  const models = image ? GEMINI_VISION_MODELS : GEMINI_TEXT_MODELS;
  const { system, contents } = toGeminiContents(messages, image);
  if (!contents.length) {
    log("warn", "gemini", "nenhuma mensagem utilizável para o Gemini");
    return null;
  }

  for (let ki = 0; ki < keys.length; ki++) {
    for (const model of models) {
      const ms = remaining(deadline, image ? 30000 : 20000);
      if (!ms) return null;
      try {
        const generationConfig = { temperature: 0.75, maxOutputTokens: 900 };
        // No 2.5 Flash o "pensamento" consome maxOutputTokens e pode deixar a resposta vazia.
        if (/^gemini-2\.5-flash/.test(model)) generationConfig.thinkingConfig = { thinkingBudget: 0 };
        const payload = { contents, generationConfig };
        if (system) payload.systemInstruction = { parts: [{ text: system }] };

        const res = await fetchT(`${GEMINI_BASE}/models/${model}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": keys[ki] },
          body: JSON.stringify(payload)
        }, ms);
        const data = await res.json().catch(() => null);

        if (!res.ok) {
          const msg = String(data?.error?.message || "").slice(0, 160);
          log("warn", "gemini", `${model} chave#${ki + 1} HTTP ${res.status}`, msg ? { msg } : undefined);
          // Chave inválida ou sem permissão: não adianta tentar outros modelos com ela.
          if (res.status === 401 || res.status === 403 || /api key/i.test(msg)) break;
          continue;
        }

        const cand = data?.candidates?.[0];
        const text = (cand?.content?.parts || [])
          .filter(p => typeof p.text === "string" && !p.thought)
          .map(p => p.text)
          .join("")
          .trim();
        if (text) return { text, model };
        log("warn", "gemini", `${model} chave#${ki + 1} respondeu sem texto`, {
          finish: cand?.finishReason || null,
          block: data?.promptFeedback?.blockReason || null
        });
      } catch (e) {
        log("warn", "gemini", `${model} chave#${ki + 1} falhou`, { err: errMsg(e) });
      }
    }
  }
  return null;
}

async function callOpenAI(url, key, model, messages, ms) {
  const res = await fetchT(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${key}` },
    body: JSON.stringify({ model, messages, temperature: 0.75, max_tokens: 900 })
  }, ms);
  if (!res.ok) {
    let msg = "";
    try { msg = String((await res.json())?.error?.message || "").slice(0, 160); } catch (_) {}
    throw new Error(`HTTP ${res.status}${msg ? ` · ${msg}` : ""}`);
  }
  const data = await res.json();
  const c = data.choices?.[0]?.message?.content;
  return typeof c === "string" ? c.trim() : Array.isArray(c) ? c.map(p => p?.text || "").join("").trim() : "";
}

// =====================================================================
// AUXILIARES
// =====================================================================

// Mensagens no formato { role: "system"|"user"|"assistant", content: string }.
function normalizeMessages(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(m => m && typeof m === "object").map(m => {
    const role = m.role === "model" ? "assistant" : ["system", "user", "assistant"].includes(m.role) ? m.role : "user";
    let c = m.content;
    if (Array.isArray(c)) c = c.map(p => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : "")).join("\n");
    return { role, content: c == null ? "" : String(c) };
  });
}

function splitKeys(raw) {
  return String(raw || "").split(",").map(k => k.trim()).filter(Boolean);
}

// Tempo restante até o prazo, limitado a "cap"; 0 quando não vale mais a pena tentar.
function remaining(deadline, cap = Infinity) {
  const left = deadline - Date.now();
  return left < 1500 ? 0 : Math.min(cap, left);
}

async function fetchT(url, init = {}, ms = 15000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ac.signal });
  } catch (e) {
    if (ac.signal.aborted) throw new Error(`tempo esgotado (${ms} ms)`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// Executa fn(signal) com prazo total (inclui a leitura do corpo da resposta).
async function timed(ms, label, fn) {
  const ac = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ac.abort();
      reject(new Error(`${label}: tempo esgotado (${ms} ms)`));
    }, ms);
  });
  try {
    return await Promise.race([fn(ac.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function errMsg(e) {
  return String((e && e.message) || e || "erro desconhecido").slice(0, 200);
}

function log(level, scope, msg, extra) {
  try {
    console[level](`[jarvis:${scope}] ${msg}${extra ? " " + JSON.stringify(extra) : ""}`);
  } catch (_) {}
}

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

// Empacota o áudio PCM bruto (24kHz, 16-bit, mono) retornado pelo Gemini em WAV reproduzível em qualquer navegador
function pcmBase64ToWav(base64Pcm, sampleRate = 24000) {
  const pcmBytes = base64ToUint8Array(base64Pcm);
  const wavBuffer = new ArrayBuffer(44 + pcmBytes.length);
  const view = new DataView(wavBuffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + pcmBytes.length, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // ByteRate
  view.setUint16(32, 2, true); // BlockAlign
  view.setUint16(34, 16, true); // BitsPerSample
  writeStr(36, "data");
  view.setUint32(40, pcmBytes.length, true);

  new Uint8Array(wavBuffer, 44).set(pcmBytes);
  return wavBuffer;
}

function jsonResponse(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...cors, "Content-Type": "application/json" }
  });
}

