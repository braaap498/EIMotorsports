"""USPS commercial rates and a per-product shipping quote for the batch listing tool.

What it does: for ONE product, from its own weight and box size (products.weight_oz, length_in, width_in, height_in), it works out
what USPS Ground Advantage, Priority Mail and Priority Mail Express cost to a chosen zone, and from that the Priority and Express
prices to put on a listing whose first service is free: the faster service's cost minus the Ground Advantage cost, plus a margin,
rounded up to .99. Every product gets its own numbers. A product with no weight or box size gets NO numbers (the batch page asks
for them by hand); nothing is guessed.

The rates are not in the code. They live in the table usps_rates (service, zone, lb, cents) and are loaded from USPS's own price
list, Notice 123 (a PDF on pe.usps.com), with load_notice(). USPS changes them twice a year and adds temporary holiday prices, so
reload the PDF when they change: the batch page shows which price list is loaded and when.

What it prices: the COMMERCIAL prices of the three services by whole pound (1 to 70 lb), zones 1 to 9. It does not use the cubic
prices or the under-1-lb Ground Advantage steps (both can be cheaper, so the quote errs high, not low). Dimensional weight is applied
over 1,728 cubic inches (cubic inches / 166, rounded up) and the nonstandard-length and size fees are added. Parcels over 108 inches
length plus girth are refused. NOT VERIFIED against a real label: your actual cost depends on who ships and at what rates (Automatic
Distributors may use UPS or its own contract), so treat the quote as a USPS-based estimate.
"""
import base64
import io
import math
import re
from typing import Optional

from sqlalchemy import text
from sqlalchemy.orm import Session

SERVICES = ("ground", "priority", "express")
LABELS = {"ground": "USPS Ground Advantage", "priority": "Priority Mail", "express": "Priority Mail Express"}
MAX_LB = 70

# Notice 123 footnotes, commercial prices (October 2026): add this when the longest side is over 22 up to 30 in, over 30 in, and when
# the parcel is over 2 cubic feet (3,456 cubic inches). Recheck these when the price list is reloaded.
NONSTANDARD = {"ground": (4.50, 10.00, 21.00), "priority": (4.50, 21.00, 35.00), "express": (4.50, 21.00, 35.00)}

_TABLES_OK = False


def ensure_tables(db: Session) -> None:
    global _TABLES_OK
    if _TABLES_OK:
        return
    db.execute(text("create table if not exists usps_rates (service text not null, zone integer not null, lb integer not null, "
                    "cents integer not null, primary key (service, zone, lb))"))
    db.execute(text("create table if not exists usps_rate_meta (id integer primary key, label text not null default '', "
                    "loaded_at timestamp not null default CURRENT_TIMESTAMP)"))
    db.commit()
    _TABLES_OK = True


# --------------------------------------------------------------------------
# reading Notice 123
# --------------------------------------------------------------------------
_PRICE = r"\$?\d{1,3}(?:,\d{3})*\.\d{2}"
_ROW = re.compile(rf"^\s*(\d{{1,2}})\s+((?:{_PRICE}\s+){{8}}{_PRICE})\s*$")
_COMM_LETTERS = re.compile(r"^commercial\W*\s*letters", re.I)
_COMM_PARCELS = re.compile(r"^commercial\W*\s*parcels\s*$", re.I)


def _cents(s: str) -> int:
    return int(round(float(s.replace("$", "").replace(",", "")) * 100))


def parse_notice(raw: str) -> tuple[dict[tuple[str, int, int], int], str]:
    """({(service, zone, lb): cents}, label) from the text of Notice 123. Only the three commercial weight tables are read:
    Priority Mail Express and Priority Mail (under "Commercial - Letters, Large Envelopes & Parcels") and USPS Ground Advantage
    (under "Commercial - Parcels"). Rows whose weight is a whole pound (1 to 70) with nine prices are taken; the half-pound row, the
    ounce rows and the cubic tables are skipped on purpose."""
    out: dict[tuple[str, int, int], int] = {}
    section: Optional[str] = None
    await_: Optional[str] = None            # "letters": the next line names the service; "ground": the next line must be USPS Ground Advantage
    lines = [ln.strip() for ln in raw.replace("\r", "\n").split("\n")]
    for ln in lines:
        if not ln:
            continue
        if _COMM_LETTERS.match(ln):
            section, await_ = None, "letters"
            continue
        if _COMM_PARCELS.match(ln):
            section, await_ = None, "ground"
            continue
        if await_ == "letters":
            low = ln.lower()
            if low == "priority mail express":
                section, await_ = "express", None
                continue
            if low == "priority mail":
                section, await_ = "priority", None
                continue
        if await_ == "ground" and ln.lower() == "usps ground advantage":
            section, await_ = "ground", None
            continue
        if re.match(r"^(retail|commercial|pmod|open & distribute|priority mail express international)", ln, re.I):
            section, await_ = None, None     # a different table starts here
            continue
        if section:
            m = _ROW.match(ln)
            if m:
                lb = int(m.group(1))
                prices = [_cents(p) for p in re.findall(_PRICE, m.group(2))]
                if 1 <= lb <= MAX_LB and len(prices) == 9:
                    for z, c in enumerate(prices, 1):
                        out[(section, z, lb)] = c
    eff = re.search(r"Effective\s+([A-Z][a-z]+\s+\d{1,2},\s+\d{4})", raw)
    label = f"USPS Notice 123, effective {eff.group(1)}" if eff else "USPS Notice 123"
    return out, label


def _complete(rates: dict) -> list[str]:
    """What is missing from a parsed price list (empty when every service has every pound and zone)."""
    bad = []
    for s in SERVICES:
        have = sum(1 for z in range(1, 10) for lb in range(1, MAX_LB + 1) if (s, z, lb) in rates)
        if have != 9 * MAX_LB:
            bad.append(f"{LABELS[s]}: found {have} of {9 * MAX_LB} prices")
    return bad


def pdf_text(data: bytes) -> str:
    try:
        from pypdf import PdfReader
    except Exception:
        raise ValueError("PDF reading isn't installed on the server: add pypdf to requirements.txt, or paste the price list text instead.")
    reader = PdfReader(io.BytesIO(data))
    return "\n".join((p.extract_text() or "") for p in reader.pages)


def load_notice(db: Session, pdf_b64: Optional[str], raw_text: Optional[str]) -> dict:
    """Read Notice 123 (a PDF as base64, or its text) and replace the saved rates. Nothing is changed unless all three services are complete."""
    ensure_tables(db)
    if pdf_b64:
        try:
            raw = pdf_text(base64.b64decode(pdf_b64, validate=False))
        except ValueError:
            raise
        except Exception as e:
            raise ValueError(f"That file could not be read as a PDF: {e}")
    else:
        raw = raw_text or ""
    rates, label = parse_notice(raw)
    bad = _complete(rates)
    if bad:
        raise ValueError("That does not look like the full USPS price list (Notice 123), so nothing was changed. " + "; ".join(bad) + ".")
    db.execute(text("delete from usps_rates"))
    db.execute(text("insert into usps_rates (service, zone, lb, cents) values (:s, :z, :l, :c)"),
               [{"s": s, "z": z, "l": lb, "c": c} for (s, z, lb), c in rates.items()])
    db.execute(text("delete from usps_rate_meta"))
    db.execute(text("insert into usps_rate_meta (id, label) values (1, :l)"), {"l": label})
    db.commit()
    return {"label": label, "prices": len(rates)}


def status(db: Session) -> dict:
    ensure_tables(db)
    r = db.execute(text("select label, loaded_at from usps_rate_meta where id = 1")).first()
    if not r:
        return {"loaded": False, "label": "", "loaded_at": None}
    return {"loaded": True, "label": r.label, "loaded_at": str(r.loaded_at)[:10]}


# --------------------------------------------------------------------------
# the quote
# --------------------------------------------------------------------------
def _up99(x: float) -> float:
    """Round up to the next price ending in .99 (14.84 -> 14.99, 15.00 -> 15.99)."""
    return round(math.ceil(round(x, 6) - 0.99) + 0.99, 2)


def _fail(reason: str, **extra) -> dict:
    return {"ok": False, "reason": reason, **extra}


def quote(db: Session, product_id: int, zone: int = 8, margin: float = 1.0, percent: float = 0.0) -> dict:
    ensure_tables(db)
    p = db.execute(text("select weight_oz, length_in, width_in, height_in, list_price from products where id = :p"), {"p": product_id}).first()
    if not p:
        return _fail("The product was not found.")
    miss = [n for n, v in (("weight", p.weight_oz), ("length", p.length_in), ("width", p.width_in), ("height", p.height_in)) if not v or float(v) <= 0]
    if miss:
        return _fail(f"The product has no {', '.join(miss)} on file, so its shipping cannot be worked out.")
    oz = float(p.weight_oz)
    dims = sorted((float(p.length_in), float(p.width_in), float(p.height_in)), reverse=True)
    length, girth = dims[0], 2 * (dims[1] + dims[2])
    base = {"weight_oz": round(oz, 2), "dims": [round(d, 2) for d in dims], "zone": zone,
            "item_price": float(p.list_price) if p.list_price is not None else None}
    if length + girth > 108:
        return _fail(f"The box is {length:g} in long with {girth:g} in girth, over USPS's 108 in length plus girth limit for these prices.", **base)
    volume = dims[0] * dims[1] * dims[2]
    actual_lb = max(1, math.ceil(round(oz / 16, 6)))
    dim_lb = math.ceil(volume / 166) if volume > 1728 else 0
    lb = max(actual_lb, dim_lb)
    if lb > MAX_LB:
        return _fail(f"Billed weight is {lb} lb, over the {MAX_LB} lb the price table covers.", **base)
    rows = db.execute(text("select service, cents from usps_rates where zone = :z and lb = :l"), {"z": zone, "l": lb}).all()
    cost = {r.service: r.cents / 100 for r in rows}
    if any(s not in cost for s in SERVICES):
        return _fail("The USPS rates are not loaded yet. Load the USPS price list (Notice 123) on the first page of this tool.", **base)
    notes = []
    for s in SERVICES:
        f1, f2, f3 = NONSTANDARD[s]
        add = (f1 if 22 < length <= 30 else f2 if length > 30 else 0) + (f3 if volume > 3456 else 0)
        if add:
            cost[s] = round(cost[s] + add, 2)
            if s == "ground":
                notes.append(f"Added ${add:.2f} for a long or large box.")
    ground = cost["ground"]
    out = {
        "ok": True, **base, "billable_lb": lb, "billed_by": "dimensional weight" if dim_lb > actual_lb else "scale weight",
        "ground": ground, "priority_cost": cost["priority"], "express_cost": cost["express"],
        "margin": margin, "percent": percent,
    }
    for s in ("priority", "express"):
        # the upgrade (what the service costs above Ground Advantage, which is the free one), plus the percentage, plus the flat margin
        price = _up99(max(cost[s] - ground, 0) * (1 + percent / 100) + margin)
        out[s] = f"{price:.2f}"
    out["prices"] = {"priority": out["priority"], "priority_extra": out["priority"], "express": out["express"], "express_extra": out["express"]}
    out["notes"] = notes
    out["rates"] = status(db)["label"]
    return out
