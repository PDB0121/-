import { getRedis } from "./_lib/redis.js";
import { verifyAdminToken } from "./_lib/auth.js";
import { imgKey, decodeImage, isValidFormId } from "./_lib/forms.js";

// 管理員用 AI 辨識菜單照片，回傳品項與價格讓管理員確認後再存。
//   POST {image: "data:image/...;base64,..."}   辨識剛選的照片
//   POST {formId}                                辨識已經存在資料庫裡的表單照片
// 需要在 Vercel 設定環境變數 GEMINI_API_KEY（Google AI Studio 的 API 金鑰）；
// 可以用 GEMINI_MODEL 換模型，預設 gemini-3.8-flash。金鑰只在伺服器端使用，不會送到瀏覽器。

const MAX_IMG_CHARS = 2_500_000;
const MAX_ITEMS = 300;

const PROMPT = `這是一張餐廳的菜單照片。請列出照片上所有可以點的品項與價格。
規則：
- name：品項名稱，照菜單上的文字（保留繁體中文），不要自己翻譯或改寫。
- price：數字，單位是元。同一品項有多種份量或價格（例如 大/小、飯/麵），請拆成多筆，名稱後面加上份量，例如「牛肉麵（大）」。看不清楚或沒有標價就填 0。
- group：菜單上的分類標題（例如「飯類」「湯品」），沒有就留空字串。
- 不要列出店名、電話、地址、營業時間、說明文字。
- 照片不是菜單的話，回傳空陣列。`;

const SCHEMA = {
  type: "OBJECT",
  properties: {
    items: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          name: { type: "STRING" },
          price: { type: "NUMBER" },
          group: { type: "STRING" },
        },
        required: ["name", "price"],
      },
    },
  },
  required: ["items"],
};

export default async function handler(req, res) {
  if (req.method !== "POST") { res.status(405).json({ error: "Method not allowed" }); return; }

  const redis = getRedis();
  if (!redis) { res.status(500).json({ error: "找不到 Redis 連線資訊" }); return; }

  try {
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!(await verifyAdminToken(redis, token))) { res.status(401).json({ error: "需要管理員登入" }); return; }

    const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
    if (!apiKey) {
      res.status(501).json({ error: "還沒設定 AI 辨識的金鑰。請到 Vercel 專案的 Settings → Environment Variables 加上 GEMINI_API_KEY，再重新部署。" });
      return;
    }

    const { image, formId } = req.body || {};
    let dataUrl = null;
    if (typeof image === "string" && image) {
      if (image.length > MAX_IMG_CHARS) { res.status(413).json({ error: "照片太大，請換一張小一點的。" }); return; }
      dataUrl = image;
    } else if (typeof formId === "string" && isValidFormId(formId)) {
      dataUrl = await redis.get(imgKey(formId));
      if (!dataUrl) {
        // 還沒搬家的舊表單：照片還內嵌在 forms 裡
        const forms = await redis.get("forms");
        const f = Array.isArray(forms) ? forms.find((x) => x && x.id === formId) : null;
        if (f && typeof f.menuImage === "string") dataUrl = f.menuImage;
      }
    }
    const img = decodeImage(dataUrl);
    if (!img) { res.status(400).json({ error: "找不到可以辨識的菜單照片。" }); return; }

    // Google 忙線（503）、暫時錯誤（500）或短時間內太多次（429）時：同一個模型等一下再試一次，
    // 還是不行就換備用模型。主模型可用 GEMINI_MODEL、備用模型可用 GEMINI_FALLBACK_MODEL 調整。
    const primary = process.env.GEMINI_MODEL || "gemini-3.8-flash";
    const fallback = process.env.GEMINI_FALLBACK_MODEL || "gemini-3.6-flash";
    const models = [...new Set([primary, fallback].filter(Boolean))];
    const payload = JSON.stringify({
      contents: [{
        role: "user",
        parts: [
          { inline_data: { mime_type: img.mime, data: img.buffer.toString("base64") } },
          { text: PROMPT },
        ],
      }],
      generationConfig: { responseMimeType: "application/json", responseSchema: SCHEMA, temperature: 0 },
    });
    const callGemini = async (m) => {
      const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: payload,
      });
      return { r: resp, body: await resp.json().catch(() => ({})), model: m };
    };
    const retryable = (status) => status === 503 || status === 500 || status === 429;

    let attempt;
    let busy = null; // 最後一次「忙線」的結果；備用模型不存在時，回報忙線比回報「找不到模型」更貼切
    outer:
    for (const m of models) {
      for (let i = 0; i < 2; i++) {
        attempt = await callGemini(m);
        if (attempt.r.ok) break outer;
        console.error("menu-ocr gemini error", attempt.r.status, m, attempt.body && attempt.body.error && attempt.body.error.message);
        if (retryable(attempt.r.status)) busy = attempt;
        if (attempt.r.status === 404) break;             // 這個模型不存在，直接換下一個
        if (!retryable(attempt.r.status)) break outer;   // 金鑰錯誤這類問題，換模型也沒用
        if (i === 0) await new Promise((ok) => setTimeout(ok, 1500));
      }
    }
    if (!attempt.r.ok && attempt.r.status === 404 && busy) attempt = busy;
    const { r, body } = attempt;
    const model = attempt.model;
    if (!r.ok) {
      // 詳細狀態已經記在伺服器紀錄，畫面上給好懂的說明
      const msg = r.status === 400 || r.status === 403
        ? "Google 拒絕了這次請求，請確認 GEMINI_API_KEY 是否正確、有沒有開啟 Gemini API。"
        : r.status === 429
          ? "AI 辨識的使用量暫時用完了，請稍後再試。"
          : r.status === 503 || r.status === 500
            ? "Google 的 AI 現在太忙（使用的人太多），已經自動重試過還是不行，請過幾分鐘再按一次。"
          : r.status === 404
            ? `找不到模型「${model}」，請檢查 GEMINI_MODEL 設定。`
            : "AI 辨識暫時失敗，請稍後再試。";
      res.status(502).json({ error: msg });
      return;
    }

    const text = (((body.candidates || [])[0] || {}).content || {}).parts?.map((p) => p.text || "").join("") || "";
    let parsed;
    try { parsed = JSON.parse(text); } catch (e) { parsed = null; }
    const raw = parsed && Array.isArray(parsed.items) ? parsed.items : [];
    const items = raw
      .map((i) => ({
        name: String((i && i.name) || "").trim().slice(0, 60),
        price: Math.max(0, Math.round(Number(i && i.price) || 0)),
        group: String((i && i.group) || "").trim().slice(0, 30),
      }))
      .filter((i) => i.name)
      .slice(0, MAX_ITEMS);

    res.status(200).json({ ok: true, items });
  } catch (e) {
    console.error("menu-ocr error", e);
    res.status(500).json({ error: "AI 辨識時發生錯誤，請稍後再試。" });
  }
}
