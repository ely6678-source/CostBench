export async function onRequestPost({ request, env }) {
  try {
    const body = await request.json();
    const name = (body.name || "").trim();
    const uei = (body.uei || "").trim().toUpperCase();

    if (!name && !uei) {
      return jsonResponse({ error: "Enter a vendor legal name, ticker, or UEI." }, 400);
    }

    const queryTerm = name || uei;

    const [secRes, nonprofitRes, usaRes, samRes] = await Promise.allSettled([
      name ? fetchSecData(name) : Promise.resolve(null),
      name ? fetchNonprofitData(name) : Promise.resolve(null),
      fetchUsaFootprint(queryTerm),
      fetchSamData({ name, uei, apiKey: (env.SAM_API_KEY || "").trim() })
    ]);

    const sec = secRes.status === "fulfilled" ? secRes.value : null;
    const nonprofit = nonprofitRes.status === "fulfilled" ? nonprofitRes.value : null;
    const usa = usaRes.status === "fulfilled"
      ? usaRes.value
      : { blocked: true, error: usaRes.reason?.message || "USAspending error" };
    const sam = samRes.status === "fulfilled" ? samRes.value : { configured: Boolean(env.SAM_API_KEY), error: samRes.reason?.message };

    let entityType = "private";
    if (sec) entityType = "public";
    else if (nonprofit) entityType = "nonprofit";

    return jsonResponse({
      query: { name, uei },
      entityType,
      sec,
      nonprofit: entityType === "nonprofit" ? nonprofit : null,
      usaspending: usa,
      sam,
      fetched_at: new Date().toISOString()
    });
  } catch (err) {
    return jsonResponse({ error: "Vendor financial lookup failed", detail: err.message }, 502);
  }
}

/* ---------- 1. SEC EDGAR (Public Companies) ---------- */
async function fetchSecData(rawQuery) {
  const secHeaders = {
    "User-Agent": "CostBench1102 FederalAcquisitionResearch/1.0 (costbench@acquisition-tools.local)",
    "Accept": "application/json"
  };

  const tickerRes = await fetch("https://www.sec.gov/files/company_tickers.json", { headers: secHeaders });
  if (!tickerRes.ok) return null;
  const tickersObj = await tickerRes.json();
  const companies = Object.values(tickersObj);

  const qUpper = rawQuery.trim().toUpperCase();
  const qNorm = normalizeCorp(rawQuery);
  const qTokens = qNorm.split(" ").filter((t) => t.length > 1);

  // 1) Exact ticker match
  let match = companies.find((c) => c.ticker && c.ticker.toUpperCase() === qUpper);

  // 2) Exact or strong normalized name match
  if (!match && qNorm.length >= 3) {
    let bestScore = 0;
    for (const c of companies) {
      const titleNorm = normalizeCorp(c.title || "");
      if (!titleNorm) continue;
      if (titleNorm === qNorm) {
        match = c;
        break;
      }
      if (titleNorm.startsWith(qNorm) || qNorm.startsWith(titleNorm)) {
        const score = 0.85 + Math.min(qNorm.length, titleNorm.length) / Math.max(qNorm.length, titleNorm.length) * 0.14;
        if (score > bestScore) { bestScore = score; match = c; }
        continue;
      }
      if (qTokens.length > 0) {
        const titleTokens = titleNorm.split(" ");
        const hits = qTokens.filter((t) => titleTokens.includes(t)).length;
        const score = hits / Math.max(qTokens.length, titleTokens.length);
        if (hits === qTokens.length && score >= 0.5 && score > bestScore) {
          bestScore = score;
          match = c;
        }
      }
    }
  }

  if (!match) return null;

  const cikPadded = String(match.cik_str).padStart(10, "0");
  const factsRes = await fetch(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cikPadded}.json`, {
    headers: secHeaders
  });
  if (!factsRes.ok) return null;
  const facts = await factsRes.json();
  const gaap = facts?.facts?.["us-gaap"] || {};

  const revSeries = extractAnnualSeries(gaap, [
    "RevenueFromContractWithCustomerExcludingAssessedTax",
    "Revenues",
    "SalesRevenueNet",
    "RevenueFromContractWithCustomerIncludingAssessedTax"
  ]);
  const netIncSeries = extractAnnualSeries(gaap, ["NetIncomeLoss"]);
  const ocfSeries = extractAnnualSeries(gaap, ["NetCashProvidedByUsedInOperatingActivities"]);

  const curAssets = extractLatestPoint(gaap, ["AssetsCurrent"]);
  const curLiab = extractLatestPoint(gaap, ["LiabilitiesCurrent"]);
  const totalAssets = extractLatestPoint(gaap, ["Assets"]);
  const totalLiab = extractLatestPoint(gaap, ["Liabilities"]);
  const equity = extractLatestPoint(gaap, ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"]);
  const cash = extractLatestPoint(gaap, ["CashAndCashEquivalentsAtCarryingValue"]);

  const years = Array.from(new Set([
    ...revSeries.map((r) => r.fy),
    ...netIncSeries.map((r) => r.fy),
    ...ocfSeries.map((r) => r.fy)
  ])).sort((a, b) => b - a).slice(0, 3);

  const annuals = years.map((fy) => ({
    fy,
    revenue: revSeries.find((r) => r.fy === fy)?.val ?? null,
    netIncome: netIncSeries.find((r) => r.fy === fy)?.val ?? null,
    operatingCashFlow: ocfSeries.find((r) => r.fy === fy)?.val ?? null
  }));

  const currentRatio = curAssets && curLiab && curLiab.val > 0 ? round2(curAssets.val / curLiab.val) : null;
  const debtToEquity = totalLiab && equity && equity.val !== 0 ? round2(totalLiab.val / equity.val) : null;
  const workingCapital = curAssets && curLiab ? curAssets.val - curLiab.val : null;

  let revGrowthPct = null;
  if (annuals.length >= 2 && annuals[0].revenue && annuals[1].revenue) {
    revGrowthPct = round2(((annuals[0].revenue - annuals[1].revenue) / Math.abs(annuals[1].revenue)) * 100);
  }

  let netMarginPct = null;
  if (annuals.length >= 1 && annuals[0].revenue && annuals[0].netIncome !== null) {
    netMarginPct = round2((annuals[0].netIncome / annuals[0].revenue) * 100);
  }

  return {
    name: facts.entityName || match.title,
    ticker: match.ticker,
    cik: cikPadded,
    edgarUrl: `https://www.sec.gov/edgar/browse/?CIK=${cikPadded}`,
    asOfDate: curAssets?.end || totalAssets?.end || revSeries[0]?.end || "—",
    metrics: {
      currentRatio,
      debtToEquity,
      workingCapital,
      cash: cash?.val ?? null,
      totalAssets: totalAssets?.val ?? null,
      totalLiabilities: totalLiab?.val ?? null,
      equity: equity?.val ?? null,
      revGrowthPct,
      netMarginPct
    },
    annuals
  };
}

function extractAnnualSeries(gaap, tagList) {
  const byFy = new Map();
  for (const tag of tagList) {
    const units = gaap[tag]?.units?.USD;
    if (!Array.isArray(units)) continue;
    for (const item of units) {
      if (item.form !== "10-K" || item.val === undefined || !item.end) continue;
      // Keep full-year duration entries (~330–380 days) when start is present
      if (item.start) {
        const days = (new Date(item.end) - new Date(item.start)) / 86400000;
        if (days < 300 || days > 400) continue;
      }
      const fy = Number(item.end.slice(0, 4));
      const existing = byFy.get(fy);
      if (!existing || (item.filed && item.filed > existing.filed)) {
        byFy.set(fy, { fy, val: Number(item.val), end: item.end, filed: item.filed || "" });
      }
    }
    if (byFy.size >= 2) break;
  }
  return Array.from(byFy.values()).sort((a, b) => b.fy - a.fy);
}

function extractLatestPoint(gaap, tagList) {
  let best = null;
  for (const tag of tagList) {
    const units = gaap[tag]?.units?.USD;
    if (!Array.isArray(units)) continue;
    for (const item of units) {
      if ((item.form !== "10-K" && item.form !== "10-Q") || item.val === undefined || !item.end) continue;
      if (!best || item.end > best.end || (item.end === best.end && (item.filed || "") > (best.filed || ""))) {
        best = { val: Number(item.val), end: item.end, filed: item.filed || "", form: item.form };
      }
    }
    if (best) break;
  }
  return best;
}

/* ---------- 2. ProPublica Nonprofit Explorer (IRS Form 990) ---------- */
async function fetchNonprofitData(rawQuery) {
  const searchRes = await fetch(
    `https://projects.propublica.org/nonprofits/api/v2/search.json?q=${encodeURIComponent(rawQuery)}`
  );
  if (!searchRes.ok) return null;
  const searchData = await searchRes.json();
  const orgs = searchData?.organizations || [];
  if (!orgs.length) return null;

  const qNorm = normalizeCorp(rawQuery);
  const qTokens = qNorm.split(" ").filter((t) => t.length > 2);

  const match = orgs.find((o) => {
    const oNorm = normalizeCorp(o.name || "");
    if (oNorm === qNorm || oNorm.startsWith(qNorm)) return true;
    if (qTokens.length > 0 && qTokens.every((t) => oNorm.includes(t))) return true;
    return false;
  });

  if (!match || !match.ein) return null;

  const detailRes = await fetch(
    `https://projects.propublica.org/nonprofits/api/v2/organizations/${match.ein}.json`
  );
  if (!detailRes.ok) return null;
  const detail = await detailRes.json();
  const filings = (detail.filings_with_data || []).slice(0, 3).map((f) => ({
    taxYear: f.tax_prd_yr,
    revenue: Number(f.totrevenue) || 0,
    expenses: Number(f.totfuncexpns) || 0,
    surplus: (Number(f.totrevenue) || 0) - (Number(f.totfuncexpns) || 0),
    netAssets: (Number(f.totassetsend) || 0) - (Number(f.totliabend) || 0),
    totalAssets: Number(f.totassetsend) || 0,
    pdfUrl: f.pdf_url || null
  }));

  if (!filings.length) return null;

  return {
    name: detail.organization?.name || match.name,
    ein: String(match.ein),
    city: detail.organization?.city || "",
    state: detail.organization?.state || "",
    profileUrl: `https://projects.propublica.org/nonprofits/organizations/${match.ein}`,
    filings
  };
}

/* ---------- 3. USAspending.gov (5-Year Federal Footprint) ---------- */
async function fetchUsaFootprint(queryTerm) {
  const endDate = new Date().toISOString().slice(0, 10);
  const startObj = new Date();
  startObj.setFullYear(startObj.getFullYear() - 5);
  const startDate = startObj.toISOString().slice(0, 10);

  const payload = {
    fields: [
      "Award ID",
      "Recipient Name",
      "Award Amount",
      "Awarding Agency",
      "Start Date",
      "End Date",
      "Description",
      "generated_internal_id"
    ],
    filters: {
      award_type_codes: ["A", "B", "C", "D"],
      recipient_search_text: [queryTerm],
      time_period: [{ start_date: startDate, end_date: endDate }]
    },
    limit: 50,
    page: 1,
    sort: "Award Amount",
    order: "desc"
  };

  const res = await fetch("https://api.usaspending.gov/api/v2/search/spending_by_award/", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/json",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      "Origin": "https://www.usaspending.gov",
      "Referer": "https://www.usaspending.gov/"
    },
    body: JSON.stringify(payload)
  });

  if (res.status === 403) {
    return { blocked: true };
  }
  if (!res.ok) {
    return { blocked: false, error: `USAspending returned HTTP ${res.status}` };
  }

  const data = await res.json();
  return summarizeFootprint(data.results || []);
}

function summarizeFootprint(rawResults) {
  const awards = rawResults.map((r) => ({
    awardId: r["Award ID"] || "—",
    vendor: r["Recipient Name"] || "—",
    amount: Number(r["Award Amount"]) || 0,
    agency: r["Awarding Agency"] || "—",
    startDate: r["Start Date"] || "—",
    endDate: r["End Date"] || "—",
    description: r["Description"] || "No description provided.",
    url: r["generated_internal_id"]
      ? `https://www.usaspending.gov/award/${r["generated_internal_id"]}`
      : null
  }));

  const positiveAmounts = awards.map((a) => a.amount).filter((n) => n > 0);
  const totalValue = positiveAmounts.reduce((s, v) => s + v, 0);
  const maxAward = positiveAmounts.length ? Math.max(...positiveAmounts) : 0;

  const agencyCounts = {};
  awards.forEach((a) => {
    if (a.agency && a.agency !== "—") agencyCounts[a.agency] = (agencyCounts[a.agency] || 0) + 1;
  });
  const topAgencies = Object.entries(agencyCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([name, count]) => ({ name, count }));

  return {
    blocked: false,
    count: awards.length,
    totalValue,
    maxAward,
    agencyCount: Object.keys(agencyCounts).length,
    topAgencies,
    recentAwards: awards.slice(0, 10)
  };
}

/* ---------- 4. SAM.gov (Optional — Activates Automatically with SAM_API_KEY) ---------- */
async function fetchSamData({ name, uei, apiKey }) {
  if (!apiKey) return { configured: false };

  const entParams = new URLSearchParams({ api_key: apiKey, includeSections: "entityRegistration" });
  if (uei) entParams.set("ueiSAM", uei);
  else entParams.set("legalBusinessName", name);

  const exclParams = new URLSearchParams({ api_key: apiKey, q: uei || name });

  const [entRes, exclRes] = await Promise.all([
    fetch(`https://api.sam.gov/entity-information/v3/entities?${entParams.toString()}`),
    fetch(`https://api.sam.gov/entity-information/v2/exclusions?${exclParams.toString()}`)
  ]);

  let entity = null;
  if (entRes.ok) {
    const entJson = await entRes.json();
    const rec = entJson?.entityData?.[0]?.entityRegistration;
    if (rec) {
      entity = {
        legalName: rec.legalBusinessName || "—",
        uei: rec.ueiSAM || "—",
        cageCode: rec.cageCode || "—",
        status: rec.registrationStatus || "Unknown",
        expirationDate: rec.registrationExpirationDate || "—"
      };
    }
  }

  let activeExclusions = 0;
  if (exclRes.ok) {
    const exclJson = await exclRes.json();
    activeExclusions = Number(exclJson?.totalRecords || 0);
  }

  return { configured: true, entity, activeExclusions };
}

function normalizeCorp(str) {
  return String(str)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\b(inc|incorporated|corp|corporation|llc|ltd|limited|co|company|holdings|group|technologies|technology|services|solutions|international|the)\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}