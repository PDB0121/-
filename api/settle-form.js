import { getRedis } from "./_lib/redis.js";
import { verifyAdminToken } from "./_lib/auth.js";
import { externalizeImages } from "./_lib/forms.js";

// 管理員結算一張表單。扣款明細和「已結算」標記放在同一個 Redis 交易裡寫入，要嘛兩個都成功、要嘛都沒寫，
// 不會出現「扣了錢但沒標記」（再按一次就重複扣款）或「標記了但沒扣錢」。
//   POST {formId}
// 如果表單還沒標記結算、卻已經有它的扣款明細（以前寫到一半失敗，或標記被舊資料蓋掉）：
//   明細和目前訂單完全對得上 → 只補上標記，不再扣款
//   對不上 → 擋下來，讓管理員先到「扣款明細」處理
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

// 比對用：把每筆「誰、扣多少」排序後串起來（金額換成「分」，避免小數誤差）
const chargeKey = (list) => list.map(([userId, amount]) => `${userId}:${Math.round(amount * 100)}`).sort().join("|");

export default async function handler(req, res) {
  if (req.method !== "POST") { res.status(405).json({ error: "Method not allowed" }); return; }

  const redis = getRedis();
  if (!redis) { res.status(500).json({ error: "找不到 Redis 連線資訊" }); return; }

  try {
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!(await verifyAdminToken(redis, token))) { res.status(401).json({ error: "需要管理員登入" }); return; }

    const { formId } = req.body || {};
    if (typeof formId !== "string" || !formId) { res.status(400).json({ error: "缺少表單" }); return; }

    const [tx, forms] = await redis.mget("tx", "forms");
    const txList = Array.isArray(tx) ? tx : [];
    const formList = Array.isArray(forms) ? forms : [];
    const form = formList.find((f) => f && f.id === formId);
    if (!form) { res.status(404).json({ error: "找不到這張表單，可能已經被刪除，請重新整理。" }); return; }
    if (form.settled) { res.status(409).json({ error: "這張表單已經結算過了，不用重複操作。" }); return; }
    const orders = Array.isArray(form.orders) ? form.orders : [];
    if (orders.length === 0) { res.status(400).json({ error: "至少要有一筆訂單才能結算。" }); return; }

    const charged = txList.filter((t) => t && t.type === "order" && t.formId === formId);
    const repaired = charged.length > 0;
    if (repaired && chargeKey(charged.map((t) => [t.userId, t.amount])) !== chargeKey(orders.map((o) => [o.userId, -o.total]))) {
      res.status(409).json({ error: "這張表單已經有扣款紀錄，但和目前的訂單對不上，所以沒有結算。請到「扣款明細」刪掉這張表單的扣款紀錄，再回來結算一次。" });
      return;
    }

    const stamp = new Date().toISOString();
    const newTxs = repaired ? [] : orders.map((o) => ({
      id: uid(), userId: o.userId, userName: o.userName, date: form.date, ts: stamp,
      amount: -o.total, type: "order", reason: form.title, formId: form.id,
      items: o.lines.map((l) => ({ name: l.name, note: l.note || "", qty: l.qty, price: l.price })),
    }));
    const settledAt = (repaired && charged[0].ts) || stamp;
    const nextForms = await externalizeImages(redis, formList.map((f) => (f && f.id === formId ? { ...f, settled: true, closed: true, settledAt } : f)));

    const write = redis.multi();
    if (newTxs.length > 0) write.set("tx", [...newTxs, ...txList]);
    write.set("forms", nextForms);
    await write.exec();

    res.status(200).json({ ok: true, repaired });
  } catch (e) {
    console.error("settle-form error", e);
    // Redis 的錯誤訊息會夾帶整包寫入內容，只記在伺服器紀錄，不要顯示到畫面上
    res.status(500).json({ error: "伺服器寫入資料時發生錯誤。" });
  }
}
