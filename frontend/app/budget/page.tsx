"use client";

import React, { useEffect, useMemo, useState } from "react";
import { usePlaidLink } from "react-plaid-link";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

type RangeKey = "7d" | "14d" | "30d" | "mtd";
type Row = { code: string; name: string; spent: number; count: number };
type Txn = { date: string; name: string; amount: number; pending: boolean };

type Bundle = {
  ranges: {
    [K in RangeKey]: {
      total_spent: number;
      rows: Row[];
      categories: Record<string, Txn[]>;
    };
  };
  meta: { count: number; window_start: string; window_end: string };
};

type BudgetMap = Record<string, number>;
type PfcPrimary = { code: string; name: string };

export default function BudgetPage() {
  const [linkToken, setLinkToken] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);

  const RANGE: RangeKey = "mtd";
  const [bundle, setBundle] = useState<Bundle | null>(null);
  const [mtdRows, setMtdRows] = useState<Row[]>([]);
  const [preloading, setPreloading] = useState(false);

  const [budgets, setBudgets] = useState<BudgetMap>({});
  const [allCategories, setAllCategories] = useState<PfcPrimary[]>([]);
  const [loadingCategories, setLoadingCategories] = useState(false);
  const [loadingBudgets, setLoadingBudgets] = useState(false);
  const [saving, setSaving] = useState(false);

  const [showModal, setShowModal] = useState(false);
  const [draftBudgets, setDraftBudgets] = useState<Record<string, string>>({}); // keyed by CODE

  // bootstrap: link token, connection, PFC categories, budgets, bundle
  useEffect(() => {
    (async () => {
      const lt = await fetch(`${API}/create_link_token`, {
        method: "POST",
      }).then((r) => r.json());
      setLinkToken(lt.link_token);

      const status = await fetch(`${API}/me/connection`).then((r) => r.json());
      const isConnected = !!status.connected;
      setConnected(isConnected);

      setLoadingCategories(true);
      try {
        const cats = await fetch(`${API}/categories/pfc?level=primary`).then(
          (r) => r.json()
        );
        setAllCategories((cats.categories || []) as PfcPrimary[]);
      } finally {
        setLoadingCategories(false);
      }

      await reloadBudgets();

      if (isConnected) await preloadBundle();
    })();
  }, []);

  const reloadBudgets = async () => {
    setLoadingBudgets(true);
    try {
      const out = await fetch(`${API}/budgets`).then((r) => r.json());
      setBudgets(out.budgets || {});
    } finally {
      setLoadingBudgets(false);
    }
  };

  const { open, ready } = usePlaidLink({
    token: linkToken!,
    onSuccess: async (public_token: string) => {
      await fetch(`${API}/exchange_public_token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ public_token }),
      });
      setConnected(true);
      await preloadBundle();
      alert("Bank linked successfully!");
    },
  });

  const preloadBundle = async () => {
    setPreloading(true);
    try {
      const data: Bundle = await fetch(`${API}/spending_bundle`).then((r) =>
        r.json()
      );
      setBundle(data);
      setMtdRows(data.ranges[RANGE]?.rows ?? []);
    } finally {
      setPreloading(false);
    }
  };

  const mtdRowMap: Record<string, Row> = useMemo(() => {
    const m: Record<string, Row> = {};
    mtdRows.forEach((r) => (m[r.code] = r));
    return m;
  }, [mtdRows]);

  const budgetedCategories: PfcPrimary[] = useMemo(
    () => allCategories.filter((c) => typeof budgets[c.code] === "number"),
    [allCategories, budgets]
  );

  const totals = useMemo(() => {
    const spent = allCategories.reduce(
      (acc, c) => acc + (mtdRowMap[c.code]?.spent || 0),
      0
    );
    const budget = allCategories.reduce(
      (acc, c) => acc + (budgets[c.code] || 0),
      0
    );
    const variance = budget - spent;
    return { spent, budget, variance };
  }, [allCategories, mtdRowMap, budgets]);

  const chartData = useMemo(() => {
    const data = budgetedCategories.map((c) => ({
      category: c.name,
      code: c.code,
      spent: mtdRowMap[c.code]?.spent || 0,
      budget: budgets[c.code] || 0,
    }));
    data.sort((a, b) => b.budget - a.budget);
    return data;
  }, [budgetedCategories, budgets, mtdRowMap]);

  // ---------- Save budgets (server-side) ----------
  const openBudgetModal = () => {
    const next: Record<string, string> = {};
    allCategories.forEach((c) => {
      const val = budgets[c.code];
      next[c.code] = typeof val === "number" ? String(val) : "";
    });
    setDraftBudgets(next);
    setShowModal(true);
  };

  const saveBudgets = async () => {
    // Build map of numeric budgets
    const out: BudgetMap = {};
    Object.entries(draftBudgets).forEach(([code, str]) => {
      const trimmed = (str ?? "").trim();
      if (trimmed !== "") {
        const val = Number(trimmed);
        if (!isNaN(val) && val >= 0) out[code] = val;
      }
    });
    setSaving(true);
    try {
      await fetch(`${API}/budgets`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ budgets: out }),
      });
      setBudgets(out);
      setShowModal(false);
    } finally {
      setSaving(false);
    }
  };

  // ---------- CSV Export ----------
  const exportCsv = () => {
    const headers = [
      "Category",
      "Code",
      "Budget",
      "MTD_Spent",
      "Variance",
      "Percent_Used",
    ];
    const rows = budgetedCategories.map((c) => {
      const bud = budgets[c.code] || 0;
      const spent = mtdRowMap[c.code]?.spent || 0;
      const variance = bud - spent;
      const pct = bud > 0 ? (spent / bud) * 100 : 0;
      return [
        c.name,
        c.code,
        bud.toFixed(2),
        spent.toFixed(2),
        variance.toFixed(2),
        pct.toFixed(1),
      ];
    });
    const csv = [headers.join(","), ...rows.map((r) => r.join(","))].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "budgets_mtd.csv";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  // ---------- Progress bar ----------
  const Progress = ({ value, max }: { value: number; max: number }) => {
    const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
    return (
      <div
        style={{
          background: "#eee",
          borderRadius: 999,
          height: 8,
          width: "100%",
        }}
      >
        <div
          style={{
            width: `${pct}%`,
            height: 8,
            borderRadius: 999,
            background: pct > 100 ? "crimson" : "#6aa84f",
          }}
        />
      </div>
    );
  };

  return (
    <>
      <h2>Budget (Month-to-Date)</h2>

      {!connected ? (
        <button onClick={() => open()} disabled={!ready || !linkToken}>
          Connect Bank
        </button>
      ) : (
        <>
          {(preloading || loadingCategories || loadingBudgets) && (
            <div>Loading…</div>
          )}

          {bundle &&
            allCategories.length > 0 &&
            !preloading &&
            !loadingCategories &&
            !loadingBudgets && (
              <>
                {/* KPIs */}
                <div
                  style={{
                    marginBottom: 16,
                    display: "flex",
                    gap: 16,
                    flexWrap: "wrap",
                  }}
                >
                  <div>
                    <div style={{ fontSize: 12, color: "#666" }}>MTD Spent</div>
                    <div style={{ fontWeight: 700 }}>
                      ${totals.spent.toFixed(2)}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: 12, color: "#666" }}>
                      Total Budget
                    </div>
                    <div style={{ fontWeight: 700 }}>
                      ${totals.budget.toFixed(2)}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: 12, color: "#666" }}>
                      Variance (Budget − Spent)
                    </div>
                    <div
                      style={{
                        fontWeight: 700,
                        color: totals.variance >= 0 ? "green" : "crimson",
                      }}
                    >
                      ${totals.variance.toFixed(2)}
                    </div>
                  </div>

                  <div style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
                    <button
                      onClick={openBudgetModal}
                      style={{
                        padding: "8px 12px",
                        borderRadius: 8,
                        border: "1px solid #ccc",
                        background: "#111",
                        color: "#fff",
                        cursor: "pointer",
                      }}
                    >
                      Edit Budgets
                    </button>
                    <button
                      onClick={exportCsv}
                      style={{
                        padding: "8px 12px",
                        borderRadius: 8,
                        border: "1px solid #ccc",
                        background: "#fff",
                        cursor: "pointer",
                      }}
                    >
                      Export CSV
                    </button>
                  </div>
                </div>

                {/* ONLY budgeted categories list */}
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "1fr",
                    gap: 12,
                    marginBottom: 24,
                  }}
                >
                  <table style={{ width: "100%", borderCollapse: "collapse" }}>
                    <thead>
                      <tr>
                        <th
                          style={{
                            textAlign: "left",
                            borderBottom: "1px solid #ccc",
                            padding: "6px 4px",
                          }}
                        >
                          Category
                        </th>
                        <th
                          style={{
                            textAlign: "right",
                            borderBottom: "1px solid #ccc",
                            padding: "6px 4px",
                          }}
                        >
                          MTD Spent
                        </th>
                        <th
                          style={{
                            textAlign: "right",
                            borderBottom: "1px solid #ccc",
                            padding: "6px 4px",
                          }}
                        >
                          Budget
                        </th>
                        <th
                          style={{
                            textAlign: "right",
                            borderBottom: "1px solid #ccc",
                            padding: "6px 4px",
                          }}
                        >
                          Variance
                        </th>
                        <th
                          style={{
                            textAlign: "right",
                            borderBottom: "1px solid #ccc",
                            padding: "6px 4px",
                          }}
                        >
                          % Used
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {budgetedCategories.map((c) => {
                        const spent = mtdRowMap[c.code]?.spent || 0;
                        const b = budgets[c.code]!;
                        const variance = b - spent;
                        const pct = b > 0 ? (spent / b) * 100 : 0;
                        return (
                          <tr key={c.code}>
                            <td style={{ padding: "6px 4px", minWidth: 180 }}>
                              <div style={{ fontWeight: 600 }}>{c.name}</div>
                              <div style={{ marginTop: 6, width: 240 }}>
                                <Progress value={spent} max={b} />
                              </div>
                            </td>
                            <td
                              style={{ padding: "6px 4px", textAlign: "right" }}
                            >
                              ${spent.toFixed(2)}
                            </td>
                            <td
                              style={{ padding: "6px 4px", textAlign: "right" }}
                            >
                              ${b.toFixed(2)}
                            </td>
                            <td
                              style={{
                                padding: "6px 4px",
                                textAlign: "right",
                                color: variance >= 0 ? "green" : "crimson",
                                fontWeight: 600,
                              }}
                            >
                              ${variance.toFixed(2)}
                            </td>
                            <td
                              style={{
                                padding: "6px 4px",
                                textAlign: "right",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {pct.toFixed(1)}%
                            </td>
                          </tr>
                        );
                      })}
                      {budgetedCategories.length === 0 && (
                        <tr>
                          <td
                            colSpan={5}
                            style={{ padding: "8px 4px", color: "#666" }}
                          >
                            No categories have budgets yet. Click{" "}
                            <strong>Edit Budgets</strong> to add some.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>

                {/* Chart for budgeted categories only */}
                <div style={{ marginTop: 8 }}>
                  <h4>Budget vs MTD (Budgeted Categories Only)</h4>
                  <Chart data={chartData} />
                </div>
              </>
            )}
        </>
      )}

      {/* Budget Modal */}
      {showModal && (
        <div
          onClick={() => setShowModal(false)}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0,0,0,0.35)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 16,
            zIndex: 10,
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: "min(720px, 95vw)",
              maxHeight: "80vh",
              overflow: "auto",
              background: "#fff",
              borderRadius: 12,
              padding: 16,
              boxShadow: "0 10px 30px rgba(0,0,0,0.25)",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                marginBottom: 12,
              }}
            >
              <h3 style={{ margin: 0 }}>Edit Budgets (All Plaid Categories)</h3>
              <button
                onClick={() => setShowModal(false)}
                style={{
                  marginLeft: "auto",
                  border: "1px solid #ccc",
                  background: "#f7f7f7",
                  borderRadius: 8,
                  padding: "6px 10px",
                  cursor: "pointer",
                }}
              >
                Close
              </button>
            </div>

            <p style={{ marginTop: 0, color: "#555" }}>
              Enter a budget for any primary category. Leave blank to indicate
              no budget.
            </p>

            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead>
                <tr>
                  <th
                    style={{
                      textAlign: "left",
                      borderBottom: "1px solid #eee",
                      padding: "6px 4px",
                    }}
                  >
                    Category
                  </th>
                  <th
                    style={{
                      textAlign: "right",
                      borderBottom: "1px solid #eee",
                      padding: "6px 4px",
                    }}
                  >
                    Current MTD
                  </th>
                  <th
                    style={{
                      textAlign: "right",
                      borderBottom: "1px solid #eee",
                      padding: "6px 4px",
                    }}
                  >
                    Budget
                  </th>
                </tr>
              </thead>
              <tbody>
                {allCategories.map((c) => {
                  const mtdSpent = mtdRowMap[c.code]?.spent || 0;
                  return (
                    <tr key={c.code}>
                      <td style={{ padding: "6px 4px" }}>{c.name}</td>
                      <td style={{ padding: "6px 4px", textAlign: "right" }}>
                        ${mtdSpent.toFixed(2)}
                      </td>
                      <td style={{ padding: "6px 4px", textAlign: "right" }}>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          value={draftBudgets[c.code] ?? ""}
                          onChange={(e) =>
                            setDraftBudgets((prev) => ({
                              ...prev,
                              [c.code]: e.target.value,
                            }))
                          }
                          style={{ width: 140, textAlign: "right" }}
                          placeholder="(blank = none)"
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>

            <div style={{ display: "flex", gap: 8, marginTop: 16 }}>
              <button
                onClick={() => setShowModal(false)}
                style={{
                  padding: "8px 12px",
                  borderRadius: 8,
                  border: "1px solid #ccc",
                  background: "#f7f7f7",
                  cursor: "pointer",
                }}
              >
                Cancel
              </button>
              <button
                onClick={saveBudgets}
                disabled={saving}
                style={{
                  padding: "8px 12px",
                  borderRadius: 8,
                  border: "1px solid #0a0",
                  background: saving ? "#6c6" : "#0a0",
                  color: "#fff",
                  cursor: "pointer",
                }}
              >
                {saving ? "Saving…" : "Save Budgets"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/* ---------- Inline Chart Component (unchanged) ---------- */
function Chart({
  data,
}: {
  data: { category: string; code: string; budget: number; spent: number }[];
}) {
  const width = 900;
  const height = 360;
  const margin = { top: 16, right: 16, bottom: 80, left: 64 };
  const innerW = width - margin.left - margin.right;
  const innerH = height - margin.top - margin.bottom;

  const maxVal =
    data.length > 0 ? Math.max(...data.flatMap((d) => [d.budget, d.spent])) : 0;
  const yScale = (v: number) => (maxVal <= 0 ? 0 : (v / maxVal) * innerH);

  const groupWidth = data.length > 0 ? innerW / data.length : innerW;
  const barGap = 10;
  const singleBarWidth = Math.max(8, (groupWidth - barGap) / 2);

  return (
    <svg
      width="100%"
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label="Budget vs MTD chart"
    >
      <g transform={`translate(${margin.left},${margin.top})`}>
        {[0, 0.25, 0.5, 0.75, 1].map((t, i) => {
          const val = maxVal * t;
          const y = innerH - yScale(val);
          return (
            <g key={i}>
              <line x1={0} x2={innerW} y1={y} y2={y} stroke="#eee" />
              <text
                x={-8}
                y={y}
                textAnchor="end"
                dominantBaseline="middle"
                fontSize={11}
                fill="#666"
              >
                ${val.toFixed(0)}
              </text>
            </g>
          );
        })}
        {data.map((d, i) => {
          const x0 = i * groupWidth;
          const spentH = yScale(d.spent);
          const budH = yScale(d.budget);
          return (
            <g key={d.code} transform={`translate(${x0},0)`}>
              <rect
                x={0}
                y={innerH - budH}
                width={singleBarWidth}
                height={budH}
                fill="#7aa2ff"
                rx={4}
              />
              <rect
                x={singleBarWidth + barGap}
                y={innerH - spentH}
                width={singleBarWidth}
                height={spentH}
                fill="#ff8a7a"
                rx={4}
              />
              <text
                x={groupWidth / 2}
                y={innerH + 16}
                textAnchor="middle"
                fontSize={11}
              >
                {d.category}
              </text>
              <text
                x={singleBarWidth / 2}
                y={innerH - budH - 6}
                textAnchor="middle"
                fontSize={10}
                fill="#333"
              >
                ${d.budget.toFixed(0)}
              </text>
              <text
                x={singleBarWidth + barGap + singleBarWidth / 2}
                y={innerH - spentH - 6}
                textAnchor="middle"
                fontSize={10}
                fill="#333"
              >
                ${d.spent.toFixed(0)}
              </text>
            </g>
          );
        })}
        <line x1={0} x2={innerW} y1={innerH} y2={innerH} stroke="#ccc" />
      </g>
      <g transform={`translate(${margin.left},${margin.top - 4})`}>
        <rect x={0} y={-12} width={12} height={12} fill="#7aa2ff" rx={2} />
        <text x={16} y={-2} fontSize={12}>
          Budget
        </text>
        <rect x={72} y={-12} width={12} height={12} fill="#ff8a7a" rx={2} />
        <text x={88} y={-2} fontSize={12}>
          MTD
        </text>
      </g>
    </svg>
  );
}
