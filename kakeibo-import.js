'use strict';

/* =========================================================
 * 家計簿の CSV から、ねだん帳に入れる候補を作る(画面を持たない部分)
 *
 * 家計簿の「設定 → CSV を書き出す」のファイルを読む。
 * ファイルは「# receipts」「# items」「# external」の3つの表が続く形。
 *   receipts: scope, receipt_id, created_at, purchased_at, store_name, account, total_amount, scope_raw
 *   items:    scope, receipt_id, item_id, name, quantity, amount, category
 * 品目の amount はレシートに印字された小計(内税なら税込、外税なら税抜)。
 * 外税のレシートには「消費税」「消費税(8%)」の行がある。値引きはマイナスの行で、対象の品目の直後に並ぶ。
 *
 * Node でも読めるように、画面(document)には触らない。
 * ========================================================= */

(function (root) {
  const FOOD_TAX = 1.08; // 食品の軽減税率

  /* ---------- CSV ---------- */

  // 引用符("…")・改行入りの値・"" の二重引用符に対応する
  function parseCsvRows(text) {
    const rows = [];
    let row = [];
    let cell = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '"') {
          if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
        } else cell += c;
      } else if (c === '"') {
        quoted = true;
      } else if (c === ',') {
        row.push(cell); cell = '';
      } else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(cell); rows.push(row);
        row = []; cell = '';
      } else cell += c;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows;
  }

  // 家計簿の CSV を、レシートと品目に分ける。形が違えば例外を投げる
  function parseKakeiboCsv(text) {
    const rows = parseCsvRows(String(text).replace(/^﻿/, ''));
    const sections = {};
    let cur = null;
    for (const r of rows) {
      if (r.length === 1 && /^# /.test(r[0])) {
        cur = r[0].slice(2).trim();
        sections[cur] = [];
      } else if (cur && !(r.length === 1 && r[0] === '')) {
        sections[cur].push(r);
      }
    }
    const rec = sections.receipts;
    const its = sections.items;
    if (!rec || !its || rec[0][1] !== 'receipt_id' || its[0][2] !== 'item_id') {
      throw new Error('家計簿の CSV ではありません');
    }
    const receipts = new Map();
    for (const r of rec.slice(1)) {
      receipts.set(r[0] + '|' + r[1], { storeName: (r[4] || '').trim(), date: toDate(r[3]) });
    }
    const items = its.slice(1).map(r => ({
      receiptKey: r[0] + '|' + r[1],
      itemId: r[2],
      name: (r[3] || '').trim(),
      quantity: parseFloat(r[4]) || 1,
      amount: parseFloat(r[5]),
      category: (r[6] || '').trim(),
    }));
    return { receipts, items };
  }

  // 「2026-12-12」「2026/12/12 10:30」などを YYYY-MM-DD に。読めなければ ''
  function toDate(s) {
    const m = String(s || '').match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if (!m) return '';
    return m[1] + '-' + m[2].padStart(2, '0') + '-' + m[3].padStart(2, '0');
  }

  /* ---------- 名前の照合 ---------- */

  // 全角半角・空白・カタカナとひらがなの違いをならす
  function normName(s) {
    return String(s || '')
      .normalize('NFKC')
      .toLowerCase()
      .replace(/\s+/g, '')
      .replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60));
  }

  // 比べるときは数字と量の単位も外す(「牛乳1L」と「おいしい牛乳1000ml」を近いとみなす)
  function coreName(s) {
    return normName(s)
      .replace(/[0-9.]+(kg|g|ml|l|こ|個|本|枚|ぱっく|袋|入り?|缶|丁)?/g, '')
      .replace(/[()()「」【】・\-_/]/g, '');
  }

  function bigrams(s) {
    const out = [];
    for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
    return out;
  }

  // 2文字ずつに切ったときの重なり(0〜1)
  function diceSim(a, b) {
    const A = bigrams(a), B = bigrams(b);
    if (!A.length || !B.length) return 0;
    const rest = B.slice();
    let hit = 0;
    for (const g of A) {
      const k = rest.indexOf(g);
      if (k >= 0) { hit++; rest.splice(k, 1); }
    }
    return 2 * hit / (A.length + B.length);
  }

  // 覚えた読み替え(kk)と一致すれば確定。なければ名前の近いものを候補に
  function suggest(name, list) {
    const n = normName(name);
    for (const x of list) {
      if (Array.isArray(x.kk) && x.kk.includes(n)) return { id: x.id, sure: true };
    }
    const c = coreName(name);
    let best = null;
    for (const x of list) {
      const xc = coreName(x.name);
      if (!xc) continue;
      let score = diceSim(c, xc);
      if (c.includes(xc)) score = Math.max(score, 0.6 + Math.min(xc.length, 8) / 40);
      if (score >= 0.5 && (!best || score > best.score)) best = { id: x.id, score };
    }
    return best ? { id: best.id, sure: false } : null;
  }

  /* ---------- 候補づくり ---------- */

  const isFood = cat => cat === 'food' || cat === '食費';
  // 記録の ID(kk-<品目ID>)は画面の HTML にそのまま入るので、家計簿が作る形(i_英数字_英数字)以外は取り込まない
  const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
  const isTaxLine = name => /^(外)?消費税|^外税/.test(normName(name));

  // data: ねだん帳のデータ。戻り値の receipts は新しい日付から並ぶ
  function buildCandidates(parsed, data) {
    const items = data.items.filter(i => !i.del);
    const stores = data.stores.filter(s => !s.del);
    const known = new Set(data.prices.map(p => p.id));

    const byReceipt = new Map();
    for (const it of parsed.items) {
      if (!byReceipt.has(it.receiptKey)) byReceipt.set(it.receiptKey, []);
      byReceipt.get(it.receiptKey).push(it);
    }

    const receipts = [];
    let already = 0, noDate = 0;
    for (const [key, lines] of byReceipt) {
      const head = parsed.receipts.get(key);
      if (!head) continue;
      const outside = lines.some(l => isTaxLine(l.name)); // 外税のレシート
      const rows = [];
      let prev = null; // 直前の商品の行(値引きを付ける先)
      for (const l of lines) {
        if (isTaxLine(l.name)) continue;
        if (!(l.amount > 0)) {
          if (l.amount < 0 && prev) prev.discount += l.amount;
          continue;
        }
        prev = { line: l, discount: 0 };
        if (isFood(l.category)) rows.push(prev);
      }
      const out = [];
      for (const r of rows) {
        const l = r.line;
        if (!SAFE_ID.test(l.itemId)) continue;
        const id = 'kk-' + l.itemId;
        if (known.has(id)) { already++; continue; }
        if (!head.date) { noDate++; continue; }
        const qty = l.quantity > 0 ? l.quantity : 1;
        let each = (l.amount + r.discount) / qty;
        if (outside) each *= FOOD_TAX;
        each = Math.round(each);
        if (!(each > 0)) continue;
        out.push({
          id,
          name: l.name,
          quantity: qty,
          price: each, // 1個あたり・税込
          discounted: r.discount < 0,
          taxAdded: outside,
          suggest: suggest(l.name, items),
        });
      }
      if (!out.length) continue;
      receipts.push({
        key,
        date: head.date,
        storeName: head.storeName,
        store: head.storeName ? suggestStore(head.storeName, stores) : null,
        rows: out,
      });
    }
    receipts.sort((a, b) => b.date.localeCompare(a.date));
    return { receipts, already, noDate };
  }

  // 店は「ねだん帳の店名が、レシートの店名に含まれる」も候補にする(「OK」と「OK 港北店」)
  function suggestStore(name, stores) {
    const n = normName(name);
    for (const s of stores) {
      if (Array.isArray(s.kk) && s.kk.includes(n)) return { id: s.id, sure: true };
    }
    let best = null;
    for (const s of stores) {
      const sn = normName(s.name);
      if (sn && n.includes(sn) && (!best || sn.length > best.len)) best = { id: s.id, len: sn.length };
    }
    return best ? { id: best.id, sure: false } : null;
  }

  // 100gあたりの単価(登録画面と同じ計算)
  function per100g(price, grams) {
    return Math.round(price / grams * 100 * 100) / 100;
  }

  const api = { parseCsvRows, parseKakeiboCsv, toDate, normName, coreName, diceSim, suggest, suggestStore, buildCandidates, per100g };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.KakeiboImport = api;
})(typeof window !== 'undefined' ? window : this);
