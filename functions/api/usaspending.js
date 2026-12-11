export async function onRequestPost({ request }) {
  try {
    const body = await request.json();
    const keyword = (body.keyword || "").trim();
    const psc = (body.psc || "").trim().toUpperCase();
    const naics = (body.naics || "").trim();
    const agency = (body.agency || "").trim();
    const yearsBack = Math.min(Math.max(Number(body.yearsBack) || 3, 1), 10);

    if (!keyword && !psc && !naics && !agency) {
      return jsonResponse(
        { error: "Enter at least a keyword, PSC code, NAICS code, or Awarding Agency." },
        400
      );
    }

    const endDate = new Date().toISOString().slice(0, 10);
    const startObj = new Date();
    startObj.setFullYear(startObj.getFullYear() - yearsBack);
    const startDate = startObj.toISOString().slice(0, 10);

    const filters = {
      award_type_codes: ["A", "B", "C", "D"], // Contracts only
      time_period: [{ start_date: startDate, end_date: endDate }]
    };

    if (keyword) filters.keywords = [keyword];
    if (psc) filters.psc_codes = psc.split(",").map((s) => s.trim()).filter(Boolean);
    if (naics) filters.naics_codes = naics.split(",").map((s) => s.trim()).filter(Boolean);
    if (agency) {
      filters.agencies = [
        { type: "awarding", tier: "toptier", name: agency }
      ];
    }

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
      filters,
      limit: 20,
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

    if (!res.ok) {
      const text = await res.text();
      return jsonResponse(
        { error: `USAspending returned HTTP ${res.status}`, detail: text.slice(0, 300) },
        res.status
      );
    }

    const data = await res.json();
    const results = (data.results || []).map((r) => ({
      awardId: r["Award ID"] || "—",
      vendor: r["Recipient Name"] || "Unknown",
      amount: Number(r["Award Amount"]) || 0,
      agency: r["Awarding Agency"] || "—",
      startDate: r["Start Date"] || "—",
      endDate: r["End Date"] || "—",
      description: r["Description"] || "No description provided.",
      url: r["generated_internal_id"]
        ? `https://www.usaspending.gov/award/${r["generated_internal_id"]}`
        : null
    }));

    const amounts = results.map((r) => r.amount).filter((n) => n > 0).sort((a, b) => a - b);
    const median =
      amounts.length === 0
        ? 0
        : amounts.length % 2 === 1
        ? amounts[Math.floor(amounts.length / 2)]
        : (amounts[amounts.length / 2 - 1] + amounts[amounts.length / 2]) / 2;

    return jsonResponse({
      count: results.length,
      stats: amounts.length
        ? { min: amounts[0], median, max: amounts[amounts.length - 1] }
        : null,
      results,
      fetched_at: new Date().toISOString()
    });
  } catch (err) {
    return jsonResponse({ error: "Failed to query USAspending.gov", detail: err.message }, 502);
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}