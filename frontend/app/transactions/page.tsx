"use client";

import React, { useEffect, useState } from "react";
import { usePlaidLink } from "react-plaid-link";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

type RangeKey = "7d" | "14d" | "30d" | "mtd";
type Row = { code: string; name: string; spent: number; count: number };
type Txn = { date: string; name: string; amount: number; pending: boolean };

type Bundle = {
  ranges: {
    [K in RangeKey]: {
      total_spent: number;
      rows: Row[]; // {code,name,spent,count}
      categories: Record<string, Txn[]>; // keyed by category code
    };
  };
  meta: { count: number; window_start: string; window_end: string };
};

export default function TransactionsPage() {
  const [linkToken, setLinkToken] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);

  // default MTD
  const [range, setRange] = useState<RangeKey>("mtd");

  // preloaded bundle + UI state
  const [bundle, setBundle] = useState<Bundle | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(false);
  const [preloading, setPreloading] = useState(false);

  // expanded categories keyed by category code
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  // modal state for a clicked transaction
  const [modalOpen, setModalOpen] = useState(false);
  const [selected, setSelected] = useState<{
    categoryCode: string;
    categoryName: string;
    date: string;
    name: string;
    amount: number;
    pending: boolean;
  } | null>(null);

  // Helpers
  const fmt = (n: number) =>
    n.toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

  // bootstrap: link token, connection, preload MTD
  useEffect(() => {
    (async () => {
      const lt = await fetch(`${API}/create_link_token`, {
        method: "POST",
      }).then((r) => r.json());
      setLinkToken(lt.link_token);

      const status = await fetch(`${API}/me/connection`).then((r) => r.json());
      const isConnected = !!status.connected;
      setConnected(isConnected);

      if (isConnected) {
        await preloadBundle("mtd");
      }
    })();
  }, []);

  // Plaid Link
  const { open, ready } = usePlaidLink({
    token: linkToken!,
    onSuccess: async (public_token: string) => {
      await fetch(`${API}/exchange_public_token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ public_token }),
      });
      setConnected(true);
      await preloadBundle("mtd");
      alert("Bank linked successfully!");
    },
  });

  // Preload all ranges into a single bundle
  const preloadBundle = async (initialRange: RangeKey) => {
    setPreloading(true);
    try {
      const data: Bundle = await fetch(`${API}/spending_bundle`).then((r) =>
        r.json()
      );
      setBundle(data);
      setRange(initialRange);
      setFromBundle(data, initialRange);
      setExpanded({});
    } finally {
      setPreloading(false);
    }
  };

  // Apply a bundle view to UI state
  const setFromBundle = (b: Bundle, r: RangeKey) => {
    const view = b.ranges[r];
    setTotal(view.total_spent ?? null);
    setRows(view.rows ?? []);
  };

  // Instant range switch (uses preloaded bundle)
  const loadRange = async (r: RangeKey) => {
    if (!connected) return alert("Connect bank first.");
    if (!bundle) {
      await preloadBundle(r);
      return;
    }
    setLoading(true);
    try {
      setRange(r);
      setFromBundle(bundle, r);
      setExpanded({});
    } finally {
      setLoading(false);
    }
  };

  // Expand/collapse category
  const toggleCategory = (code: string) => {
    setExpanded((prev) => ({ ...prev, [code]: !prev[code] }));
  };

  // Get transactions for current range + category code
  const currentCatTxns = (code: string): Txn[] => {
    if (!bundle) return [];
    return bundle.ranges[range]?.categories?.[code] || [];
  };

  // Open modal with selected txn
  const openTxnModal = (categoryCode: string, categoryName: string, t: Txn) => {
    setSelected({
      categoryCode,
      categoryName,
      date: t.date,
      name: t.name,
      amount: t.amount,
      pending: t.pending,
    });
    setModalOpen(true);
  };

  const closeModal = () => {
    setModalOpen(false);
    setSelected(null);
  };

  return (
    <>
      <h2>Transactions</h2>

      {!connected ? (
        <button onClick={() => open()} disabled={!ready || !linkToken}>
          Connect Bank
        </button>
      ) : (
        <>
          <div
            style={{
              display: "flex",
              gap: 8,
              margin: "16px 0",
              alignItems: "center",
            }}
          >
            <button onClick={() => loadRange("7d")}>7 Days</button>
            <button onClick={() => loadRange("14d")}>14 Days</button>
            <button onClick={() => loadRange("30d")}>30 Days</button>
            <button onClick={() => loadRange("mtd")}>MTD</button>
            <button
              onClick={() => preloadBundle(range)}
              style={{ marginLeft: "auto" }}
            >
              Refresh from bank
            </button>
          </div>

          {(preloading || loading) && <div>Loading…</div>}

          {bundle && total !== null && !(preloading || loading) && (
            <>
              <h3>
                Total spent: ${fmt(total)} (
                {range === "mtd"
                  ? "Month-to-Date"
                  : range.replace("d", " days")}
                )
              </h3>

              <div style={{ marginTop: 12 }}>
                <h4>By Category</h4>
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
                        Spent
                      </th>
                      <th
                        style={{
                          textAlign: "right",
                          borderBottom: "1px solid #ccc",
                          padding: "6px 4px",
                        }}
                      >
                        # Txns
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <React.Fragment key={r.code}>
                        <tr
                          onClick={() => toggleCategory(r.code)}
                          style={{
                            cursor: "pointer",
                            background: expanded[r.code]
                              ? "#fafafa"
                              : "transparent",
                          }}
                          title="Click to expand/collapse"
                        >
                          <td style={{ padding: "6px 4px" }}>
                            {expanded[r.code] ? "▾ " : "▸ "} {r.name}
                          </td>
                          <td
                            style={{ padding: "6px 4px", textAlign: "right" }}
                          >
                            ${fmt(r.spent)}
                          </td>
                          <td
                            style={{ padding: "6px 4px", textAlign: "right" }}
                          >
                            {r.count}
                          </td>
                        </tr>

                        {expanded[r.code] && (
                          <tr>
                            <td colSpan={3} style={{ padding: 0 }}>
                              <div style={{ padding: "8px 12px 12px 24px" }}>
                                {currentCatTxns(r.code).length > 0 ? (
                                  <table
                                    style={{
                                      width: "100%",
                                      borderCollapse: "collapse",
                                    }}
                                  >
                                    <thead>
                                      <tr>
                                        <th
                                          style={{
                                            textAlign: "left",
                                            borderBottom: "1px solid #eee",
                                            padding: "4px",
                                          }}
                                        >
                                          Date
                                        </th>
                                        <th
                                          style={{
                                            textAlign: "left",
                                            borderBottom: "1px solid #eee",
                                            padding: "4px",
                                          }}
                                        >
                                          Description
                                        </th>
                                        <th
                                          style={{
                                            textAlign: "right",
                                            borderBottom: "1px solid #eee",
                                            padding: "4px",
                                          }}
                                        >
                                          Amount
                                        </th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {currentCatTxns(r.code).map((t, i) => (
                                        <tr
                                          key={`${r.code}-${i}`}
                                          onClick={() =>
                                            openTxnModal(r.code, r.name, t)
                                          }
                                          style={{ cursor: "pointer" }}
                                          title="Click for details"
                                        >
                                          <td style={{ padding: "4px" }}>
                                            {t.date}
                                          </td>
                                          <td style={{ padding: "4px" }}>
                                            {t.name}
                                          </td>
                                          <td
                                            style={{
                                              padding: "4px",
                                              textAlign: "right",
                                            }}
                                          >
                                            ${fmt(t.amount)}
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                ) : (
                                  <div style={{ color: "#666" }}>
                                    No transactions in this category.
                                  </div>
                                )}
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </>
      )}

      {/* Transaction Details Modal */}
      {modalOpen && selected && (
        <div
          onClick={closeModal}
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
            role="dialog"
            aria-modal="true"
            aria-label="Transaction details"
            style={{
              width: "min(520px, 95vw)",
              background: "#fff",
              borderRadius: 12,
              padding: 16,
              boxShadow: "0 10px 30px rgba(0,0,0,0.25)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <h3 style={{ margin: 0, lineHeight: 1.2 }}>
                Transaction Details
              </h3>
              <button
                onClick={closeModal}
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

            <div style={{ marginTop: 12, display: "grid", gap: 10 }}>
              <div>
                <div style={{ fontSize: 12, color: "#666" }}>Category</div>
                <div style={{ fontWeight: 600 }}>
                  {selected.categoryName}{" "}
                  <span style={{ color: "#999" }}>
                    ({selected.categoryCode})
                  </span>
                </div>
              </div>
              <div>
                <div style={{ fontSize: 12, color: "#666" }}>Description</div>
                <div>{selected.name}</div>
              </div>
              <div style={{ display: "flex", gap: 16 }}>
                <div>
                  <div style={{ fontSize: 12, color: "#666" }}>Amount</div>
                  <div style={{ fontWeight: 700 }}>${fmt(selected.amount)}</div>
                </div>
                <div>
                  <div style={{ fontSize: 12, color: "#666" }}>Date</div>
                  <div>{selected.date}</div>
                </div>
              </div>
              {selected.pending && (
                <div style={{ color: "#b26b00", fontSize: 13 }}>Pending</div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
