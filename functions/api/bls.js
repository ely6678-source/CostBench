export async function onRequestGet({ env }) {
  const apiKey = (env.BLS_API_KEY || "").trim();
  const currentYear = new Date().getFullYear();
  const startYear = String(currentYear - 2);
  const endYear = String(currentYear);

  // CIU2015400000000I = Private Industry: Professional, Scientific, and Technical Services (Total Comp)
  // CIU1010000000000I = All Civilian Workers (Total Comp)
  const seriesIds = ["CIU2015400000000I", "CIU1010000000000I"];

  const endpoint = apiKey
    ? "https://api.bls.gov/publicAPI/v2/timeseries/data/"
    : "https://api.bls.gov/publicAPI/v1/timeseries/data/";

  const payload = {
    seriesid: seriesIds,
    startyear: startYear,
    endyear: endYear
  };

  if (apiKey) {
    payload.registrationkey = apiKey;
    payload.calculations = true;
  }

  try {
    let res;
    for (let attempt = 0; attempt < 3; attempt++) {
      res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      if (res.status !== 429) break;
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }

    if (!res.ok) {
      const text = await res.text();
      return jsonResponse({ error: `BLS API returned HTTP ${res.status}`, detail: text.slice(0, 250) }, res.status);
    }

    const json = await res.json();
    if (json.status !== "REQUEST_SUCCEEDED" || !json.Results?.series) {
      return jsonResponse(
        { error: "BLS API request failed", detail: (json.message || []).join(" ") },
        502
      );
    }

    const parseSeries = (id, label) => {
      const s = json.Results.series.find((x) => x.seriesID === id);
      if (!s || !Array.isArray(s.data) || !s.data.length) return null;

      const latest = s.data[0];
      const latestVal = Number(latest.value);
      let yoyPct = null;

      if (latest.calculations?.pct_changes?.["12"] !== undefined) {
        yoyPct = Number(latest.calculations.pct_changes["12"]);
      } else {
        const prevYr = String(Number(latest.year) - 1);
        const match = s.data.find((d) => d.year === prevYr && d.period === latest.period);
        if (match && Number(match.value) > 0) {
          yoyPct = Number((((latestVal - Number(match.value)) / Number(match.value)) * 100).toFixed(1));
        }
      }

      return {
        seriesId: id,
        label,
        year: latest.year,
        period: latest.period,
        periodName: latest.periodName,
        indexValue: latestVal,
        yoyPct
      };
    };

    const primary = parseSeries("CIU2015400000000I", "Private Prof., Scientific & Tech Services");
    const civilian = parseSeries("CIU1010000000000I", "All Civilian Workers");

    if (!primary && !civilian) {
      return jsonResponse({ error: "No ECI observations returned from BLS." }, 502);
    }

    return jsonResponse({
      mode: apiKey ? "v2" : "v1",
      primary: primary || civilian,
      civilian,
      fetched_at: new Date().toISOString()
    });
  } catch (err) {
    return jsonResponse({ error: "Failed to reach BLS API", detail: err.message }, 502);
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      // Cache successful lookups for 24h; never cache errors
      "Cache-Control": status === 200 ? "public, max-age=86400" : "no-store"
    }
  });
}