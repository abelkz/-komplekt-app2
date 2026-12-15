// ============================================================================
// photo-search — распознавание материалов на фото интерьера.
//
// Приложение шлёт сюда фотографию, функция показывает её модели вместе со
// списком категорий из вашей базы и получает обратно строгий JSON: какие
// материалы видно и каким запросом их искать в каталоге.
//
// Модель — OpenAI или Claude, по тому, какой ключ задан:
//   OPENAI_API_KEY     — основной путь (с 14.12.2026);
//   ANTHROPIC_API_KEY  — запасной: если OpenAI ответил ошибкой, тот же
//                        запрос уходит в Claude. Можно не задавать.
//   PHOTO_SEARCH_PROVIDER=anthropic — сделать Claude основным.
//   OPENAI_MODEL       — сменить модель OpenAI без правки кода.
//
// Ключи живут ТОЛЬКО здесь, в секретах Supabase. В приложение они не
// попадают — иначе их вытащат из веб-сборки за минуту.
//
// Развернуть:
//   Supabase → Edge Functions → Secrets → OPENAI_API_KEY
//   supabase functions deploy photo-search
// ============================================================================

import Anthropic from "npm:@anthropic-ai/sdk";
import { createClient } from "npm:@supabase/supabase-js@2";

// Terra — линейка OpenAI для быстрых и массовых запросов: распознавание
// здесь простое, а человек стоит с телефоном и ждёт. Картинки и строгий
// JSON-ответ поддерживает. gpt-5-mini, который напрашивался бы по цене,
// OpenAI объявила устаревшим.
const OPENAI_MODEL = Deno.env.get("OPENAI_MODEL") || "gpt-6.1-terra";

// Opus 5.5 — на ней думание включено всегда: выключить его нельзя (400 на
// любом уровне), глубина задаётся только через effort.
const CLAUDE_MODEL = "claude-opus-5-5";

// Политика безопасности Claude может отклонить запрос (stop_reason
// "refusal"). Серверный запасной путь перезапускает тот же запрос на
// другой модели внутри того же вызова — человек не видит отказа на
// фотографии своей кухни.
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

// Не жадничать: рассуждение тоже считается в выходные токены, а
// обрезанный на полуслове JSON не разберётся вовсе.
const MAX_OUTPUT = 8000;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

/// Ошибка, которую можно показать человеку как есть, с кодом ответа.
/// retry = false — повторять тот же запрос у другой модели бессмысленно
/// (например, модель отказалась разбирать картинку по содержанию).
class ModelError extends Error {
  constructor(message: string, public status = 502, public retry = true) {
    super(message);
  }
}

type Result = {
  parsed: Record<string, unknown>;
  usage: { input_tokens: number; output_tokens: number };
  model: string;
};

type Ask = {
  image: string;
  mediaType: string;
  prompt: string;
  schema: Record<string, unknown>;
};

// ─────────────────────────────── OpenAI ───────────────────────────────
// Responses API без SDK: один запрос, и лишняя зависимость в функции,
// которая и так запускается с холодного старта, ни к чему.
async function askOpenAI(apiKey: string, a: Ask): Promise<Result> {
  const body: Record<string, unknown> = {
    model: OPENAI_MODEL,
    max_output_tokens: MAX_OUTPUT,
    // Фотография чужой квартиры — не хранить её у OpenAI дольше запроса.
    store: false,
    reasoning: { effort: "low" },
    input: [
      {
        role: "user",
        content: [
          {
            type: "input_image",
            image_url: `data:${a.mediaType};base64,${a.image}`,
          },
          { type: "input_text", text: a.prompt },
        ],
      },
    ],
    text: {
      format: {
        type: "json_schema",
        name: "photo_materials",
        strict: true,
        schema: a.schema,
      },
    },
  };

  const call = () =>
    fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

  let res = await call();
  let data = await res.json().catch(() => ({}));

  // Не у каждой модели есть настройка глубины рассуждения: если в
  // OPENAI_MODEL поставят такую, не падать, а спросить без неё.
  if (res.status === 400 && data?.error?.param?.startsWith?.("reasoning")) {
    delete body.reasoning;
    res = await call();
    data = await res.json().catch(() => ({}));
  }

  if (!res.ok) {
    const msg = data?.error?.message ?? `HTTP ${res.status}`;
    console.error("photo-search openai:", res.status, msg);
    if (res.status === 401) {
      throw new ModelError("На сервере неверный ключ OpenAI", 500);
    }
    if (res.status === 429) {
      throw new ModelError("Сервис перегружен, попробуйте через минуту", 429);
    }
    throw new ModelError("Не удалось распознать фото");
  }

  const content = (data.output ?? [])
    .filter((o: { type: string }) => o.type === "message")
    .flatMap((o: { content?: unknown[] }) => o.content ?? []) as {
      type: string;
      text?: string;
    }[];

  if (content.some((c) => c.type === "refusal")) {
    throw new ModelError("Не удалось разобрать это изображение", 422, false);
  }
  if (data.status === "incomplete") {
    console.error("photo-search openai incomplete:", data.incomplete_details);
    throw new ModelError("Не удалось распознать фото");
  }
  const text = content.find((c) => c.type === "output_text")?.text;
  if (!text) throw new ModelError("Пустой ответ модели");

  return {
    parsed: JSON.parse(text),
    usage: {
      input_tokens: data.usage?.input_tokens ?? 0,
      output_tokens: data.usage?.output_tokens ?? 0,
    },
    model: data.model ?? OPENAI_MODEL,
  };
}

// ─────────────────────────────── Claude ───────────────────────────────
async function askClaude(apiKey: string, a: Ask): Promise<Result> {
  const client = new Anthropic({ apiKey });
  try {
    const response = await client.beta.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: MAX_OUTPUT,
      thinking: { type: "adaptive" },
      betas: [FALLBACK_BETA],
      fallbacks: "default",
      output_config: {
        effort: "low", // распознавание простое, а человек ждёт ответа
        format: { type: "json_schema", schema: a.schema },
      },
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: a.mediaType, data: a.image },
            },
            { type: "text", text: a.prompt },
          ],
        },
      ],
    });

    if (response.stop_reason === "refusal") {
      throw new ModelError("Не удалось разобрать это изображение", 422, false);
    }
    const text = response.content.find((b) => b.type === "text");
    if (!text || text.type !== "text") throw new ModelError("Пустой ответ модели");

    return {
      parsed: JSON.parse(text.text),
      usage: {
        input_tokens: response.usage.input_tokens,
        output_tokens: response.usage.output_tokens,
      },
      model: response.model,
    };
  } catch (e) {
    if (e instanceof ModelError) throw e;
    console.error("photo-search claude:", e);
    const message = e instanceof Error ? e.message : String(e);
    if (message.includes("rate_limit")) {
      throw new ModelError("Сервис перегружен, попробуйте через минуту", 429);
    }
    throw new ModelError("Не удалось распознать фото");
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Только POST" }, 405);

  const openaiKey = Deno.env.get("OPENAI_API_KEY");
  const claudeKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!openaiKey && !claudeKey) {
    return json({ error: "На сервере не задан ключ модели (OPENAI_API_KEY)" }, 500);
  }

  // Только вошедший пользователь: иначе платную модель может дёргать кто
  // угодно по URL и жечь бюджет.
  const authHeader = req.headers.get("Authorization") ?? "";
  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    { global: { headers: { Authorization: authHeader } } },
  );
  // Токен передаём в getUser явно, а не полагаемся на то, что клиент сам
  // достанет его из global.headers: так проверка не зависит от версии
  // supabase-js и видна при чтении.
  //
  // Проверять функцию «от имени пользователя» из облачной песочницы Claude
  // нельзя: её прокси подставляет в запросы к *.supabase.co свой служебный
  // ключ вместо токена, и функция честно отвечает «Нужно войти». Это не
  // поломка функции — проверять с телефона или из своего терминала.
  const token = authHeader.replace(/^Bearer\s+/i, "");
  const { data: { user } } = await supabase.auth.getUser(token);
  if (!user) return json({ error: "Нужно войти" }, 401);

  const ALLOWED = ["image/jpeg", "image/png", "image/webp"];
  const MAX_BASE64 = 7_000_000; // ~5 МБ картинка в base64

  let image: string, mediaType: string;
  try {
    const body = await req.json();
    image = body.image;
    mediaType = body.media_type ?? "image/jpeg";
    if (typeof image !== "string" || image.length < 100) {
      return json({ error: "Не пришло изображение" }, 400);
    }
    if (!ALLOWED.includes(mediaType)) {
      return json({ error: "Формат не поддерживается: нужен JPEG, PNG или WebP" }, 400);
    }
    if (image.length > MAX_BASE64) {
      return json({ error: "Фото слишком большое — до 5 МБ" }, 413);
    }
  } catch {
    return json({ error: "Неверный формат запроса" }, 400);
  }

  const [{ data: categories }, { data: brands }] = await Promise.all([
    supabase.from("categories").select("slug,name").order("sort"),
    supabase.from("brands").select("name").limit(50),
  ]);

  const cats = categories ?? [];
  if (cats.length === 0) return json({ error: "Каталог пуст" }, 500);

  const slugs = [...cats.map((c: { slug: string }) => c.slug), "other"];
  const catList = cats
    .map((c: { slug: string; name: string }) => `${c.slug} — ${c.name}`)
    .join("\n");
  const brandList = (brands ?? [])
    .map((b: { name: string }) => b.name)
    .join(", ");

  // Строгая схема ответа: модель физически не сможет вернуть другой формат.
  // Под строгий режим OpenAI: каждое поле обязательно, лишних полей нет.
  const schema = {
    type: "object",
    properties: {
      room: { type: "string", description: "Что за помещение на фото" },
      style: { type: "string", description: "Стиль интерьера в двух словах" },
      materials: {
        type: "array",
        description: "Материалы, которые видно на фото — не больше шести",
        items: {
          type: "object",
          properties: {
            title: { type: "string", description: "Название материала для человека" },
            category_slug: {
              type: "string",
              enum: slugs,
              description: "Категория каталога; other — если ни одна не подходит",
            },
            query: {
              type: "string",
              description: "Поисковый запрос по каталогу: 2-4 слова, без кавычек и запятых",
            },
            color_hex: { type: "string", description: "Цвет материала как #rrggbb" },
            where: { type: "string", description: "Где на фото применён: пол, стена, фартук" },
          },
          required: ["title", "category_slug", "query", "color_hex", "where"],
          additionalProperties: false,
        },
      },
    },
    required: ["room", "style", "materials"],
    additionalProperties: false,
  };

  const prompt = `Ты подбираешь отделочные материалы по фотографии интерьера для строительного каталога в Казахстане.

Категории каталога:
${catList}

Марки, которые есть в каталоге: ${brandList || "—"}

Посмотри на фото и перечисли отделочные материалы, которые на нём видно: напольные покрытия, настенные, плитка, краска, двери, сантехника, свет. Не выдумывай того, чего не видно, и не описывай мебель и декор — только то, что покупают в строительном магазине.

Для каждого материала дай поисковый запрос из 2-4 слов на русском языке — так, как его назвал бы прораб в магазине: «керамогранит под бетон», «ламинат дуб светлый», «краска белая матовая». Не пиши марки, если не уверен.`;

  const ask: Ask = { image, mediaType, prompt, schema };

  // Порядок: основной провайдер, затем запасной — если ключ к нему есть.
  const claudeFirst = Deno.env.get("PHOTO_SEARCH_PROVIDER") === "anthropic";
  const order: (() => Promise<Result>)[] = [];
  const openai = openaiKey ? () => askOpenAI(openaiKey, ask) : null;
  const claude = claudeKey ? () => askClaude(claudeKey, ask) : null;
  for (const f of claudeFirst ? [claude, openai] : [openai, claude]) {
    if (f) order.push(f);
  }

  let last = new ModelError("Не удалось распознать фото");
  for (const attempt of order) {
    try {
      const r = await attempt();
      return json({ ...r.parsed, usage: r.usage, model: r.model });
    } catch (e) {
      last = e instanceof ModelError
        ? e
        : (console.error("photo-search:", e), new ModelError("Не удалось распознать фото"));
      if (!last.retry) break;
    }
  }
  return json({ error: last.message }, last.status);
});
