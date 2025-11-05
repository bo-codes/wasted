import Link from "next/link";
import "./globals.css";

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, sans-serif",
        }}
      >
        <header
          style={{
            position: "sticky",
            top: 0,
            background: "#111",
            color: "#fff",
            padding: "12px 16px",
            zIndex: 1,
          }}
        >
          <nav
            style={{
              display: "flex",
              gap: 16,
              alignItems: "center",
              maxWidth: 980,
              margin: "0 auto",
            }}
          >
            <div style={{ fontWeight: 700 }}>Simple Budget</div>
            <div style={{ display: "flex", gap: 12 }}>
              <Link
                href="/transactions"
                style={{ color: "#fff", textDecoration: "none" }}
              >
                Transactions
              </Link>
              <Link
                href="/budget"
                style={{ color: "#fff", textDecoration: "none" }}
              >
                Budget
              </Link>
            </div>
          </nav>
        </header>
        <main style={{ maxWidth: 980, margin: "0 auto", padding: 20 }}>
          {children}
        </main>
      </body>
    </html>
  );
}
