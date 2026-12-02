// Casa Premium — monitora o catálogo inteiro de lojas oficiais brasileiras
// e avisa no Telegram quando um produto cai de preço de verdade.
//
// Variáveis de ambiente:
//   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID  — obrigatórias para enviar
//   TEST_ONLY=true   — só manda uma mensagem de teste e sai
//   DRY_RUN=true     — consulta as lojas mas não envia nada (mostra no log)
//   ONLY=smeg,trussardi — consulta só essas lojas (para testes)
//   CATALOG_FILE=catalogo.json — grava a lista de produtos para o site (docs/index.html)
//   TRAVELPAYOUTS_TOKEN — liga a aba de passagens aéreas (ver flights.mjs); ONLY=voos testa só ela

import fs from "node:fs";
import zlib from "node:zlib";
import { checkDeals, dealCaption, DEAL_RULES } from "./deals.mjs";
import { checkFlights, exportFlights, flightAlertText, flightBaselineText, flightsEnabled, FLIGHT_RULES } from "./flights.mjs";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";
const TEST_ONLY = process.env.TEST_ONLY === "true";
const DRY_RUN = process.env.DRY_RUN === "true" || !TOKEN || !CHAT_ID;
const ONLY = (process.env.ONLY || "").split(",").map((s) => s.trim()).filter(Boolean);

const STATE_FILE = process.env.STATE_FILE || "state.json.gz";
const SKIP = (process.env.SKIP || "").split(",").map((s) => s.trim()).filter(Boolean);
const EXTRA_CSV = "products.csv";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

// ---------- regras do alerta (ajuste aqui) ----------
const RULES = {
  dropVsUsual: 15, // % abaixo do preço "de costume" dos últimos 30 dias
  newLowMargin: 5, // % abaixo do menor preço já visto
  minHistoryDays: 3, // dias de histórico antes de considerar "menor preço"
  realertStep: 3, // só avisa de novo se cair mais 3% depois do último aviso
  promosKeepDays: 14, // promoções mostradas no site (aba Promoções)
  usualWindowDays: 30,
  minPrice: 100, // ignora peças e acessórios baratos (parafusos, gaxetas...)
  dropVsLast: 10, // % de queda desde a consulta anterior (avisa na hora, mesmo sem histórico longo)
  bugDrop: 70, // queda de 70% ou mais = provável erro de preço na loja: alerta vem marcado "BUG"
  heavyEveryMin: 60, // lojas lentas (muitas páginas) são lidas no máximo 1x por hora
  couponsEveryMin: 60, // procura cupons nos sites 1x por hora
};

// ---------- lojas ----------
const STORES = [
  { id: "lecreuset", name: "Le Creuset", type: "sfcc", brand: "Le Creuset",
    url: "https://www.lecreuset.com.br/on/demandware.store/Sites-LeCreuset_BR-Site/pt_BR/Search-UpdateGrid?cgid=root&start=0&sz=1000",
    base: "https://www.lecreuset.com.br",
    variation: "https://www.lecreuset.com.br/on/demandware.store/Sites-LeCreuset_BR-Site/pt_BR/Product-Variation",
    colors: ["Thyme"] }, // cores anotadas: cada peça nessa cor é acompanhada separado
  { id: "smeg", name: "Smeg Brasil", type: "magazord", brand: "Smeg", heavy: true, home: "https://www.smegbrasil.com.br",
    sitemap: "https://www.smegbrasil.com.br/sitemap-produto.xml" },
  { id: "kitchenaid", name: "KitchenAid", type: "vtex", host: "https://www.kitchenaid.com.br" },
  { id: "trussardi", name: "Trussardi", type: "vtex", host: "https://www.trussardi.com.br" },
  { id: "casaalmeida", name: "Casa Almeida", type: "wake", brand: "Buddemeyer", home: "https://www.casaalmeida.com.br",
    search: "https://www.casaalmeida.com.br/busca?q=buddemeyer" },
  { id: "trousseau", name: "Trousseau", type: "vtex", host: "https://www.trousseau.com.br", brand: "Trousseau" },
  // Lazer Shop bloqueia acesso em excesso: só as marcas que ela vende, a cada 15 min
  { id: "lazershop", name: "Lazer Shop", type: "lazer", host: "https://www.lazershop.com.br", everyMin: 15,
    brands: ["Wüsthof", "Peugeot", "Zwilling", "Staub", "Schott Zwiesel", "Bialetti"] },
  // Altenburg vive em promoção: só avisa queda de 50% ou mais (pedido do usuário)
  { id: "altenburg", name: "Altenburg", type: "vtex", host: "https://www.altenburg.com.br", heavy: true, minDrop: 50 },
  // multimarcas: só os produtos das marcas em BRANDS (Americanas busca marca por marca: 1x por hora)
  { id: "americanas", name: "Americanas", type: "vtexBrands", host: "https://www.americanas.com.br", heavy: true, skipBrands: ["Peugeot"] },
  // eletro: só os WATCHES (TVs Samsung 55"); a Americanas traz também Magalu, Fast Shop e Colombo como vendedores
  { id: "americanastv", name: "Americanas", type: "vtexWatch", host: "https://www.americanas.com.br" },
  { id: "kabum", name: "Kabum", type: "kabum" },
  { id: "spicy", name: "Spicy", type: "vtexBrands", host: "https://www.spicy.com.br" },
  // adicionadas em 17/11/2026 (multimarcas VTEX que liberam a busca; 1x por hora)
  { id: "fastshop", name: "Fast Shop", type: "vtexBrands", host: "https://site.fastshop.com.br", heavy: true, skipBrands: ["Peugeot"] },
  { id: "casaevideo", name: "Casa & Video", type: "vtexBrands", host: "https://www.casaevideo.com.br", heavy: true, skipBrands: ["Peugeot"] },
  { id: "zwilling", name: "Zwilling", type: "vtex", host: "https://www.zwilling.com.br" },
  { id: "rodriguez", name: "Presentes Rodriguez", type: "vtexBrands", host: "https://www.presentesrodriguez.com.br", heavy: true, skipBrands: ["Peugeot"] },
  { id: "coqueluche", name: "Coqueluche Casa", type: "vtexBrands", host: "https://www.coqueluchecasa.com.br", heavy: true, skipBrands: ["Peugeot"] },
  { id: "webcontinental", name: "WebContinental", type: "vtexBrands", host: "https://www.webcontinental.com.br", heavy: true, skipBrands: ["Peugeot"] },
  { id: "letseatit", name: "Lets Eat It", type: "shopify", host: "https://letseatit.com.br" },
  // GenioDesk (mesa com regulagem de altura) — loja oficial Shopify, marca única (20/11/2026)
  { id: "geniodesk", name: "GenioDesk", type: "shopify", host: "https://geniodesk.com.br", brand: "GenioDesk" },
  { id: "cookstore", name: "Cook Store", type: "woo", host: "https://cookstore.com.br", brands: ["Le Creuset"] },
  // Casa Amelya (Tray, 28/11/2026): Le Creuset, KitchenAid, Smeg, Bialetti, Wolff, Bohemia, Laguiole, Porto Brasil, Cuisinart
  { id: "casaamelya", name: "Casa Amelya", type: "tray", host: "https://www.casaamelya.com.br", heavy: true },
  // 28/11/2026: VTEX nova (Intelligent Search, is: true) — busca marca por marca, só os mais relevantes
  { id: "carrefour", name: "Carrefour", type: "vtexBrands", is: true, host: "https://www.carrefour.com.br", heavy: true, cap: 200, skipBrands: ["Peugeot"] },
  { id: "compracerta", name: "Compra Certa", type: "vtexBrands", is: true, host: "https://www.compracerta.com.br", heavy: true, brands: ["KitchenAid"] },
  { id: "electrolux", name: "Electrolux", type: "vtexBrands", is: true, host: "https://loja.electrolux.com.br", heavy: true, brands: ["Electrolux"] },
  { id: "lavillecasa", name: "La Ville Casa", type: "vtexBrands", is: true, host: "https://www.lavillecasa.com.br", heavy: true, cap: 300, skipBrands: ["Peugeot"] },
  { id: "toolbox", name: "Toolbox", type: "vtexBrands", is: true, host: "https://www.tbox.com.br", heavy: true, cap: 300, skipBrands: ["Peugeot"] },
  { id: "cafestore", name: "Café Store", type: "vtexBrands", is: true, host: "https://www.cafestore.com.br", heavy: true, cap: 200, skipBrands: ["Peugeot"] },
  { id: "lojasmel", name: "Lojas Mel", type: "vtexBrands", is: true, host: "https://www.lojasmel.com", heavy: true, cap: 200, skipBrands: ["Peugeot"] },
  { id: "lojasmm", name: "Lojas MM", type: "vtexBrands", is: true, host: "https://www.lojasmm.com", heavy: true, cap: 200, skipBrands: ["Peugeot"] },
  { id: "supernosso", name: "Super Nosso", type: "vtexBrands", is: true, host: "https://www.supernosso.com", heavy: true, cap: 200, skipBrands: ["Peugeot"] },
  { id: "bistek", name: "Bistek", type: "vtexBrands", is: true, host: "https://www.bistek.com.br", heavy: true, cap: 200, skipBrands: ["Peugeot"] },
  { id: "supermuffato", name: "Super Muffato", type: "vtexBrands", is: true, host: "https://www.supermuffato.com.br", heavy: true, cap: 200, skipBrands: ["Peugeot"] },
  // 28/11/2026: plataformas que o robô já lia
  { id: "marlene", name: "Marlene Enxovais", type: "vtexBrands", host: "https://www.marleneenxovais.com.br", heavy: true, cap: 300, skipBrands: ["Peugeot"] },
  { id: "attuale", name: "Attuale", type: "tray", host: "https://www.attuale.com.br", heavy: true },
  { id: "leledacuca", name: "Lelé da Cuca", type: "tray", host: "https://www.leledacuca.com.br", heavy: true },
  { id: "bordadoingles", name: "Bordado Inglês", type: "tray", host: "https://www.bordadoingles.com.br", heavy: true },
  // Christofle (02/12/2026): Holy Home Store (Tray). Casa Affonso testada: verificação anti-robô (Cloudflare), fora
  { id: "holyhome", name: "Holy Home Store", type: "tray", host: "https://www.holyhomestore.com.br", heavy: true },
  { id: "amare", name: "Amare Presentes", type: "shopify", host: "https://amarepresenteshome.com.br", heavy: true },
  ...["Buddemeyer", "Trussardi", "Altenburg", "Kacyumara"].map((b) => ({
    id: `casabergan-${b.toLowerCase()}`, name: "Casa Bergan", type: "wake", brand: b, multi: true, heavy: true,
    home: "https://www.casabergan.com.br", search: `https://www.casabergan.com.br/busca?busca=${b.toLowerCase()}` })),
];

// compara marcas sem acento, maiúscula ou espaço (Wüsthof = Wusthof)
const brandKey = (s) => (s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z]/g, "");

const BRANDS = [
  "Le Creuset", "Smeg", "KitchenAid", "Trussardi", "Buddemeyer",
  "Trousseau", "Bialetti", "Altenburg",
  "Staub", "Zwilling", "Riedel", "Spiegelau", "Schott Zwiesel", "Vista Alegre", "Emile Henry",
  "Wolff", "Laguiole", "Mozart", "Breville", "Wüsthof",
  "Ninja", "Zojirushi", "Cuisinart", "Dyson", "Peugeot",
  // lista do usuário "marcas premium para montar a casa" (17/11/2026)
  "Demeyere", "Victorinox", "Global", "Villeroy & Boch", "Rosenthal", "Porto Brasil", "Braun",
  "Liebherr", "Fisher & Paykel", "Bosch", "Samsung Bespoke", "Electrolux",
  "Kacyumara", "Nachtmann", "Bohemia", "Joseph Joseph", "Brabantia", "OXO", "Simplehuman",
  "Christofle", // pedido do usuário 02/12/2026
];

// Marcas grandes demais: só a categoria que interessa (sem furadeira Bosch, mochila Victorinox, cerveja Bohemia...)
const GELADEIRA = /geladeira|refrigerador|freezer|frigobar|adega|french door|side by side|cervejeira/i;
const BRAND_SPEC = {
  Bosch: { keep: GELADEIRA }, Electrolux: { keep: GELADEIRA }, Liebherr: { keep: GELADEIRA }, "Fisher & Paykel": { keep: GELADEIRA },
  "Samsung Bespoke": { brand: "Samsung", keep: (n) => /bespoke/i.test(n) && GELADEIRA.test(n) },
  Victorinox: { keep: /faca|cutelo|tesoura|chaira|amolador|santoku|trinchante/i },
  Global: { keep: /faca|cutelo|santoku|chaira|amolador/i },
  Bohemia: { keep: /ta[cç]a|copo|jarra|decanter|cristal|licoreira|balde|fruteira/i },
  Braun: { keep: /mixer|liquidificador|processador|cafeteira|chaleira|torradeira|espremedor|batedeira|multiquick|fritadeira/i },
};

// Brinquedos com nome parecido (Lego Ninjago, Tartarugas Ninja) não entram
const TOY_RX = /lego|ninjago|tartaruga|turtles|boneco|brinquedo|fantasia|pel[uú]cia/i;

// Preço mínimo por marca (para pegar só as "coisas boas"); as demais usam RULES.minPrice
const MIN_BY_BRAND = { Cuisinart: 500, Ninja: 300, Wolff: 200 };
const minPriceFor = (brand) => {
  const k = brandKey(brand);
  const hit = Object.keys(MIN_BY_BRAND).find((b) => k.includes(brandKey(b)));
  return hit ? MIN_BY_BRAND[hit] : RULES.minPrice;
};

// Anotações: destacam peças de interesse no alerta e vão primeiro.
// Produtos específicos acompanhados em lojas de eletro (qualquer marca da loja)
const isSamsungTv55 = (name) =>
  /samsung/i.test(name) && /\btv\b/i.test(name) &&
  /\b55\s*("|”|''|pol)|\b(qn|un|ls|mrn|lh)55[a-z]/i.test(name) &&
  !/suporte|controle|capa|cabo|pel[ií]cula|antena|soundbar|\bkit\b/i.test(name);
const WATCHES = [
  { label: "📺 TV Samsung 55\"", query: "smart tv samsung 55", kabum: "tv-samsung-55", match: isSamsungTv55, minPrice: 1500 },
];

const NOTES = [
  { label: "🌿 Cor Thyme", match: (r) => /creuset/i.test(r.brand) && /thyme|tomilho/i.test(`${r.name} ${r.url}`) },
  ...WATCHES.map((w) => ({ label: w.label, match: (r) => w.match(r.name) })),
];

// ---------- utilidades ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const today = () => new Date().toISOString().slice(0, 10);
const dayNum = (iso) => Math.floor(Date.parse(iso + "T00:00:00Z") / 86400000);

async function get(url, { json = false, tries = 3 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, {
        headers: { "User-Agent": UA, "Accept-Language": "pt-BR,pt;q=0.9" },
        signal: AbortSignal.timeout(60000),
      });
      if (r.status === 206 || r.ok) return { body: json ? await r.json() : await r.text(), headers: r.headers };
      last = new Error(`HTTP ${r.status}`);
      if (r.status === 404) break;
    } catch (e) {
      last = e;
    }
    await sleep(2000 * (i + 1));
  }
  throw last;
}

async function pool(items, size, fn) {
  const out = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (i < items.length) {
        const idx = i++;
        try {
          out[idx] = await fn(items[idx]);
        } catch (e) {
          out[idx] = null;
        }
        await sleep(400);
      }
    })
  );
  return out;
}

const ENT = { quot: '"', amp: "&", lt: "<", gt: ">", nbsp: " ", ordm: "º", ordf: "ª", deg: "°" };
const ACC = { acute: "́", grave: "̀", tilde: "̃", circ: "̂", cedil: "̧", uml: "̈" };
const decodeHtml = (s) => {
  for (let i = 0; i < 2; i++) // duas vezes: alguns sites mandam "&amp;ccedil;"
    s = s.replace(/&(#\d+|#x[\da-f]+|[a-z]+);/gi, (m, e) => {
      if (e[0] === "#") return String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
      if (ENT[e]) return ENT[e];
      const k = Object.keys(ACC).find((a) => e.length === a.length + 1 && e.endsWith(a));
      return k ? (e[0] + ACC[k]).normalize("NFC") : m;
    });
  return s;
};

const num = (v) => {
  if (v == null) return null;
  if (typeof v === "number") return v > 0 ? v : null;
  let s = String(v).replace(/[^\d,.]/g, "");
  if (s.includes(",")) s = s.replace(/\./g, "").replace(",", ".");
  const n = parseFloat(s);
  return n > 0 ? n : null;
};

function* ldJson(html) {
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/g)) {
    try {
      yield JSON.parse(m[1]);
    } catch {}
  }
}

function findProduct(node) {
  if (Array.isArray(node)) {
    for (const n of node) {
      const r = findProduct(n);
      if (r) return r;
    }
  } else if (node && typeof node === "object") {
    const t = [].concat(node["@type"] || []);
    if (t.includes("Product")) {
      const offers = [].concat(node.offers || []);
      const o = offers[0] || {};
      const price = num(o.price ?? o.lowPrice);
      if (price) {
        return {
          name: node.name,
          image: [].concat(node.image || [])[0],
          price,
          available: !/OutOfStock|SoldOut/i.test(o.availability || ""),
        };
      }
    }
    for (const v of Object.values(node)) {
      const r = findProduct(v);
      if (r) return r;
    }
  }
  return null;
}

// ---------- leitores por plataforma ----------
// Cada leitor devolve [{ key, brand, name, url, image, price, listPrice, available }]

// Lojas multimarcas (Americanas): busca marca por marca e fica só com o que é da marca mesmo.
async function readVtexBrands(store) {
  const out = new Map();
  for (const brand of (store.brands || BRANDS).filter((b) => !(store.skipBrands || []).includes(b))) {
    const spec = BRAND_SPEC[brand] || {};
    const keep = spec.keep && (typeof spec.keep === "function" ? spec.keep : (n) => spec.keep.test(n));
    const rows = await readVtex({ ...store, ft: brand, keepBrand: spec.brand || brand, keepRx: keep || store.keepRx, cap: store.cap || 500 });
    for (const r of rows) out.set(r.key, r);
  }
  return [...out.values()];
}

// VTEX nova (Intelligent Search): lojas que fecham a busca antiga (Carrefour, Electrolux, La Ville...).
// Devolve os produtos no mesmo formato da busca antiga.
async function readVtexISPages(store) {
  const api = `${store.host}/api/io/_v/api/intelligent-search/product_search/`;
  const q = encodeURIComponent(store.ft || "");
  const page = async (n) => (await get(`${api}?query=${q}&count=50&page=${n}`, { json: true })).body;
  const first = await page(1);
  const total = first.recordsFiltered || 0;
  const nPages = Math.min(Math.ceil(total / 50), Math.ceil((store.cap || 2500) / 50));
  const rest = await pool(Array.from({ length: Math.max(0, nPages - 1) }, (_, i) => i + 2), 3, async (n) => (await page(n)).products || []);
  const fix = (p) => ({ ...p, link: /^https?:/.test(p.link || "") ? p.link : `${store.host}${p.link || ""}` });
  return { total, pages: [(first.products || []).map(fix), ...rest.map((l) => l.map(fix))] };
}

async function readVtex(store) {
  const api = `${store.host}/api/catalog_system/pub/products/search`;
  const ft = store.ft ? `ft=${encodeURIComponent(store.ft)}&` : "";
  if (store.is) return vtexRows(store, await readVtexISPages(store));
  const head = await get(`${api}?${ft}_from=0&_to=0`);
  const total = parseInt((head.headers.get("resources") || "").split("/")[1] || "0", 10);
  // A VTEX só deixa paginar até 2.500. Se passar disso, lê o resto pela ordem inversa de preço.
  const ranges = [];
  if (store.cap) {
    // busca por marca em multimarcas: só os resultados mais relevantes
    for (let f = 0; f < Math.min(total, store.cap); f += 50) ranges.push(["", f]);
  } else {
    for (let f = 0; f < Math.min(total, 2500); f += 50) ranges.push(["OrderByPriceASC", f]);
    for (let f = 0; f < Math.max(0, total - 2500) + 50; f += 50) if (total > 2500) ranges.push(["OrderByPriceDESC", f]);
  }

  const pages = await pool(ranges, 3, async ([order, f]) =>
    (await get(`${api}?${ft}${order ? `O=${order}&` : ""}_from=${f}&_to=${Math.min(f + 49, 2549)}`, { json: true })).body
  );
  return vtexRows(store, { total, pages });
}

function vtexRows(store, { total, pages }) {
  const norm = brandKey;
  const out = new Map();
  for (const page of pages) {
    for (const p of page || []) {
      // multimarcas: a marca pode vir no campo da marca ou só no nome (vendedores de fora usam "Não Disponível")
      if (store.onlyBrands && !store.onlyBrands.some((b) => norm(b) === norm(p.brand))) continue;
      if (store.keepRx && !store.keepRx(p.productName)) continue;
      if (store.keepBrand && TOY_RX.test(p.productName)) continue;
      if (store.keepBrand) {
        const byBrand = norm(p.brand).includes(norm(store.keepBrand));
        const noBrand = !p.brand || /indispon|naodisp|naoinform|generic|semmarca/.test(norm(p.brand));
        if (!byBrand && !(noBrand && norm(p.productName).includes(norm(store.keepBrand)))) continue;
      }
      for (const it of p.items || []) {
        // menor preço entre os vendedores com estoque
        const offer = (it.sellers || [])
          .map((s) => s.commertialOffer && { ...s.commertialOffer, seller: s.sellerName })
          .filter((o) => o && o.Price > 0 && o.AvailableQuantity > 0)
          .sort((a, b) => a.Price - b.Price)[0];
        if (!offer) continue;
        // preço no Pix (à vista), quando a loja informa
        const pix = Math.min(
          ...(offer.Installments || [])
            .filter((x) => /pix/i.test(x.PaymentSystemName) && x.NumberOfInstallments === 1)
            .map((x) => x.Value)
        );
        // parcelas sem juros no cartão (maior número de vezes sem juros)
        const inst = (offer.Installments || [])
          .filter((x) => !/pix|boleto/i.test(x.PaymentSystemName) && x.NumberOfInstallments > 1 && !x.InterestRate)
          .sort((a, b) => b.NumberOfInstallments - a.NumberOfInstallments)[0];
        // variação (cor/tamanho): só o que difere do nome do produto, sem "Único"
        let v = (it.name || "").trim();
        if (v.startsWith(p.productName)) v = v.slice(p.productName.length);
        v = v.replace(/^[\s\-–—|:]+/, "").replace(/(^|\s*-\s*)[ÚU]nico$/i, "").trim();
        const sku = v && !p.productName.includes(v) ? ` — ${v}` : "";
        out.set(`${store.id}:${it.itemId}`, {
          key: `${store.id}:${it.itemId}`,
          // marca vazia/"Não Informado" (vendedores do marketplace): usa a marca buscada
          brand: store.brand || (!p.brand || /indispon|naodisp|naoinform|generic|semmarca/.test(norm(p.brand)) ? store.keepBrand : p.brand) || store.name,
          name: p.productName + sku,
          url: p.link,
          image: it.images?.[0]?.imageUrl,
          price: offer.Price,
          listPrice: offer.ListPrice > offer.Price ? offer.ListPrice : null,
          pix: pix > 0 && pix < offer.Price ? pix : null,
          inst: inst && Number.isInteger(+inst.NumberOfInstallments) && Number.isFinite(+inst.Value) && +inst.Value > 0 ? [+inst.NumberOfInstallments, +inst.Value] : null,
          available: offer.AvailableQuantity > 0,
          seller: offer.seller,
        });
      }
    }
  }
  if (total && out.size === 0 && !store.keepBrand) throw new Error("nenhum produto lido");
  return [...out.values()];
}

// Cor, tamanho e pegador escolhidos numa resposta do Product-Variation da Le Creuset
function sfccAttrs(p) {
  const pick = (id) => (p?.variationAttributes || []).find((a) => a.id === id)?.values?.find((v) => v.selected)?.value || "";
  if (!p?.id) return null;
  return { color: pick("color"), size: pick("size"), knob: pick("knobtype") };
}
// "Panela Redonda Signature 16 cm — Azure" (tamanho só se o nome ainda não tiver; pegador só se não for o comum)
function sfccName(name, a, link = "") {
  const flat = (s) => (s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const size = a.size && !flat(name).includes(flat(a.size)) ? ` ${a.size}` : "";
  const knob = a.knob && !/^(a[çc]o )?inox prata$/i.test(a.knob) ? ` (pegador ${a.knob.replace(/^pegador\s*/i, "")})` : "";
  // sem tamanho na peça: usa o do link (ex.: forma-de-pao-30cm)
  const slug = !size && !a.size ? decodeURIComponent(link.split("/").slice(-2, -1)[0] || "").match(/-(\d+(?:[.,]\d+)?)\s?(cm|ml|l)(?=-|$)/i) : null;
  const fromLink = slug && !flat(name).includes(flat(slug[1] + slug[2])) ? ` ${slug[1]} ${slug[2].toLowerCase()}` : "";
  return `${name}${size || fromLink}${knob}${a.color ? ` — ${a.color}` : ""}`;
}

async function readSfcc(store) {
  const { body: html } = await get(store.url);
  const out = new Map();
  // Cada vitrine traz um JSON (data-impressiondata) com preço e preço cheio, seguido do link do produto.
  const re = /data-impressiondata="([^"]+)"[\s\S]*?<a href="([^"]+)"/g;
  const tiles = [];
  for (const m of html.matchAll(re)) {
    try {
      const d = JSON.parse(decodeHtml(m[1]));
      if (num(d.price) && d.id) tiles.push({ d, link: store.base + decodeHtml(m[2]) });
    } catch {}
  }
  // Duas pegadinhas da vitrine da Le Creuset:
  // 1) cada peça (SKU, código longo) vem com a cor PADRÃO do produto (ex.: "Vermelho") e sem o tamanho,
  //    então Panela 16 cm Azure e Panela 24 cm Sage apareciam com o mesmo nome. A cor e o tamanho reais
  //    vêm da própria peça (Product-Variation), guardados em cache porque não mudam.
  // 2) o produto "pai" (código curto) mostra um preço de vitrine de um tamanho qualquer: se as peças dele
  //    também estão na vitrine, ele é repetido e sai da lista.
  const isSku = (id) => /^\d{10,}$/.test(id);
  const skus = tiles.filter((t) => isSku(t.d.id));
  const cache = (store.attrCache ||= {});
  const todo = [...new Set(skus.map((t) => t.d.id))].filter((id) => !cache[id]).slice(0, 150);
  await pool(todo, 3, async (id) => {
    const { body: j } = await get(`${store.variation}?pid=${id}&dwvar_${id}_color=_&quantity=1`, { json: true, tries: 2 });
    cache[id] = sfccAttrs(j.product) || {}; // {} = sem dados: não pergunta de novo
  });
  if (todo.length) console.log(`  ${store.name}: cor/tamanho de ${todo.filter((id) => cache[id]).length} peças novas`);
  store.dropKeys = [];
  for (const { d, link } of tiles) {
    const price = num(d.price);
    const def = /not set/i.test(d.productVariant || "") ? "" : (d.productVariant || "").trim();
    const key = `${store.id}:${d.id}${def ? ":" + def.toLowerCase() : ""}`; // chave antiga: mantém o histórico
    if (out.has(key)) continue;
    if (!isSku(d.id) && skus.some((t) => t.d.id.startsWith(d.id))) { store.dropKeys.push(key); continue; }
    const a = isSku(d.id) ? cache[d.id] : null;
    const base = decodeHtml(d.name);
    out.set(key, {
      key,
      brand: d.brand || store.brand,
      name: a ? sfccName(base, a.color || a.size ? a : { color: def }, link) : base + (def ? ` — ${def}` : ""),
      url: a || !def ? link : `${link}${link.includes("?") ? "&" : "?"}dwvar_${d.id}_color=${encodeURIComponent(def)}`,
      image: d.image ? decodeHtml(d.image) : null,
      price,
      listPrice: num(d.listPrice) > price ? num(d.listPrice) : null,
      available: d.productOutOfStock !== true,
      ...(a ? { variant: d.id, color: a.color } : {}),
    });
  }
  if (out.size === 0) throw new Error("nenhum produto lido");
  // o site não diz o que difere (ex.: dois Woks sem tamanho): o código da peça entra no nome
  const byName = {};
  for (const r of out.values()) (byName[r.name] ||= []).push(r);
  for (const rs of Object.values(byName)) if (rs.length > 1) for (const r of rs) if (r.variant) r.name += ` (cód. ${r.variant})`;

  // A vitrine só mostra a cor padrão. Para as cores anotadas (ex.: Thyme), busca a cor
  // no site e pergunta o preço daquela cor produto por produto (1x por hora: são muitas consultas).
  for (const color of store.runColors ? store.colors || [] : []) {
    try {
      const { body } = await get(`${store.base}/search?q=${encodeURIComponent(color)}&sz=500`);
      const pids = [...new Set([...body.matchAll(/data-impressiondata="([^"]+)"/g)]
        .map((m) => { try { return JSON.parse(decodeHtml(m[1])).id; } catch { return null; } })
        .filter(Boolean))];
      const c = color.toLowerCase();
      const row = (p, key) => {
        const a = sfccAttrs(p);
        const price = p.price?.sales?.value;
        if (!a || !price || a.color.toLowerCase() !== c) return null;
        const list = p.price?.list?.value;
        return {
          key, brand: store.brand, name: sfccName(decodeHtml(p.productName), a),
          url: store.base + p.selectedProductUrl.replace(/&quantity=1$/, ""),
          image: p.images?.large?.[0]?.url, price, listPrice: list > price ? list : null,
          available: p.available !== false, variant: p.id, color: a.color,
        };
      };
      const groups = await pool(pids, 3, async (pid) => {
        const { body: j } = await get(
          `${store.variation}?pid=${pid}&dwvar_${pid}_color=${encodeURIComponent(color)}&quantity=1`, { json: true, tries: 2 });
        const p = j.product;
        if (!p || sfccAttrs(p)?.color?.toLowerCase() !== c) return null; // não tem essa cor
        // Preço único: é a peça. Preço "de ... até" (vários tamanhos): o menor seria só o "a partir de",
        // então pergunta cada tamanho separado.
        if (p.price?.type !== "range") return [row(p, `${store.id}:${pid}:${c}`)];
        store.dropKeys.push(`${store.id}:${pid}:${c}`); // o antigo, com preço "a partir de"
        const sizes = (p.variationAttributes || []).find((x) => x.id === "size")?.values?.filter((v) => v.selectable && v.url) || [];
        const out2 = [];
        for (const v of sizes) {
          try {
            const { body: k } = await get(v.url, { json: true, tries: 2 });
            if (k.product?.price?.type !== "range") out2.push(row(k.product, `${store.id}:${k.product.id}:${c}`));
          } catch {}
          await sleep(400);
        }
        return out2;
      });
      const rows = groups.flat().filter(Boolean)
        // a mesma peça já veio da vitrine com o nome certo: não repete
        .filter((r) => ![...out.values()].some((o) => o.variant === r.variant && o.color?.toLowerCase() === c));
      for (const r of rows) out.set(r.key, r);
      console.log(`  ${store.name}: ${rows.length} peças na cor ${color}`);
    } catch (e) {
      console.log(`  ${store.name}: falha ao buscar cor ${color}: ${e.message}`);
    }
  }
  return [...out.values()];
}

async function readMagazord(store) {
  const { body: xml } = await get(store.sitemap);
  const urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim());
  const rows = await pool(urls, 4, async (url) => {
    const { body } = await get(url, { tries: 2 });
    for (const node of ldJson(body)) {
      const p = findProduct(node);
      if (p) return { key: `${store.id}:${url.split("/").pop()}`, brand: store.brand, url, listPrice: null, ...p };
    }
    return null;
  });
  const out = rows.filter(Boolean);
  if (out.length === 0) throw new Error("nenhum produto lido");
  return out;
}

async function readWake(store) {
  const parse = (html) => {
    for (const node of ldJson(html)) {
      if (node["@type"] === "ItemList") return { total: parseInt(node.numberOfItems, 10) || 0, items: node.itemListElement || [] };
    }
    return { total: 0, items: [] };
  };
  const per = 100;
  const first = parse((await get(`${store.search}&tamanho=${per}&pagina=1`)).body);
  const nPages = Math.ceil(first.total / per);
  const rest = await pool(
    Array.from({ length: Math.max(0, nPages - 1) }, (_, i) => i + 2),
    3,
    async (n) => parse((await get(`${store.search}&tamanho=${per}&pagina=${n}`)).body).items
  );
  const out = new Map();
  for (const p of [first.items, ...rest].flat().filter(Boolean)) {
    const price = num(p.offers?.price);
    if (!price || !p.url) continue;
    // loja multimarcas: a busca pode trazer outras marcas; só entra o que tem a marca no nome
    if (store.multi && !brandKey(p.name).includes(brandKey(store.brand))) continue;
    const key = `${store.id}:${p.url.split("/").pop()}`;
    out.set(key, { key, brand: store.brand, name: p.name, url: p.url, image: p.image, price, listPrice: null, available: true });
  }
  if (out.size === 0) throw new Error("nenhum produto lido");
  return [...out.values()];
}

const isOurBrand = (text) => {
  const t = brandKey(text);
  return BRANDS.find((b) => t.includes(brandKey(b)));
};

// Lojas Shopify (Lets Eat It): o catálogo inteiro sai em /products.json
async function readShopify(store) {
  const out = new Map();
  for (let page = 1; page <= 40; page++) {
    const { body } = await get(`${store.host}/products.json?limit=250&page=${page}`, { json: true });
    const list = body.products || [];
    if (!list.length) break;
    for (const p of list) {
      const brand = store.brand || isOurBrand(p.vendor) || isOurBrand(p.title);
      if (!brand || TOY_RX.test(p.title)) continue;
      for (const v of p.variants || []) {
        const price = num(v.price);
        if (!price || !v.available) continue;
        const key = `${store.id}:${v.id}`;
        out.set(key, {
          key,
          brand,
          name: p.title + (v.title && v.title !== "Default Title" ? ` — ${v.title}` : ""),
          url: `${store.host}/products/${p.handle}${p.variants.length > 1 ? `?variant=${v.id}` : ""}`,
          image: p.images?.[0]?.src,
          price,
          listPrice: num(v.compare_at_price) > price ? num(v.compare_at_price) : null,
          available: true,
        });
      }
    }
    await sleep(500);
  }
  return [...out.values()];
}

// Lojas Tray (Casa Amelya): API pública /web_api; acha as nossas marcas na lista da loja e lê marca por marca
async function readTray(store) {
  const marcas = [];
  for (let page = 1; page <= 10; page++) {
    const { body } = await get(`${store.host}/web_api/brands?limit=50&page=${page}`, { json: true });
    for (const { Brand: b } of body.Brands || []) {
      const brand = isOurBrand(b.brand);
      if (brand) marcas.push({ id: b.id, brand });
    }
    if (!body.paging || page * 50 >= body.paging.total) break;
  }
  if (!marcas.length) throw new Error("nenhuma das nossas marcas na loja");
  const out = new Map();
  for (const { id, brand } of marcas) {
    const spec = BRAND_SPEC[brand] || {};
    const keep = spec.keep && (typeof spec.keep === "function" ? spec.keep : (n) => spec.keep.test(n));
    for (let page = 1; page <= 60; page++) {
      const { body } = await get(`${store.host}/web_api/products?brand_id=${id}&available=1&limit=50&page=${page}`, { json: true });
      for (const { Product: p } of body.Products || []) {
        if (p.available !== "1" || p.available_for_purchase === "0" || TOY_RX.test(p.name) || (keep && !keep(p.name))) continue;
        const cheio = num(p.price), promo = num(p.promotional_price);
        const price = promo && cheio && promo < cheio ? promo : cheio;
        if (!price) continue;
        const pix = Math.min(...(p.payment_option_details || []).filter((x) => x.type === "pix").map((x) => num(x.value) || Infinity));
        const key = `${store.id}:${p.id}`;
        out.set(key, {
          key,
          brand,
          // tira o "| Le Creuset" do fim do nome (a marca já aparece no alerta)
          name: p.name.replace(/\s*\|\s*[^|]+$/, (m) => (brandKey(m).includes(brandKey(brand)) ? "" : m)),
          url: p.url?.https || `${store.host}/${p.slug}`,
          image: p.ProductImage?.[0]?.https,
          price,
          listPrice: cheio > price ? cheio : null,
          pix: pix > 0 && pix < price ? pix : null,
          available: true,
        });
      }
      if (!body.paging || page * 50 >= body.paging.total) break;
      await sleep(300);
    }
  }
  return [...out.values()];
}

// Lojas WooCommerce (Cook Store): API pública da loja, marca por marca
async function readWoo(store) {
  const out = new Map();
  for (const b of store.brands || BRANDS) {
    for (let page = 1; page <= 30; page++) {
      const { body } = await get(
        `${store.host}/wp-json/wc/store/v1/products?search=${encodeURIComponent(b)}&per_page=100&page=${page}`,
        { json: true }
      );
      if (!Array.isArray(body) || !body.length) break;
      for (const p of body) {
        if (isOurBrand(p.name) !== b || !p.is_in_stock) continue;
        const div = 10 ** (p.prices?.currency_minor_unit ?? 2);
        const price = num(p.prices?.price) / div;
        const regular = num(p.prices?.regular_price) / div;
        if (!price) continue;
        const key = `${store.id}:${p.id}`;
        out.set(key, {
          key,
          brand: b,
          name: decodeHtml(p.name),
          url: p.permalink,
          image: p.images?.[0]?.src,
          price,
          listPrice: regular > price ? regular : null,
          available: true,
        });
      }
      if (body.length < 100) break;
      await sleep(500);
    }
  }
  return [...out.values()];
}

// Lazer Shop (plataforma MKX): uma página por marca (/wusthof/, /peugeot/...), 24 itens por página
async function readLazer(store) {
  const slug = (b) => b.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const out = new Map();
  await pool(store.brands || BRANDS, 2, async (brand) => {
    for (let page = 1; page <= 30; page++) {
      let html;
      try {
        html = (await get(`${store.host}/${slug(brand)}/${page > 1 ? `pagina-${page}/` : ""}`, { tries: 2 })).body;
      } catch {
        return; // marca não existe nessa loja
      }
      const blocks = html.split('class="product-thumb product-thumb').slice(1);
      let fresh = 0;
      for (const b of blocks) {
        const id = (b.match(/productIds\[\]" value="(\d+)"/) || [])[1];
        const price = num((b.match(/productPrices\[\]" value="([\d.,]+)"/) || [])[1]);
        const a = b.match(/<a href="([^"]+)" title="([^"]+)"/);
        if (!id || !price || !a) continue;
        const name = decodeHtml(a[2]);
        if (!brandKey(name).includes(brandKey(brand)) && !brandKey((b.match(/productManufacturers\[\]" value="([^"]*)"/) || [])[1]).includes(brandKey(brand))) continue;
        const key = `${store.id}:${id}`;
        if (!out.has(key)) fresh++;
        const pixPct = parseInt((b.match(/-(\d{1,2})%\s*<\/span>\s*<strong[^>]*>\s*à vista no PIX/i) || [])[1] || "0", 10);
        out.set(key, {
          key, brand, name, url: a[1],
          image: (b.match(/data-original="([^"]+)"/) || [])[1],
          price, listPrice: null,
          pix: pixPct ? Math.round(price * (100 - pixPct)) / 100 : null,
          available: !/esgotad|indispon[ií]vel|avise-me/i.test(b.slice(0, 4000)),
        });
      }
      if (!fresh || !html.includes(`pagina-${page + 1}/`)) return;
    }
  });
  if (out.size === 0) throw new Error("nenhum produto lido");
  return [...out.values()];
}

// Lojas de eletro (VTEX): só os produtos dos WATCHES (ex.: TVs Samsung 55")
async function readVtexWatch(store) {
  const out = new Map();
  for (const w of WATCHES) {
    const rows = await readVtex({ ...store, ft: w.query, keepRx: w.match, cap: 250 });
    for (const r of rows) if (r.price >= (w.minPrice || 0)) out.set(r.key, r);
  }
  return [...out.values()];
}

// Kabum: a busca traz os produtos com preço, preço no Pix e estoque
async function readKabum(store) {
  const out = new Map();
  for (const w of WATCHES.filter((x) => x.kabum)) {
    for (let page = 1; page <= 3; page++) {
      const { body } = await get(`https://www.kabum.com.br/busca/${w.kabum}?page_number=${page}&page_size=100`);
      const m = body.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
      if (!m) break;
      let data = JSON.parse(m[1]).props?.pageProps?.data;
      if (typeof data === "string") data = JSON.parse(data);
      const list = data?.catalogServer?.data || [];
      let fresh = 0;
      for (const p of list) {
        if (!w.match(p.name) || !p.available || !(p.price > 0) || p.price < (w.minPrice || 0)) continue;
        const key = `${store.id}:${p.code}`;
        if (!out.has(key)) fresh++;
        out.set(key, {
          key, brand: p.manufacturer?.name || "Samsung", name: p.name,
          url: `https://www.kabum.com.br/produto/${p.code}/${p.friendlyName}`,
          image: p.image || p.thumbnail, price: p.price,
          listPrice: p.oldPrice > p.price ? p.oldPrice : null,
          pix: p.priceWithDiscount > 0 && p.priceWithDiscount < p.price ? p.priceWithDiscount : null,
          available: true, seller: p.sellerName && !/kabum/i.test(p.sellerName) ? p.sellerName : null,
        });
      }
      if (!fresh || list.length < 50) break;
    }
  }
  return [...out.values()];
}

// Links avulsos do products.csv (qualquer loja que publique o preço no padrão schema.org)
async function readExtras() {
  if (!fs.existsSync(EXTRA_CSV)) return [];
  const lines = fs.readFileSync(EXTRA_CSV, "utf8").split(/\r?\n/).slice(1);
  const rows = lines
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => {
      const [id, name, brand, url, target] = l.split(",").map((s) => (s || "").trim());
      return { id, name, brand, url, target: num(target) };
    })
    .filter((r) => r.id && /^https?:\/\//.test(r.url));
  const out = await pool(rows, 2, async (r) => {
    const { body } = await get(r.url, { tries: 2 });
    for (const node of ldJson(body)) {
      const p = findProduct(node);
      if (p) return { ...p, key: `extra:${r.id}`, brand: r.brand, name: r.name || p.name, url: r.url, listPrice: null, target: r.target };
    }
    console.log(`  preço não encontrado: ${r.url}`);
    return null;
  });
  return out.filter(Boolean);
}

// ---------- cupons ----------
// Lê a página inicial da loja e pega códigos anunciados em faixas/banners
// (ex.: "10% OFF na 1ª compra com o cupom COOK10") e descontos no Pix.
const NOT_CODES = new Set(["AQUI", "PARA", "DESCONTO", "DESCONTOS", "OFF", "VALIDO", "VÁLIDO", "NOVO", "EXCLUSIVO", "PRIMEIRA", "COMPRA", "FRETE", "GRATIS", "GRÁTIS", "BLACK", "SITE", "LOJA", "APLICADO", "AUTOMATICO"]);

const storeHome = (s) => s.home || s.host || s.base || new URL(s.search || s.sitemap).origin;

async function readCoupons(store) {
  const { body } = await get(storeHome(store), { tries: 2 });
  const text = decodeHtml(
    body.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ")
  ).replace(/\s+/g, " ");
  const codes = new Map();
  for (const m of text.matchAll(/(?:cupom|c[oó]digo)\s*:?\s*["“']?([A-Z][A-Z0-9]{3,19})\b/g)) {
    const code = m[1];
    if (NOT_CODES.has(code) || codes.has(code)) continue;
    // Frase do banner: do "10% OFF..." até o código, mais um "Válido para..." se vier logo depois
    const before = text.slice(Math.max(0, m.index - 90), m.index + m[0].length).split(/\s[|•*]\s?|\*\s|\s-\s/).pop();
    const pct = before.search(/\d+\s*%/);
    let phrase = (pct >= 0 ? before.slice(pct) : before).trim();
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 100).split(/\s[|•*-]\s?|\*/)[0];
    if (/^\s*(v[aá]lido|em |para |nos? |nas? )/i.test(after))
      phrase += after.length >= 99 ? after.replace(/\s+\S*$/, "") + "…" : after;
    codes.set(code, phrase.trim());
  }
  const pixMatch = text.match(/(\d{1,2})\s*%\s*(?:OFF|de desconto)?\s*no\s*Pix/i);
  return { codes: [...codes].map(([code, text]) => ({ code, text })), pix: pixMatch ? `${pixMatch[1]}% de desconto no Pix` : null };
}

const READERS = { tray: readTray, vtex: readVtex, vtexBrands: readVtexBrands, vtexWatch: readVtexWatch, kabum: readKabum, lazer: readLazer, shopify: readShopify, woo: readWoo, sfcc: readSfcc, magazord: readMagazord, wake: readWake };

// ---------- histórico ----------
// state.items[key] = { b, n, u, i, s, h: [[dia, preço], ...] (só quando o preço muda), a: preço do último aviso }

function loadState() {
  try {
    return JSON.parse(zlib.gunzipSync(fs.readFileSync(STATE_FILE)).toString());
  } catch {
    return { items: {}, storeFails: {}, runs: 0 };
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, zlib.gzipSync(JSON.stringify(state)));
}

// Marca com a grafia da lista BRANDS ("LE CREUSET" e "Zwilling J A Henckels" viram "Le Creuset" e "Zwilling")
const canonBrand = (b) => {
  if (!b || /^n[aã]o dispon/i.test(b)) return "";
  const k = brandKey(b);
  return BRANDS.find((x) => k.includes(brandKey(x))) || b;
};

// Marcas tiradas a pedido do usuário (Karsten em 24/11/2026): somem do site mesmo vendidas por outra loja
const REMOVED_BRANDS = /karsten/i;

// Catálogo para o site (docs/): produtos vistos nos últimos 2 dias, com preço e histórico resumido.
// Campos curtos para o arquivo ficar leve no celular.
function exportCatalog(state, nowDay, file) {
  const seen = new Set();
  const items = [];
  for (const r of Object.values(state.items)) {
    if (!r.p || r.d < nowDay - 1) continue;
    if (r.s && !STORES.some((x) => x.id === r.s)) continue; // loja removida (ex.: Oxford)
    if (/garantia estendida|seguro/i.test(r.n) || /seguradora|oxford/i.test(r.b)) continue; // Oxford: "não é premium"
    if (REMOVED_BRANDS.test(r.b || "")) continue;
    const k = `${r.s}|${r.n}|${r.p}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const prices = (r.h || []).map((x) => x[1]);
    const notes = NOTES.filter((n) => n.match({ brand: r.b, name: r.n, url: r.u })).map((n) => n.label);
    const usual = r.h?.length ? usualPrice(r.h, nowDay + 1) : null;
    items.push({
      b: canonBrand(r.b), n: r.n, u: r.u, i: r.i || "", l: r.sn || r.s || "",
      p: r.p, x: r.px || 0, ...(r.pi ? { pi: r.pi } : {}), d: r.lp || 0, a: r.av === false ? 0 : 1,
      m: prices.length ? Math.min(...prices) : r.p, c: prices.length ? Math.max(...prices) : r.p,
      s: r.h?.[0]?.[0] || nowDay, v: r.d,
      h: (r.h || []).slice(-40), // histórico de mudanças [dia, preço] para o gráfico
      q: usual && usual !== r.p ? usual : 0, // preço padrão (30 dias)
      ...(notes.length ? { o: notes } : {}),
      ...(r.at ? { w: r.at, z: r.a } : {}), // último aviso de queda (data e preço)
    });
  }
  const cupons = STORES.filter((s) => state.coupons?.[s.id]?.codes?.length || state.coupons?.[s.id]?.pix).map((s) => ({
    l: s.name, c: state.coupons[s.id].codes.map((k) => k.code), t: state.coupons[s.id].codes.map((k) => k.text.slice(0, 120)),
    x: state.coupons[s.id].pix || "",
  }));
  // promoções: nome/link do registro atual (corrige nomes antigos, ex.: Le Creuset sem tamanho) e sem repetidas
  const pseen = new Set();
  const promos = (state.promos || [])
    .filter((x) => (STORES.some((s) => s.id === x.s) || !x.s) && !REMOVED_BRANDS.test(x.b || ""))
    .map((x) => { const it = x.k && state.items[x.k]; return it?.n ? { ...x, n: it.n, u: it.u || x.u } : x; })
    .filter((x) => { const k = `${x.k || x.u}|${x.p}`; if (pseen.has(k)) return false; pseen.add(k); return true; });
  const voos = exportFlights(state, nowDay);
  fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), items, cupons, promos, voos, voosOn: flightsEnabled() }));
  console.log(`Catálogo do site: ${items.length} produtos, ${promos.length} promoções, ${voos.length} rotas de avião em ${file}`);
}

// Preço "de costume": o preço que ficou mais dias no ar nos últimos 30 dias.
function usualPrice(h, nowDay) {
  const from = nowDay - RULES.usualWindowDays;
  const days = new Map();
  for (let i = 0; i < h.length; i++) {
    const start = Math.max(h[i][0], from);
    const end = i + 1 < h.length ? h[i + 1][0] : nowDay; // até a mudança seguinte (hoje não conta)
    if (end <= start) continue;
    days.set(h[i][1], (days.get(h[i][1]) || 0) + (end - start));
  }
  let best = null, bestDays = 0;
  for (const [p, d] of days) if (d > bestDays || (d === bestDays && p > best)) [best, bestDays] = [p, d];
  return best;
}

function evaluate(state, row, nowDay, todayIso) {
  const rec = (state.items[row.key] ||= { h: [] });
  Object.assign(rec, {
    b: row.brand, n: row.name, u: row.url, i: row.image, s: row.store, sn: row.storeName,
    lp: row.listPrice || null, px: row.pix || null, pi: row.inst || null, p: row.price, av: row.available, d: nowDay,
  });
  const h = rec.h;
  const last = h.length ? h[h.length - 1] : null;
  const isNew = !last;

  if (!row.available) return null; // sem estoque: não registra nem avisa

  const usual = usualPrice(h, nowDay);
  const prevMin = h.length ? Math.min(...h.map((x) => x[1])) : null;
  const historyDays = h.length ? nowDay - h[0][0] : 0;
  const prevPrice = last ? last[1] : null; // guardar ANTES de atualizar o histórico

  if (!last || last[1] !== row.price) {
    if (last && last[0] === nowDay) last[1] = Math.min(last[1], row.price);
    else h.push([nowDay, row.price]);
  }
  // guarda só ~120 dias de mudanças
  while (h.length > 2 && h[1][0] < nowDay - 120) h.shift();

  if (isNew) return null; // primeira vez que vemos: vira a base
  if (row.price < minPriceFor(row.brand) && !row.target) return null;

  // Voltou ao preço de costume: libera novos avisos
  if (rec.a && usual && row.price >= usual * 0.97) delete rec.a;

  const reasons = [];
  let drop = usual ? ((usual - row.price) / usual) * 100 : 0;
  if (usual && drop >= RULES.dropVsUsual) reasons.push(`${drop.toFixed(0)}% abaixo do preço de costume`);
  const dropLast = prevPrice ? ((prevPrice - row.price) / prevPrice) * 100 : 0;
  if (dropLast >= RULES.dropVsLast) {
    reasons.push(`caiu ${dropLast.toFixed(0)}% desde a última consulta (era ${brl(prevPrice)})`);
    drop = Math.max(drop, dropLast);
  }
  if (prevMin && historyDays >= RULES.minHistoryDays && row.price <= prevMin * (1 - RULES.newLowMargin / 100))
    reasons.push("menor preço já visto");
  if (row.target && row.price <= row.target) reasons.push("atingiu seu preço-alvo");
  if (!reasons.length) return null;
  // lojas com piso próprio (ex.: Altenburg = só 50% ou mais)
  const storeMin = STORES.find((s) => s.id === row.store)?.minDrop;
  if (storeMin && drop < storeMin && !(row.target && row.price <= row.target)) return null;
  if (rec.a && row.price > rec.a * (1 - RULES.realertStep / 100)) return null; // já avisado
  const bug = drop >= RULES.bugDrop;

  rec.a = row.price;
  rec.at = todayIso;
  const notes = NOTES.filter((n) => n.match(row)).map((n) => n.label);
  const prices = h.map((x) => x[1]);
  const stats = { since: h[0][0], min: Math.min(...prices), max: Math.max(...prices), changes: h.length - 1 };
  return { ...row, usual, prevMin, prevPrice, drop, bug, reasons, notes, stats };
}

// ---------- Telegram ----------
const brl = (v) => v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function tg(method, payload) {
  if (DRY_RUN) {
    console.log(`\n[Telegram ${method}]\n${payload.caption || payload.text}\n`);
    return;
  }
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: CHAT_ID, parse_mode: "HTML", ...payload }),
  });
  const data = await r.json();
  if (!data.ok) throw new Error(`Telegram: ${data.description}`);
  await sleep(1200); // respeita o limite de mensagens do Telegram
}

// Emoji pelo tipo de produto (deixa a mensagem fácil de bater o olho)
function productEmoji(name) {
  const n = (name || "").toLowerCase();
  const map = [
    [/panela|cocotte|caçarola|cacarola|frigideira|skillet|wok|stockpot|chaleira/, "🍲"],
    [/faca|cutelo|santoku|chaira|tesoura|bloco de facas/, "🔪"],
    [/taça|taca|copo|decanter|jarra/, "🍷"],
    [/moedor|saleiro|pimenta/, "🧂"],
    [/caneca|xícara|xicara|cafeteira|espresso|café|cafe/, "☕"],
    [/prato|travessa|bowl|tigela|ramekin|molheira|manteigueira|jogo de jantar|louça|louca/, "🍽️"],
    [/batedeira|liquidificador|processador|mixer|fritadeira|air ?fryer|torradeira|forno|panela de arroz|sorveteira/, "⚙️"],
    [/\btv\b|televis/, "📺"],
    [/aspirador|secador|modelador/, "🌀"],
    [/lençol|lencol|jogo de cama|edredom|colcha|fronha|travesseiro|duvet|cobre.?leito|manta/, "🛏️"],
    [/toalha de (banho|rosto|piso)|toalha banh|roupão|roupao|tapete de banho/, "🛁"],
    [/toalha de mesa|guardanapo|jogo americano|caminho de mesa/, "🍴"],
  ];
  return (map.find(([rx]) => rx.test(n)) || [null, "🏠"])[1];
}

const ddmm = (day) => new Date(day * 86400000).toISOString().slice(5, 10).split("-").reverse().join("/");

// Pix: preço exato da loja; senão o desconto anunciado no site; senão o mesmo do cartão
function pixLine(price, pix, announced) {
  if (pix && pix < price) return `💠 <b>No Pix: ${brl(pix)}</b> (−${Math.round(((price - pix) / price) * 100)}%)`;
  const pc = parseInt((String(announced || "").match(/(\d{1,2})\s*%/) || [])[1] || "0", 10);
  if (pc) return `💠 <b>No Pix: ${brl(Math.round(price * (100 - pc)) / 100)}</b> (calculado pelo desconto de ${pc}% anunciado)`;
  return `💠 No Pix: ${brl(price)} (mesmo preço, a loja não anuncia desconto)`;
}

// Tom: fatos com emojis para leitura rápida. Nada de "imperdível".
function alertText(a) {
  const pct = (from) => (from > a.price ? ` (−${(((from - a.price) / from) * 100).toFixed(0)}%)` : "");
  const title = a.title
    ? `${a.title}${a.brand ? ` · ${esc(a.brand)}` : ""}</b>`
    : a.test ? `🧪 <b>Exemplo de alerta (teste) · ${esc(a.brand)}</b>`
    : a.bug ? `⚠️ <b>BUG · ${esc(a.brand)}</b>`
    : `📉 <b>Baixou o preço · ${esc(a.brand)}</b>`;
  const lines = [title, `${productEmoji(a.name)} ${esc(a.name)}`];
  if (a.bug) lines.push(`BUG: queda de ${Math.round(a.drop)}% parece erro de preço da loja. Pode ser cancelado.`);
  if (a.notes.length) lines.push(esc(a.notes.join(" · ")));
  const c = a.coupons;
  if (a.variants?.length > 1) {
    lines.push("", `📏 <b>${a.variantsTitle} em promoção (${a.variants.length}):</b>`);
    for (const v of a.variants) {
      const off = v.prev > v.price ? ` (−${Math.round(((v.prev - v.price) / v.prev) * 100)}%)` : "";
      lines.push(`• ${esc(v.label)}: <b>${brl(v.price)}</b>${off}${v.pix && v.pix < v.price ? ` · Pix ${brl(v.pix)}` : ""}`);
    }
    lines.push("", `Abaixo, os detalhes do mais barato (${esc(a.variants[0].label)}):`);
  }
  lines.push("", `💳 <b>No cartão: ${brl(a.price)}</b>${a.inst ? ` (até ${a.inst[0]}x de ${brl(a.inst[1])} sem juros)` : ""}`);
  lines.push(pixLine(a.price, a.pix, c?.pix));
  if (a.prevPrice) lines.push(`⏪ Antes: ${brl(a.prevPrice)}${a.prevPrice === a.price ? " (sem mudança)" : pct(a.prevPrice)}`);
  if (a.usual) lines.push(`📊 Preço padrão (30 dias): ${brl(a.usual)}${pct(a.usual)}`);
  if (a.prevMin) lines.push(`🏷️ Menor preço antes deste: ${brl(a.prevMin)}`);
  if (a.stats) lines.push(`🗓️ Desde ${ddmm(a.stats.since)}: menor ${brl(a.stats.min)} · maior ${brl(a.stats.max)}`);
  if (a.listPrice && a.listPrice > a.price) lines.push(`🧾 "De" da loja: ${brl(a.listPrice)}${pct(a.listPrice)}`);
  if (a.stats?.changes) lines.push(`🔁 Mudanças de preço registradas: ${a.stats.changes}`);
  if (a.reasons?.length) lines.push(`✅ Por quê: ${esc(a.reasons.join("; "))}`);
  lines.push(`🏪 Loja: ${esc(a.storeName)}`);
  for (const k of c?.codes || []) lines.push(`🎟️ Cupom: <code>${esc(k.code)}</code> (${esc(k.text.slice(0, 90))})`);
  lines.push("", `🔗 Link: ${esc(a.url)}`);
  return lines.join("\n");
}

// Tamanhos/variações do mesmo produto na mesma loja (King, Queen, 20 cm, 24 cm...) viram um alerta só.
const SIZE_RX = /\b(super\s*king|king|queen|casal|solteir[aã]o|solteiro|vi[uú]va|berço|beb[eê]|infantil|juvenil|padr[aã]o|[ÚU]nico)\b|\b\d+(?:[.,]\d+)?\s*(?:x\s*\d+(?:[.,]\d+)?\s*){0,2}(?:cm|mm|m|ml|l|litros?)\b|\b\d+\s*x\s*\d+(?:\s*x\s*\d+)?\b/gi;
const baseName = (name) => (name || "").split(" — ")[0];
const sizeKey = (name) => brandKey(baseName(name).replace(SIZE_RX, " "));
function variantLabel(name, base) {
  const suffix = (name || "").split(" — ").slice(1).join(" — ").trim();
  if (suffix) return suffix;
  const sizes = (baseName(name).match(SIZE_RX) || []).map((s) => s.trim());
  return sizes.join(" ") || baseName(name) || base;
}
function groupVariants(alerts) {
  const groups = new Map();
  for (const a of alerts) {
    const k = `${a.store}|${sizeKey(a.name)}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(a);
  }
  return [...groups.values()].map((list) => {
    if (list.length === 1) return list[0];
    // principal = o mais barato (preço de cartão); a lista mostra todos
    const main = [...list].sort((x, y) => x.price - y.price)[0];
    const names = list.map((x) => baseName(x.name));
    const sameBase = names.every((n) => n === names[0]);
    const isSize = new RegExp(SIZE_RX.source, "i");
    const onlySizes = list.every((x) => isSize.test(variantLabel(x.name, "")));
    return {
      ...main,
      name: sameBase ? names[0] : baseName(main.name).replace(SIZE_RX, " ").replace(/\s{2,}/g, " ").trim(),
      notes: [...new Set(list.flatMap((x) => x.notes))],
      bug: list.some((x) => x.bug),
      variantsTitle: onlySizes ? "Tamanhos" : "Opções",
      variants: [...list].sort((x, y) => x.price - y.price).map((x) => ({
        label: variantLabel(x.name, x.name), price: x.price, pix: x.pix, drop: x.drop, prev: x.prevPrice,
      })),
    };
  });
}

async function sendAlert(a) {
  const text = alertText(a);
  const image = /^https?:\/\//i.test(a.image || "") ? a.image : "";
  // legenda de foto no Telegram vai até 1024 caracteres (sem contar as tags)
  const visible = text.replace(/<[^>]+>/g, "").replace(/&(amp|lt|gt);/g, "x").length;
  if (image && visible <= 1024) {
    try {
      return await tg("sendPhoto", { photo: image, caption: text });
    } catch (e) {
      console.log(`  foto falhou (${e.message}), mandando a imagem como prévia`);
    }
  }
  // texto longo (ou foto recusada): a imagem vai como prévia grande em cima do texto
  await tg("sendMessage", {
    text,
    link_preview_options: image
      ? { url: image, prefer_large_media: true, show_above_text: true }
      : { url: a.url, prefer_large_media: true, show_above_text: true },
  });
}

// Guarda cada promoção (o mesmo conteúdo do alerta) para a aba Promoções do site
function logPromos(state, alerts) {
  const keepFrom = Date.now() - RULES.promosKeepDays * 86400000;
  state.promos = (state.promos || []).filter((x) => Date.parse(x.t) >= keepFrom);
  const now = new Date().toISOString();
  for (const a of alerts) {
    state.promos.unshift({
      t: now, k: a.key, s: a.store, b: canonBrand(a.brand), n: a.name, u: a.url, i: a.image || "", l: a.storeName,
      p: a.price, x: a.pix || 0, ...(a.inst ? { pi: a.inst } : {}), d: a.listPrice || 0, e: a.prevPrice || 0, q: a.usual || 0, r: a.prevMin || 0,
      m: a.stats?.min || 0, c: a.stats?.max || 0, f: a.stats?.since || 0, g: a.stats?.changes || 0,
      y: a.reasons, o: a.notes, pc: Math.round(a.drop || 0), ...(a.bug ? { bug: 1 } : {}),
      cp: (a.coupons?.codes || []).map((k) => ({ c: k.code, t: k.text.slice(0, 120) })), cx: a.coupons?.pix || "",
    });
  }
  state.promos = state.promos.slice(0, 400);
}

// ---------- principal ----------
async function main() {
  if (TEST_ONLY) {
    // Teste: manda um alerta de exemplo com um produto real (a TV Samsung 55" mais barata agora)
    const sources = STORES.filter((s) => s.type === "vtexWatch" || s.type === "kabum");
    const all = [];
    for (const s of sources) {
      try {
        for (const r of await READERS[s.type](s)) {
          r.storeName = r.seller && !/americanas/i.test(r.seller) && brandKey(r.seller) !== brandKey(s.name) ? `${s.name} (vendido por ${r.seller})` : s.name;
          all.push(r);
        }
      } catch (e) {
        console.log(`teste: falha em ${s.name}: ${e.message}`);
      }
    }
    const p = all.filter((r) => r.available).sort((a, b) => (a.pix || a.price) - (b.pix || b.price))[0];
    const lc = { storeName: p?.storeName };
    const coupons = null;
    await tg("sendMessage", {
      text: "🧪 <b>Teste do Casa Premium</b>\nA mensagem abaixo é só um exemplo de como chega um alerta. O preço é real, de agora, mas <b>não houve queda</b>.",
    });
    if (p) {
      // usa o histórico real do bot para esse produto, se houver; senão, só o preço de hoje
      const h = loadState().items[p.key]?.h?.length ? loadState().items[p.key].h : [[dayNum(today()), p.price]];
      const prices = h.map((x) => x[1]);
      await sendAlert({
        ...p, storeName: lc.storeName, coupons, notes: NOTES.filter((n) => n.match(p)).map((n) => n.label), drop: 0,
        prevPrice: h.length > 1 ? h[h.length - 2][1] : h[0][1],
        usual: usualPrice(h, dayNum(today()) + 1),
        prevMin: Math.min(...prices),
        stats: { since: h[0][0], min: Math.min(...prices), max: Math.max(...prices), changes: h.length - 1 },
        test: true, reasons: ["exemplo de teste (sem queda real)"],
      });
    }
    console.log(`Teste enviado${p ? ` com ${p.name} a ${brl(p.price)}` : ""}.`);
    return;
  }
  if (DRY_RUN) console.log("Modo simulação: nada será enviado ao Telegram.");

  const state = loadState();
  const firstRun = Object.keys(state.items).length === 0;
  const todayIso = today();
  const nowDay = dayNum(todayIso);
  const alerts = [];
  const summary = [];
  const broken = [];

  state.lastRead ||= {};
  state.coupons ||= {};
  const due = (key, everyMin) => ONLY.length || !state.lastRead[key] || Date.now() - state.lastRead[key] >= everyMin * 60000 - 120000;
  const newCoupons = [];

  const stores = (ONLY.length ? STORES.filter((s) => ONLY.includes(s.id)) : STORES).filter((s) => !SKIP.includes(s.id));
  for (const store of stores) {
    // Cupons no site da loja (1x por hora)
    if (due(`cupom:${store.id}`, RULES.couponsEveryMin)) {
      try {
        const c = await readCoupons(store);
        const before = state.coupons[store.id];
        if (before) for (const k of c.codes) if (!before.codes.some((o) => o.code === k.code)) newCoupons.push({ store: store.name, ...k });
        state.coupons[store.id] = c;
        state.lastRead[`cupom:${store.id}`] = Date.now();
        if (c.codes.length || c.pix) console.log(`  cupons ${store.name}: ${c.codes.map((k) => k.code).join(", ") || "-"} ${c.pix || ""}`);
      } catch (e) {
        console.log(`  cupons ${store.name}: falha (${e.message})`);
      }
    }

    // Lojas lentas e as cores anotadas da Le Creuset: 1x por hora
    if (store.heavy && !due(store.id, RULES.heavyEveryMin)) continue;
    if (store.everyMin && !due(store.id, store.everyMin)) continue;
    store.runColors = due(`${store.id}:cores`, RULES.heavyEveryMin);

    const t0 = Date.now();
    try {
      if (store.type === "sfcc") store.attrCache = (state.attrCache ||= {})[store.id] ||= {};
      const rows = await READERS[store.type](store);
      // registros repetidos/errados que o leitor mandou tirar (ex.: "produto pai" da Le Creuset)
      for (const k of store.dropKeys || []) {
        delete state.items[k];
        state.promos = (state.promos || []).filter((x) => x.k !== k);
      }
      state.lastRead[store.id] = Date.now();
      if (store.runColors) state.lastRead[`${store.id}:cores`] = Date.now();
      for (const row of rows) {
        row.store = store.id;
        row.storeName = row.seller && brandKey(row.seller) !== brandKey(store.name) && !/americanas/i.test(row.seller)
          ? `${store.name} (vendido por ${row.seller})` : store.name;
        const a = evaluate(state, row, nowDay, todayIso);
        if (a) alerts.push(a);
      }
      state.storeFails[store.id] = 0;
      summary.push(`${store.name}: ${rows.length}`);
      console.log(`OK ${store.name}: ${rows.length} produtos em ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    } catch (e) {
      const n = (state.storeFails[store.id] || 0) + 1;
      state.storeFails[store.id] = n;
      console.log(`ERRO ${store.name} (${n}ª seguida): ${e.message}`);
      if (n === 3) broken.push(store.name); // avisa uma vez, na 3ª falha seguida
    }
  }

  if (!ONLY.length) {
    try {
      const extras = await readExtras();
      for (const row of extras) {
        row.storeName = new URL(row.url).hostname.replace(/^www\./, "");
        const a = evaluate(state, row, nowDay, todayIso);
        if (a) alerts.push(a);
      }
      if (extras.length) summary.push(`Links avulsos: ${extras.length}`);
    } catch (e) {
      console.log(`ERRO links avulsos: ${e.message}`);
    }
  }

  // Passagens aéreas (1x por hora; só com a chave da Travelpayouts)
  let flightAlerts = [];
  if (flightsEnabled() && (ONLY.length ? ONLY.includes("voos") : due("voos", FLIGHT_RULES.everyMin))) {
    try {
      const t0 = Date.now();
      const r = await checkFlights({ state, nowDay, todayIso, usualPrice });
      flightAlerts = r.alerts;
      state.lastRead.voos = Date.now();
      state.storeFails.voos = 0;
      console.log(`OK Passagens: ${r.read} rotas em ${((Date.now() - t0) / 1000).toFixed(0)}s, ${flightAlerts.length} avisos`);
    } catch (e) {
      const n = (state.storeFails.voos || 0) + 1;
      state.storeFails.voos = n;
      console.log(`ERRO Passagens (${n}ª seguida): ${e.message}`);
      if (n === 3) broken.push("Passagens aéreas (Travelpayouts)");
    }
  }

  // Promoções de passagem dos blogs Melhores Destinos e Passagens Imperdíveis (a cada 15 min)
  let blogDeals = [];
  if (ONLY.length ? ONLY.includes("blogs") : due("blogs", DEAL_RULES.everyMin)) {
    try {
      const r = await checkDeals({ state, nowDay });
      blogDeals = r.deals;
      state.lastRead.blogs = Date.now();
      console.log(`OK Blogs de passagem: ${r.read} posts lidos, ${blogDeals.length} promoções novas${r.errors.length ? ` (falhas: ${r.errors.join("; ")})` : ""}`);
    } catch (e) {
      console.log(`ERRO Blogs de passagem: ${e.message}`);
    }
  }

  for (const a of alerts) a.coupons = state.coupons[a.store];
  logPromos(state, alerts);
  state.runs = (state.runs || 0) + 1;
  saveState(state); // salva antes de enviar: se o Telegram falhar, não repete avisos em massa
  if (process.env.CATALOG_FILE) {
    try {
      exportCatalog(state, nowDay, process.env.CATALOG_FILE);
    } catch (e) {
      console.log(`ERRO catálogo do site: ${e.message}`);
    }
  }

  if (firstRun && !ONLY.length) {
    await tg("sendMessage", {
      text:
        `✅ <b>Casa Premium ligado</b>\n\nAgora monitorando:\n${esc(summary.join("\n"))}\n\n` +
        `Os preços de hoje viram a base. Daqui pra frente eu aviso quando um preço cair ` +
        `${RULES.dropVsLast}% ou mais de uma consulta para outra, ficar ${RULES.dropVsUsual}% abaixo do preço de costume ` +
        `ou bater o menor preço já visto.` +
        (Object.keys(state.coupons).length
          ? "\n\nCupons anunciados nos sites hoje:\n" +
            STORES.filter((s) => state.coupons[s.id]?.codes.length || state.coupons[s.id]?.pix)
              .map((s) => `• ${esc(s.name)}: ${[...state.coupons[s.id].codes.map((k) => esc(k.code)), esc(state.coupons[s.id].pix || "")].filter(Boolean).join(" · ")}`)
              .join("\n")
          : ""),
    });
  }

  // Cupom novo apareceu no site de uma loja
  if (newCoupons.length && !firstRun) {
    await tg("sendMessage", {
      text: newCoupons
        .map((k) => `Cupom novo no site da <b>${esc(k.store)}</b>: <code>${esc(k.code)}</code>\n${esc(k.text.slice(0, 160))}`)
        .join("\n\n"),
    });
  }

  // anotados (ex.: Thyme) primeiro, depois as maiores quedas
  alerts.sort((x, y) => y.notes.length - x.notes.length || y.drop - x.drop);
  // todas as promoções vão com foto e texto completo; tamanhos do mesmo produto vão juntos (1 alerta)
  for (const a of groupVariants(alerts)) {
    try {
      await sendAlert(a);
    } catch (e) {
      console.log(`Falha ao avisar ${a.key}: ${e.message}`);
    }
  }
  // primeira varredura de passagens: manda o preço de hoje de cada destino (uma vez só)
  if (state.flightsIntro !== "v2" && Object.keys(state.flights || {}).length) { // v2: todos os meses até ago/27 + lua de mel
    const t = flightBaselineText(state, { brl, esc });
    if (t) {
      try { await tg("sendMessage", { text: t }); state.flightsIntro = "v2"; saveState(state); } catch (e) { console.log(`Falha na mensagem inicial de passagens: ${e.message}`); }
    }
  }
  for (const d of blogDeals) {
    const caption = dealCaption(d, { esc });
    try {
      if (d.image) await tg("sendPhoto", { photo: d.image, caption });
      else throw new Error("sem foto");
    } catch {
      try { await tg("sendMessage", { text: caption, link_preview_options: { is_disabled: true } }); } catch (e) { console.log(`Falha ao avisar promoção do blog: ${e.message}`); }
    }
  }
  flightAlerts.sort((x, y) => (y.lm ? 1 : 0) - (x.lm ? 1 : 0) || x.price / (x.usual || x.price) - y.price / (y.usual || y.price));
  for (const a of flightAlerts) {
    try {
      await tg("sendMessage", { text: flightAlertText(state, a, { brl, esc }), link_preview_options: { is_disabled: true } });
    } catch (e) {
      console.log(`Falha ao avisar passagem ${a.key}: ${e.message}`);
    }
  }
  if (broken.length)
    await tg("sendMessage", {
      text: `⚠️ Não consegui ler ${esc(broken.join(", "))} nas últimas 3 consultas. A loja pode ter mudado o site.`,
    });

  console.log(`Fim. Alertas: ${alerts.length}. Produtos no histórico: ${Object.keys(state.items).length}.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
