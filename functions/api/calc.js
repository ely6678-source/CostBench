export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") || "").trim();
  const minExp = url.searchParams.get("min_exp") || "";
  const maxExp = url.searchParams.get("max_exp") || "";
  const edu = url.searchParams.get("edu") || "";

  if (!q) {
    return jsonResponse({ error: "Missing labor category query (?q=)" }, 400);
  }

  const apiKey = env.GSA_API_KEY || "DEMO_KEY";

  // Build CALC+ v3 query string using literal filter syntax and unbiased vendor_name ordering
  const queryParts = [
    `keyword=${encodeURIComponent(q)}`,
    `page=1`,
    `page_size=300`,
    `ordering=vendor_name`,
    `sort=asc`,
    `filter=price_range:15,500`,
    `api_key=${encodeURIComponent(apiKey)}`
  ];

  if (minExp || maxExp) {
    const lo = Number(minExp) || 0;
    const hi = Number(maxExp) || 45;
    queryParts.push(`filter=experience_range:${lo},${hi}`);
  }
  if (edu) {
    queryParts.push(`filter=education_level:${encodeURIComponent(edu)}`);
  }

  const endpoint = `https://api.gsa.gov/acquisition/calc/v3/api/ceilingrates/?${queryParts.join("&")}`;

  try {
    const res = await fetch(endpoint, {
      headers: { Accept: "application/json" }
    });

    if (!res.ok) {
      const text = await res.text();
      return jsonResponse(
        {
          error: `GSA CALC+ returned HTTP ${res.status}`,
          detail: text.slice(0, 300),
          hint: res.status === 429
            ? "DEMO_KEY rate limit hit—add a free GSA_API_KEY from api.data.gov in Cloudflare Settings."
            : "Check query terms or try a broader labor category."
        },
        res.status
      );
    }

    const data = await res.json();

    const rawItems = data?.hits?.hits
      ? data.hits.hits.map((h) => h._source || h)
      : Array.isArray(data?.results)
      ? data.results
      : [];

    const prices = rawItems
      .map((item) => Number(item.current_price ?? item.price ?? item.hourly_rate_year1))
      .filter((n) => Number.isFinite(n) && n > 10 && n < 1500)
      .sort((a, b) => a - b);

    if (prices.length === 0) {
      return jsonResponse({
        query: q,
        count: 0,
        stats: null,
        message: "No matching GSA MAS rates found. Try a broader LCAT title."
      });
    }

    const stats = {
      min: prices[0],
      p25: percentile(prices, 25),
      median: percentile(prices, 50),
      mean: round2(prices.reduce((s, v) => s + v, 0) / prices.length),
      p75: percentile(prices, 75),
      max: prices[prices.length - 1]
    };

    const sample = rawItems.slice(0, 8).map((item) => ({
      lcat: item.labor_category || q,
      vendor: item.vendor_name || "GSA MAS Vendor",
      price: Number(item.current_price ?? item.price ?? 0),
      exp: item.min_years_experience ?? "—",
      edu: item.education_level || "—",
      contract: item.idv_piid || item.contract_number || "—"
    }));

    return jsonResponse({
      query: q,
      count: prices.length,
      total_hits: data?.hits?.total?.value ?? prices.length,
      stats,
      sample,
      fetched_at: new Date().toISOString()
    });
  } catch (err) {
    return jsonResponse({ error: "Failed to reach GSA CALC+ API", detail: err.message }, 502);
  }
}

function percentile(sorted, p) {
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return round2(sorted[lo]);
  return round2(sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo));
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=300"
    }
  });
}