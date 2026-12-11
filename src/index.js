export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type"
        }
      });
    }

    if (url.pathname === "/api/markets") {
      const country = (url.searchParams.get("country") || "MAR").toUpperCase();
      const payload = await handleMarkets(country);
      return jsonResponse(payload, 200);
    }

    if (url.pathname === "/api/gemini") {
      if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405);
      }
      const apiKey = env.GEMINI_API_KEY;
      if (!apiKey) {
        return jsonResponse({ error: "Missing GEMINI_API_KEY secret" }, 500);
      }

      try {
        const body = await request.json();
        const model = (env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();
        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;

        const upstream = await fetch(geminiUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body)
        });

        const rawText = await upstream.text();
        let data;
        try {
          data = JSON.parse(rawText);
        } catch (_) {
          return jsonResponse({ error: rawText || "Invalid upstream response" }, upstream.status || 502);
        }
        return jsonResponse(data, upstream.status);
      } catch (err) {
        return jsonResponse({ error: err.message || "Gemini proxy error" }, 502);
      }
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("Not found", { status: 404 });
  }
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store"
    }
  });
}

async function fetchJson(url, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "EmpireOS/2.0" }
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFx() {
  const er = await fetchJson("https://open.er-api.com/v6/latest/USD");
  if (er && er.result === "success" && er.rates) {
    const mad = Number(er.rates.MAD);
    const eurRate = Number(er.rates.EUR);
    const egpRate = Number(er.rates.EGP);
    const egpMad = (mad > 0 && egpRate > 0) ? (mad / egpRate).toFixed(4) : "N/A";
    if (mad > 0 && eurRate > 0) {
      return {
        usdMad: mad.toFixed(2),
        eurMad: (mad / eurRate).toFixed(2),
        egpMad,
        source: "Open ER-API",
        updatedAt: er.time_last_update_utc || new Date().toISOString()
      };
    }
  }

  const v4 = await fetchJson("https://api.exchangerate-api.com/v4/latest/USD");
  if (v4 && v4.rates) {
    const mad = Number(v4.rates.MAD);
    const eurRate = Number(v4.rates.EUR);
    const egpRate = Number(v4.rates.EGP);
    const egpMad = (mad > 0 && egpRate > 0) ? (mad / egpRate).toFixed(4) : "N/A";
    if (mad > 0 && eurRate > 0) {
      return {
        usdMad: mad.toFixed(2),
        eurMad: (mad / eurRate).toFixed(2),
        egpMad,
        source: "ExchangeRate-API",
        updatedAt: v4.date || new Date().toISOString()
      };
    }
  }

  return {
    usdMad: "N/A",
    eurMad: "N/A",
    egpMad: "N/A",
    source: "Unavailable",
    updatedAt: new Date().toISOString()
  };
}

async function fetchCrypto() {
  const cc = await fetchJson("https://api.coincap.io/v2/assets?ids=bitcoin,ethereum");
  if (cc && Array.isArray(cc.data) && cc.data.length > 0) {
    const btc = cc.data.find(a => a.id === "bitcoin");
    const eth = cc.data.find(a => a.id === "ethereum");
    if (btc && Number(btc.priceUsd) > 0 && eth && Number(eth.priceUsd) > 0) {
      return {
        btcPrice: Number(btc.priceUsd),
        btcChange24h: Number(btc.changePercent24Hr),
        ethPrice: Number(eth.priceUsd),
        ethChange24h: Number(eth.changePercent24Hr),
        source: "CoinCap"
      };
    }
  }

  const [cpBtc, cpEth] = await Promise.all([
    fetchJson("https://api.coinpaprika.com/v1/tickers/btc-bitcoin"),
    fetchJson("https://api.coinpaprika.com/v1/tickers/eth-ethereum")
  ]);
  const btcUsd = Number(cpBtc?.quotes?.USD?.price);
  const ethUsd = Number(cpEth?.quotes?.USD?.price);
  if (btcUsd > 0 && ethUsd > 0) {
    return {
      btcPrice: btcUsd,
      btcChange24h: Number(cpBtc?.quotes?.USD?.percent_change_24h),
      ethPrice: ethUsd,
      ethChange24h: Number(cpEth?.quotes?.USD?.percent_change_24h),
      source: "CoinPaprika"
    };
  }

  const bn = await fetchJson('https://api.binance.com/api/v3/ticker/24hr?symbols=%5B%22BTCUSDT%22,%22ETHUSDT%22%5D');
  if (Array.isArray(bn) && bn.length > 0) {
    const btc = bn.find(x => x.symbol === "BTCUSDT");
    const eth = bn.find(x => x.symbol === "ETHUSDT");
    if (btc && Number(btc.lastPrice) > 0 && eth && Number(eth.lastPrice) > 0) {
      return {
        btcPrice: Number(btc.lastPrice),
        btcChange24h: Number(btc.priceChangePercent),
        ethPrice: Number(eth.lastPrice),
        ethChange24h: Number(eth.priceChangePercent),
        source: "Binance"
      };
    }
  }

  return {
    btcPrice: null,
    btcChange24h: null,
    ethPrice: null,
    ethChange24h: null,
    source: "Unavailable"
  };
}

function latestWb(arr, maxYear) {
  if (!Array.isArray(arr) || !Array.isArray(arr[1])) return null;
  for (const row of arr[1]) {
    const yr = Number(row?.date);
    if (row && yr <= maxYear && row.value !== null && row.value !== undefined && !Number.isNaN(Number(row.value))) {
      return { year: String(row.date), value: Number(row.value) };
    }
  }
  return null;
}

function latestImf(seriesObj, code, maxYear) {
  const s = seriesObj?.[code];
  if (!s || typeof s !== "object") return null;
  const years = Object.keys(s)
    .filter(y => Number(y) <= maxYear && s[y] !== null && s[y] !== undefined && !Number.isNaN(Number(s[y])))
    .sort((a, b) => Number(b) - Number(a));
  if (!years.length) return null;
  return { year: years[0], value: Number(s[years[0]]) };
}

async function handleMarkets(countryCode) {
  const now = new Date();
  const currentYear = now.getUTCFullYear();

  const [fx, crypto, gdpWb, cpiWb, govDebt, extDebt, gdpUsd, imfGdp, imfCpi] = await Promise.all([
    fetchFx(),
    fetchCrypto(),
    fetchJson(`https://api.worldbank.org/v2/country/${countryCode}/indicator/NY.GDP.MKTP.KD.ZG?format=json&per_page=10`),
    fetchJson(`https://api.worldbank.org/v2/country/${countryCode}/indicator/FP.CPI.TOTL.ZG?format=json&per_page=10`),
    fetchJson(`https://api.worldbank.org/v2/country/${countryCode}/indicator/GC.DOD.TOTL.GD.ZS?format=json&per_page=10`),
    fetchJson(`https://api.worldbank.org/v2/country/${countryCode}/indicator/DT.DOD.DECT.GN.ZS?format=json&per_page=10`),
    fetchJson(`https://api.worldbank.org/v2/country/${countryCode}/indicator/NY.GDP.MKTP.CD?format=json&per_page=10`),
    fetchJson(`https://www.imf.org/external/datamapper/api/v1/NGDP_RPCH/${countryCode}`),
    fetchJson(`https://www.imf.org/external/datamapper/api/v1/PCPIPCH/${countryCode}`)
  ]);

  const wbGrowth = latestWb(gdpWb, currentYear);
  const wbCpi = latestWb(cpiWb, currentYear);
  const wbGov = latestWb(govDebt, currentYear);
  const wbExt = latestWb(extDebt, currentYear);
  const wbGdp = latestWb(gdpUsd, currentYear);
  const imfG = latestImf(imfGdp?.values?.NGDP_RPCH, countryCode, currentYear);
  const imfC = latestImf(imfCpi?.values?.PCPIPCH, countryCode, currentYear);

  const growthPt = imfG || wbGrowth;
  const growthSource = imfG ? "IMF DataMapper" : (wbGrowth ? "World Bank WDI" : "N/A");

  const cpiPt = imfC || wbCpi;
  const cpiSource = imfC ? "IMF DataMapper" : (wbCpi ? "World Bank WDI" : "N/A");

  const debtPt = wbGov || wbExt;
  const debtLabel = wbGov ? "Central Gov Debt / GDP" : (wbExt ? "External Debt / GNI" : "Debt Ratio");

  return {
    serverTimestamp: now.toISOString(),
    serverDateHeader: now.toUTCString(),
    country: countryCode,
    fx,
    crypto,
    macro: {
      gdpGrowth: growthPt ? `${growthPt.value.toFixed(1)}%` : "N/A",
      gdpGrowthYear: growthPt ? growthPt.year : "",
      gdpGrowthSource: growthSource,
      cpiInflation: cpiPt ? `${cpiPt.value.toFixed(1)}%` : "N/A",
      cpiInflationYear: cpiPt ? cpiPt.year : "",
      cpiInflationSource: cpiSource,
      debtRatio: debtPt ? `${debtPt.value.toFixed(1)}%` : "N/A",
      debtRatioYear: debtPt ? debtPt.year : "",
      debtLabel: debtLabel,
      wbGdpValue: wbGdp ? wbGdp.value : null,
      wbGdpYear: wbGdp ? wbGdp.year : ""
    }
  };
}
