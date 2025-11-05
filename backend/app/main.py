from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from dotenv import load_dotenv
from cryptography.fernet import Fernet, InvalidToken
from collections import defaultdict
import httpx, os, datetime, sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import List, Dict, Any, Tuple
import csv, io, time

# Load .env
load_dotenv()

PLAID_CLIENT_ID = os.getenv("PLAID_CLIENT_ID")
PLAID_SECRET = os.getenv("PLAID_SECRET")
PLAID_ENV = os.getenv("PLAID_ENV", "sandbox")
PLAID_HOST = f"https://{PLAID_ENV}.plaid.com"
FRONTEND_ORIGIN = os.getenv("FRONTEND_ORIGIN", "http://localhost:3000")
ENCRYPTION_KEY = os.getenv("ENCRYPTION_KEY")
DB_PATH = os.getenv("DB_PATH", "./data.db")

if not PLAID_CLIENT_ID or not PLAID_SECRET:
    raise RuntimeError("Missing PLAID_CLIENT_ID or PLAID_SECRET in .env")
if not ENCRYPTION_KEY:
    raise RuntimeError("Missing ENCRYPTION_KEY in .env")

fernet = Fernet(ENCRYPTION_KEY.encode() if isinstance(ENCRYPTION_KEY, str) else ENCRYPTION_KEY)

# -------------------- SQLite helpers --------------------
Path(DB_PATH).parent.mkdir(parents=True, exist_ok=True)

def init_db():
    with sqlite3.connect(DB_PATH) as conn:
        # Access token storage
        conn.execute("""
        CREATE TABLE IF NOT EXISTS secrets (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            access_token BLOB,
            item_id TEXT,
            institution_name TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        )""")
        # Budgets keyed by PLAID category code (e.g., FOOD_AND_DRINK)
        conn.execute("""
        CREATE TABLE IF NOT EXISTS budgets (
            code TEXT PRIMARY KEY,
            amount REAL NOT NULL CHECK(amount >= 0)
        )""")
        conn.commit()

@contextmanager
def db():
    conn = sqlite3.connect(DB_PATH)
    try:
        yield conn
    finally:
        conn.close()

def save_access_token(access_token: str, item_id: str, institution_name: str | None):
    enc = fernet.encrypt(access_token.encode("utf-8"))
    with db() as conn:
        conn.execute("DELETE FROM secrets WHERE id = 1")
        conn.execute(
            "INSERT INTO secrets (id, access_token, item_id, institution_name) VALUES (1, ?, ?, ?)",
            (enc, item_id, institution_name),
        )
        conn.commit()

def load_access_token() -> dict | None:
    with db() as conn:
        cur = conn.execute("SELECT access_token, item_id, institution_name FROM secrets WHERE id = 1")
        row = cur.fetchone()
    if not row:
        return None
    enc, item_id, inst = row
    try:
        token = fernet.decrypt(enc).decode("utf-8")
    except InvalidToken:
        return None
    return {"access_token": token, "item_id": item_id, "institution_name": inst}

def clear_access_token():
    with db() as conn:
        conn.execute("DELETE FROM secrets WHERE id = 1")
        conn.commit()

# -------------------- FastAPI app --------------------
app = FastAPI(title="Simple Budget API")
app.add_middleware(
    CORSMiddleware,
    allow_origins=[FRONTEND_ORIGIN],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

class LinkToken(BaseModel):
    link_token: str

class PublicTokenIn(BaseModel):
    public_token: str

@app.on_event("startup")
def _startup():
    init_db()

# -------------------- Category formatting --------------------
_SMALL_WORDS = {"and","or","of","the","in","on","to","for","a","an","at","by","from","with"}

def pretty_category(code: str) -> str:
    """
    Convert PLAID_CATEGORY_CODE like 'RENT_AND_UTILITIES' -> 'Rent and Utilities'
    """
    if not code:
        return "Uncategorized"
    parts = code.strip().replace("-", "_").split("_")
    words = []
    for i, p in enumerate(parts):
        w = p.lower()
        if i > 0 and w in _SMALL_WORDS:
            words.append(w)
        else:
            words.append(w.capitalize())
    return " ".join(words)

# -------------------- Plaid Link --------------------
@app.post("/create_link_token", response_model=LinkToken)
async def create_link_token():
    async with httpx.AsyncClient() as client:
        r = await client.post(f"{PLAID_HOST}/link/token/create", json={
            "client_id": PLAID_CLIENT_ID,
            "secret": PLAID_SECRET,
            "client_name": "Simple Budget App",
            "products": ["transactions"],
            "country_codes": ["US"],
            "language": "en",
            "user": {"client_user_id": "demo_user"},
        })
        if r.status_code != 200:
            raise HTTPException(r.status_code, r.text)
        return {"link_token": r.json()["link_token"]}

@app.post("/exchange_public_token")
async def exchange_public_token(data: PublicTokenIn):
    async with httpx.AsyncClient() as client:
        r = await client.post(f"{PLAID_HOST}/item/public_token/exchange", json={
            "client_id": PLAID_CLIENT_ID,
            "secret": PLAID_SECRET,
            "public_token": data.public_token,
        })
        r.raise_for_status()
        out = r.json()
        access_token = out["access_token"]
        item_id = out["item_id"]

        # optional institution lookup
        try:
            ir = await client.post(f"{PLAID_HOST}/item/get", json={
                "client_id": PLAID_CLIENT_ID,
                "secret": PLAID_SECRET,
                "access_token": access_token,
            })
            inst_name = None
            if ir.status_code == 200:
                item = ir.json().get("item", {})
                inst_name = item.get("institution_id")
        except Exception:
            inst_name = None

        save_access_token(access_token, item_id, inst_name)
        return {"ok": True, "item_id": item_id, "institution": inst_name}

@app.get("/me/connection")
def connection_status():
    data = load_access_token()
    return {"connected": bool(data), "institution": (data or {}).get("institution_name")}

@app.post("/unlink")
def unlink():
    clear_access_token()
    return {"ok": True}

# -------------------- Helpers --------------------
RangeKey = str  # '7d' | '14d' | '30d' | 'mtd'

def _date_range_for(range_key: RangeKey) -> Tuple[datetime.date, datetime.date]:
    today = datetime.date.today()
    if range_key == "mtd":
        start = today.replace(day=1)
    elif range_key.endswith("d") and range_key[:-1].isdigit():
        start = today - datetime.timedelta(days=int(range_key[:-1]))
    else:
        raise HTTPException(400, "Invalid range. Use 7d,14d,30d,mtd.")
    return start, today

def _pick_category_code(txn: Dict[str, Any]) -> str:
    pfc = txn.get("personal_finance_category") or {}
    primary = pfc.get("primary")
    if primary:
        return str(primary)
    cats = txn.get("category") or []
    if cats:
        return str(cats[0]).upper().replace(" ", "_")
    return "UNCATEGORIZED"

async def _fetch_all_transactions(access_token: str, start: datetime.date, end: datetime.date) -> List[Dict[str, Any]]:
    all_txns: List[Dict[str, Any]] = []
    offset = 0
    count = 500
    async with httpx.AsyncClient(timeout=30.0) as client:
        while True:
            payload = {
                "client_id": PLAID_CLIENT_ID,
                "secret": PLAID_SECRET,
                "access_token": access_token,
                "start_date": str(start),
                "end_date": str(end),
                "options": {"count": count, "offset": offset},
            }
            r = await client.post(f"{PLAID_HOST}/transactions/get", json=payload)
            r.raise_for_status()
            body = r.json()
            txns = body.get("transactions", [])
            all_txns.extend(txns)
            total = body.get("total_transactions", len(all_txns))
            if len(all_txns) >= total:
                break
            offset += count
    return all_txns

def _bundle_for_ranges(txns: List[Dict[str, Any]], ranges: List[RangeKey], exclude_pending: bool = True):
    today = datetime.date.today()
    result = {"ranges": {}, "meta": {}}
    window_start = min(datetime.date.fromisoformat(t.get("date")) for t in txns) if txns else today
    window_end = max(datetime.date.fromisoformat(t.get("date")) for t in txns) if txns else today

    norm = []
    for t in txns:
        try:
            d = datetime.date.fromisoformat(t.get("date"))
        except Exception:
            continue
        code = _pick_category_code(t)
        norm.append({
            "date": d,
            "name": t.get("name"),
            "amount": float(t.get("amount", 0)),
            "pending": bool(t.get("pending", False)),
            "code": code,                          # canonical code
            "name_pretty": pretty_category(code),  # display name
        })

    for rk in ranges:
        start, end = _date_range_for(rk)
        filtered = [x for x in norm if (start <= x["date"] <= end) and (not exclude_pending or not x["pending"])]
        spend = [x for x in filtered if x["amount"] > 0]

        bucket = defaultdict(lambda: {"spent": 0.0, "count": 0, "name": ""})
        cat_lists: Dict[str, List[Dict[str, Any]]] = defaultdict(list)  # keyed by code
        for x in spend:
            code = x["code"]
            bucket[code]["spent"] += x["amount"]
            bucket[code]["count"] += 1
            bucket[code]["name"] = x["name_pretty"]
            cat_lists[code].append({
                "date": x["date"].isoformat(),
                "name": x["name"],
                "amount": round(x["amount"], 2),
                "pending": x["pending"],
            })
        rows = [{
            "code": k,
            "name": v["name"] or pretty_category(k),
            "spent": round(v["spent"], 2),
            "count": v["count"]
        } for k, v in bucket.items()]
        rows.sort(key=lambda it: it["spent"], reverse=True)

        result["ranges"][rk] = {
            "total_spent": round(sum(r["spent"] for r in rows), 2),
            "rows": rows,                # [{code, name, spent, count}]
            "categories": cat_lists,     # { code: [txns...] }
        }

    result["meta"] = {
        "count": len(norm),
        "window_start": window_start.isoformat(),
        "window_end": window_end.isoformat(),
    }
    return result

# -------------------- Spending endpoints --------------------
@app.get("/spending")
async def spending(range: str = "7d"):
    data = load_access_token()
    if not data:
        raise HTTPException(400, "No linked bank. Connect first.")
    access_token = data["access_token"]
    start, end = _date_range_for(range)
    txns = await _fetch_all_transactions(access_token, start, end)
    total = sum(float(t.get("amount", 0)) for t in txns if float(t.get("amount", 0)) > 0 and not t.get("pending", False))
    return {"spent": round(total, 2), "count": len(txns), "range": range}

@app.get("/spending_breakdown")
async def spending_breakdown(range: str = "7d", exclude_pending: bool = True):
    data = load_access_token()
    if not data:
        raise HTTPException(400, "No linked bank. Connect first.")
    access_token = data["access_token"]
    start, end = _date_range_for(range)
    txns = await _fetch_all_transactions(access_token, start, end)

    bucket = defaultdict(lambda: {"spent": 0.0, "count": 0})
    for t in txns:
        if exclude_pending and t.get("pending"):
            continue
        amt = float(t.get("amount", 0))
        if amt > 0:
            code = _pick_category_code(t)
            bucket[code]["spent"] += amt
            bucket[code]["count"] += 1
    rows = [{"code": k, "name": pretty_category(k), "spent": round(v["spent"], 2), "count": v["count"]} for k, v in bucket.items()]
    rows.sort(key=lambda x: x["spent"], reverse=True)
    return {"range": range, "total_spent": round(sum(r["spent"] for r in rows), 2), "rows": rows}

@app.get("/category_transactions")
async def category_transactions(category: str, range: str = "7d", exclude_pending: bool = True):
    """
    'category' must be the category CODE key (e.g., 'RENT_AND_UTILITIES')
    """
    data = load_access_token()
    if not data:
        raise HTTPException(400, "No linked bank. Connect first.")
    access_token = data["access_token"]
    start, end = _date_range_for(range)
    txns = await _fetch_all_transactions(access_token, start, end)

    out: List[Dict[str, Any]] = []
    for t in txns:
        if exclude_pending and t.get("pending"):
            continue
        amt = float(t.get("amount", 0))
        if amt <= 0:
            continue
        code = _pick_category_code(t)
        if code == category:
            out.append({
                "date": t.get("date"),
                "name": t.get("name"),
                "amount": round(amt, 2),
                "pending": bool(t.get("pending", False)),
            })
    out.sort(key=lambda x: x["date"] or "", reverse=True)
    return {"category_code": category, "category_name": pretty_category(category), "range": range, "transactions": out}

@app.get("/spending_bundle")
async def spending_bundle(window_days: int = 90, exclude_pending: bool = True):
    data = load_access_token()
    if not data:
        raise HTTPException(400, "No linked bank. Connect first.")
    access_token = data["access_token"]

    today = datetime.date.today()
    start = today - datetime.timedelta(days=max(window_days, 30))
    txns = await _fetch_all_transactions(access_token, start, today)
    bundle = _bundle_for_ranges(txns, ["7d", "14d", "30d", "mtd"], exclude_pending=exclude_pending)
    return bundle

# -------------------- PFC categories --------------------
PFC_CSV_URL = "https://plaid.com/documents/transactions-personal-finance-category-taxonomy.csv"
_PFC_CACHE = {"ts": 0.0, "primary_rows": []}
_PFC_TTL_SECONDS = 24 * 60 * 60  # 1 day

async def _load_pfc_categories(force: bool = False):
    now = time.time()
    if (not force) and (now - _PFC_CACHE["ts"] < _PFC_TTL_SECONDS) and _PFC_CACHE["primary_rows"]:
        return
    async with httpx.AsyncClient(timeout=20.0) as client:
        r = await client.get(PFC_CSV_URL)
        r.raise_for_status()
        text = r.text
    reader = csv.DictReader(io.StringIO(text))
    rows = []
    for row in reader:
        p = (row.get("PRIMARY") or "").strip()
        d = (row.get("DETAILED") or "").strip()
        desc = (row.get("DESCRIPTION") or "").strip()
        if p:
            rows.append({"primary": p, "detailed": d, "description": desc})
    _PFC_CACHE["primary_rows"] = rows
    _PFC_CACHE["ts"] = time.time()

@app.get("/categories/pfc")
async def categories_pfc(level: str = "primary", refresh: bool = False):
    """
    level=primary  -> [{"code":"FOOD_AND_DRINK","name":"Food and Drink"}, ...]
    level=detailed -> [{"primary_code":...,"primary_name":...,"code":...,"name":...,"description":...}, ...]
    """
    await _load_pfc_categories(force=bool(refresh))
    rows = _PFC_CACHE["primary_rows"]
    if level == "primary":
        seen = set()
        out = []
        for r in rows:
            code = r["primary"]
            if code in seen:
                continue
            seen.add(code)
            out.append({"code": code, "name": pretty_category(code)})
        out.sort(key=lambda x: x["name"])
        return {"level": "primary", "categories": out}
    elif level == "detailed":
        out = []
        for r in rows:
            p = r["primary"]
            d = r["detailed"]
            if p and d:
                out.append({
                    "primary_code": p,
                    "primary_name": pretty_category(p),
                    "code": d,
                    "name": pretty_category(d),
                    "description": r.get("description","")
                })
        out.sort(key=lambda x: (x["primary_name"], x["name"]))
        return {"level": "detailed", "categories": out}
    else:
        raise HTTPException(400, "level must be 'primary' or 'detailed'")

# -------------------- NEW: Budgets API (server-side persistence) --------------------
class BudgetsIn(BaseModel):
    budgets: Dict[str, float]  # { "FOOD_AND_DRINK": 450.0, ... }

@app.get("/budgets")
def get_budgets():
    with db() as conn:
        cur = conn.execute("SELECT code, amount FROM budgets")
        rows = cur.fetchall()
    out = {code: float(amount) for (code, amount) in rows}
    return {"budgets": out}

@app.put("/budgets")
def put_budgets(data: BudgetsIn):
    # Replace entire budget map with provided values
    with db() as conn:
        conn.execute("DELETE FROM budgets")
        for code, amount in data.budgets.items():
            if amount is None or amount < 0:
                continue
            conn.execute("INSERT OR REPLACE INTO budgets (code, amount) VALUES (?, ?)", (code, float(amount)))
        conn.commit()
    return {"ok": True}
