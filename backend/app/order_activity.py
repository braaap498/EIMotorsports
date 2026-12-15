"""Order activity log (Inventory > History > Order activity).

One row each time somebody does something to an order:

  picked           parts scanned/taken off the shelf for the order
  label_opened     pressed "Open eBay label" (we cannot see whether a label was actually bought on eBay)
  pick_skipped     chose "Skip picking" on an eBay order and went straight to the label (the parts were NOT taken off the shelf count)
  released         an eBay line's parts were released (no longer set aside, shelf count unchanged)
  tracking_shipped tracking number entered and the order marked shipped (website and eBay)
  cancelled        a website order was cancelled (also filled in once, at startup, for website orders cancelled before this was logged)

Opening an order is NOT logged on purpose (releasing an eBay line is: it changes what is set aside).

Every row carries the sales channel ("Website", "eBay", later "Amazon"), that channel's own order number, and the EIO
number. An EIO number is made the first time an order is logged, from one shared sequence for every channel
(EIO-000001, EIO-000002, ...), and the same order always gets the same one. Adding Amazon later only means logging with
channel "Amazon".

Write rule: log_action() runs inside the caller's transaction (so the row is saved or rolled back together with the action)
but inside a savepoint, so a problem with the log can never stop a pick or a shipment.

Tables are created at startup (ensure_tables), never in a request, because creating a table commits the open transaction.
"""
import logging
from datetime import date, timedelta
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.auth import AuthUser, current_user, needs, require_route_access
from app.database import _session_factory, get_db

log = logging.getLogger(__name__)

# Used under /admin by main.py; every route here needs a @needs(...) marker or it is admin-only.
router = APIRouter(prefix="/inventory/activity", tags=["admin-order-activity"], dependencies=[Depends(require_route_access)])

ACTIONS = {
    "picked": "Picked",
    "label_opened": "Label button pressed",
    "pick_skipped": "Picking skipped",
    "released": "Released",
    "pieces_changed": "Pieces per sale changed",
    "tracking_shipped": "Tracking entered / shipped",
    "cancelled": "Order cancelled",
}
CHANNELS = ("Website", "eBay", "Amazon")
EIO_DIGITS = 6
# The automatic drop shipper logs its steps under this name (app.dropship_auto.SYSTEM_USER). It is a program, not an employee, so
# it is left out of the Employee column and the employee filter, and shown under the channel instead.
SYSTEM_EMAIL = "automatic drop ship"
_ready = False


def ensure_tables() -> None:
    """Create the two tables if they are missing. Called once at startup, on its own connection."""
    global _ready
    if _ready:
        return
    db = _session_factory()()
    try:
        db.execute(
            text(
                """
                create table if not exists order_eio (
                    seq bigint generated always as identity primary key,
                    channel text not null,
                    order_ref text not null,
                    created_at timestamptz not null default now(),
                    unique (channel, order_ref)
                )
                """
            )
        )
        db.execute(
            text(
                """
                create table if not exists order_activity (
                    id bigint generated always as identity primary key,
                    at timestamptz not null default now(),
                    user_email text,
                    action text not null,
                    channel text not null,
                    order_ref text not null,
                    eio_number text not null,
                    detail text
                )
                """
            )
        )
        db.execute(text("create index if not exists order_activity_at_idx on order_activity (at desc)"))
        db.execute(text("create index if not exists order_activity_ref_idx on order_activity (lower(order_ref))"))
        db.execute(text("create index if not exists order_activity_eio_idx on order_activity (eio_number)"))
        db.commit()
        _ready = True
        _backfill_cancelled(db)
    except Exception:
        db.rollback()
        log.exception("Could not create the order activity tables; the activity log will be skipped until the next restart")
    finally:
        db.close()


def _backfill_cancelled(db: Session) -> None:
    """Website orders cancelled before cancelling was logged get their 'Order cancelled' row (and an EIO number) here. Safe to run on
    every start: an order that already has the row is skipped. A problem here never stops startup."""
    try:
        db.execute(
            text(
                "insert into order_eio (channel, order_ref) select 'Website', o.order_number from orders o "
                "where o.status = 'cancelled' and o.cancelled_at is not null on conflict (channel, order_ref) do nothing"
            )
        )
        db.execute(
            text(
                "insert into order_activity (at, user_email, action, channel, order_ref, eio_number, detail) "
                "select o.cancelled_at, o.cancelled_by, 'cancelled', 'Website', o.order_number, "
                f"'EIO-' || repeat('0', greatest({EIO_DIGITS} - length(e.seq::text), 0)) || e.seq::text, "
                "nullif(btrim(coalesce(o.cancel_reason, '')), '') "
                "from orders o join order_eio e on e.channel = 'Website' and e.order_ref = o.order_number "
                "where o.status = 'cancelled' and o.cancelled_at is not null "
                "and not exists (select 1 from order_activity a where a.action = 'cancelled' and a.channel = 'Website' and a.order_ref = o.order_number)"
            )
        )
        db.commit()
    except Exception:
        db.rollback()
        log.exception("Could not fill in earlier cancelled orders in the order activity log; they will be tried again at the next start")


def eio_for(db: Session, channel: str, order_ref: str) -> str:
    """The EIO number of this order, made on first use."""
    db.execute(
        text("insert into order_eio (channel, order_ref) values (:c, :r) on conflict (channel, order_ref) do nothing"),
        {"c": channel, "r": order_ref},
    )
    seq = db.execute(
        text("select seq from order_eio where channel = :c and order_ref = :r"), {"c": channel, "r": order_ref}
    ).scalar()
    return f"EIO-{int(seq):0{EIO_DIGITS}d}"


def _fmt_eio(seq) -> str:
    return f"EIO-{int(seq):0{EIO_DIGITS}d}"


def eio_numbers(db: Session, pairs) -> dict:
    """{(channel, order_ref): 'EIO-000001'} for the orders on a list, making a number for any that has none yet (in the order
    given, so pass them oldest first). The same order always gets the same number, whether it is made here or when the order is
    first logged. Never raises: a list must work without it, so a problem returns what it has (or {})."""
    refs = list(dict.fromkeys((c, str(r).strip()) for c, r in pairs if c and r and str(r).strip()))
    if not refs or not _ready:
        return {}
    params = {"c": [c for c, _ in refs], "r": [r for _, r in refs]}
    try:
        db.execute(
            text(
                "insert into order_eio (channel, order_ref) select t.c, t.r from "
                "unnest(cast(:c as text[]), cast(:r as text[])) with ordinality as t(c, r, n) order by t.n "
                "on conflict (channel, order_ref) do nothing"
            ),
            params,
        )
        found = db.execute(
            text(
                "select e.channel, e.order_ref, e.seq from order_eio e "
                "join unnest(cast(:c as text[]), cast(:r as text[])) as t(c, r) on e.channel = t.c and e.order_ref = t.r"
            ),
            params,
        ).all()
        db.commit()
        return {(f.channel, f.order_ref): _fmt_eio(f.seq) for f in found}
    except Exception:
        db.rollback()
        log.exception("Could not look up EIO numbers for a list")
        return {}


def log_action(
    db: Session,
    user: Optional[AuthUser],
    action: str,
    channel: str,
    order_ref: str,
    detail: Optional[str] = None,
) -> None:
    """Add one row. Never raises: a failed log must not undo or block the real action."""
    ref = (order_ref or "").strip()
    if not ref or action not in ACTIONS or not _ready:
        return
    try:
        with db.begin_nested():
            if action == "picked":
                detail = ((detail or "") + _taken_from_other_warehouses(db)).strip()
            eio = eio_for(db, channel, ref)
            db.execute(
                text(
                    "insert into order_activity (user_email, action, channel, order_ref, eio_number, detail) "
                    "values (:u, :a, :c, :r, :e, :d)"
                ),
                {"u": (user.email if user else None), "a": action, "c": channel, "r": ref, "e": eio, "d": (detail or None) and detail[:500]},
            )
    except Exception:
        log.exception("Could not write the order activity log (%s %s %s)", action, channel, ref)


def _taken_from_other_warehouses(db: Session) -> str:
    """' Taken from Reno: ei-0001 x3' when this same transaction had to draw on another warehouse (the main one ran out)."""
    try:
        rows = db.execute(
            text(
                "select w.name, coalesce(p.sku_display, '#' || p.id::text) as sku, sum(-l.delta) as n "
                "from warehouse_stock_log l join warehouses w on w.id = l.warehouse_id join products p on p.id = l.product_id "
                "where l.txid = txid_current() and l.delta < 0 group by w.name, p.id, p.sku_display order by w.name, p.id"
            )
        ).all()
    except Exception:
        return ""
    if not rows:
        return ""
    by: dict[str, list[str]] = {}
    for r in rows:
        by.setdefault(r.name, []).append(f"{r.sku} x{int(r.n)}")
    return " | " + "; ".join(f"Taken from {name}: {', '.join(items)}" for name, items in by.items())


def parts_summary(db: Session, qty_by_product: dict) -> str:
    """'ei-0001 x2, ei-0042 x1' for a pick (qty_by_product is {product_id: units})."""
    if not qty_by_product:
        return ""
    try:
        rows = db.execute(
            text("select id, coalesce(sku_display, '#' || id::text) as sku from products where id = any(cast(:ids as bigint[]))"),
            {"ids": sorted(int(i) for i in qty_by_product)},
        ).all()
        sku = {r.id: r.sku for r in rows}
        return ", ".join(f"{sku.get(int(p), '#' + str(p))} x{int(q)}" for p, q in qty_by_product.items())[:480]
    except Exception:
        return ""


# --------------------------------------------------------------------------
# endpoints
# --------------------------------------------------------------------------
class LabelIn(BaseModel):
    channel: str = Field("eBay", max_length=20)
    order_ref: str = Field(..., min_length=1, max_length=100)


@router.post("/label-opened")
@needs("inventory.ship")
def label_opened(body: LabelIn, db: Session = Depends(get_db), user: AuthUser = Depends(current_user)):
    """Someone pressed the button that opens the shipping label page."""
    channel = body.channel if body.channel in CHANNELS else "eBay"
    log_action(db, user, "label_opened", channel, body.order_ref, "Opened the label page")
    db.commit()
    return {"ok": True}


@router.post("/pick-skipped")
@needs("inventory.ship")
def pick_skipped(body: LabelIn, db: Session = Depends(get_db), user: AuthUser = Depends(current_user)):
    """Someone chose to skip picking and go straight to the label. The parts stay set aside, so the shelf count is unchanged
    until somebody picks the order later; this row is how a manager can see it happened and who did it."""
    channel = body.channel if body.channel in CHANNELS else "eBay"
    log_action(db, user, "pick_skipped", channel, body.order_ref, "Skipped picking; went straight to the label (parts not scanned out)")
    db.commit()
    return {"ok": True}


def _names() -> dict[str, str]:
    try:
        from app.admin_purchase_orders import _staff_names

        return _staff_names()
    except Exception:
        return {}


# The EIO number shown in the list is worked out from the order's number in order_eio, NOT read from the text saved with the
# row, so an old row always shows the current EIO-000001 form. A row with no entry in order_eio shows what was saved with it.
_EIO_SQL = f"coalesce('EIO-' || repeat('0', greatest({EIO_DIGITS} - length(e.seq::text), 0)) || e.seq::text, a.eio_number)"
_ACTIVITY_FROM = "from order_activity a left join order_eio e on e.channel = a.channel and e.order_ref = a.order_ref"

# what each column heading sorts by (a fixed list, so nothing the browser sends ever reaches the SQL)
_ACTIVITY_SORTS = {
    "date": "a.at",
    "employee": "lower(a.user_email)",
    "action": "a.action",
    "eio": _EIO_SQL,
    "channel": "a.channel",
    "order": "a.order_ref",
    "detail": "a.detail",
}


def _activity_widths(db: Session, clause: str, params: dict, names: dict) -> dict:
    """How many characters the widest entry of each column needs, over EVERYTHING the filters match (not just this page), so the
    screen can give each column one fixed width and the columns do not change size from page to page. Never raises."""
    try:
        r = db.execute(
            text(
                "select max(length(a.order_ref)) as ref, max(length(a.detail)) as detail, max(length(a.channel)) as channel, "
                "coalesce(bool_or(lower(btrim(a.user_email)) = :sys), false) as any_auto, "
                f"array_agg(distinct a.action) as actions, array_agg(distinct lower(btrim(a.user_email))) as emails {_ACTIVITY_FROM} {clause}"
            ),
            {**params, "sys": SYSTEM_EMAIL},
        ).first()
    except Exception:
        log.exception("Could not measure the order activity columns")
        return {}
    emp = 0
    for em in (r.emails or []):
        if not em or em == SYSTEM_EMAIL:
            continue
        name = names.get(em) or (em.split("@")[0] or em)
        emp = max(emp, len(name), len(em))
    return {
        "employee": emp,
        "action": max([len(ACTIONS.get(x, x)) for x in (r.actions or []) if x] or [0]),
        "channel": max(int(r.channel or 0), len("Automatic (Dropship)") if r.any_auto else 0),
        "order": int(r.ref or 0),
        "detail": min(int(r.detail or 0), 70),  # a very long note wraps instead of making the column huge
    }


@router.get("/employees")
@needs("inventory.receive", "inventory.ship", "inventory.barcodes", "inventory.adjust")
def activity_employees(db: Session = Depends(get_db)):
    """Everyone who appears in the Employee column of the log (anyone with at least one row), for the employee filter."""
    rows = db.execute(
        text(
            "select lower(btrim(user_email)) as email from order_activity "
            "where nullif(btrim(user_email), '') is not null and lower(btrim(user_email)) <> :sys group by 1"
        ),
        {"sys": SYSTEM_EMAIL},
    ).all()
    names = _names()
    items = [
        {"email": r.email, "employee": names.get(r.email) or (r.email.split("@")[0] or r.email)}
        for r in rows
    ]
    items.sort(key=lambda i: (i["employee"].lower(), i["email"]))
    return {"items": items}


@router.get("")
@needs("inventory.receive", "inventory.ship", "inventory.barcodes", "inventory.adjust")
def activity(
    q: Optional[str] = Query(None, max_length=100),
    employee: Optional[str] = Query(None, max_length=200),
    action: Optional[str] = Query(None, max_length=30),
    channel: Optional[str] = Query(None, max_length=20),
    date_from: str = Query("", max_length=10),
    date_to: str = Query("", max_length=10),
    sort: str = Query("date", max_length=12),
    dir: str = Query("desc", max_length=4),
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    db: Session = Depends(get_db),
):
    """Newest first unless sort / dir say otherwise. q matches the EIO number, the channel's own order number, or the employee's email.
    employee (an email from /employees) keeps only that person's rows.
    date_from / date_to (YYYY-MM-DD, both days included) keep only what happened between them."""
    if action and action not in ACTIONS:
        raise HTTPException(400, "Unknown action")
    where, params = [], {"limit": limit, "offset": offset}
    term = (q or "").strip()
    if term:
        params["q"] = f"%{term.replace('%', '').replace('_', '')}%"
        where.append(f"({_EIO_SQL} ilike :q or a.eio_number ilike :q or a.order_ref ilike :q or a.user_email ilike :q or a.detail ilike :q)")
    emp = (employee or "").strip().lower()
    if emp:  # exactly one person from the Employee column (their email), not a text match on the details
        where.append("lower(btrim(a.user_email)) = :emp")
        params["emp"] = emp
    if action:
        where.append("a.action = :action")
        params["action"] = action
    if channel:
        where.append("a.channel = :channel")
        params["channel"] = channel
    for key, raw, op in (("df", date_from, ">="), ("dt", date_to, "<")):
        if raw.strip():
            try:
                d = date.fromisoformat(raw.strip())
            except ValueError:
                raise HTTPException(422, "Dates must look like 2026-11-07.")
            params[key] = d if key == "df" else d + timedelta(days=1)  # "to" includes the whole last day
            where.append(f"a.at {op} :{key}")
    clause = ("where " + " and ".join(where)) if where else ""
    col = _ACTIVITY_SORTS.get(sort, _ACTIVITY_SORTS["date"])
    direction = "asc" if dir == "asc" else "desc"
    total = db.execute(text(f"select count(*) {_ACTIVITY_FROM} {clause}"), params).scalar() or 0
    rows = db.execute(
        text(
            f"select a.id, a.at, a.user_email, a.action, a.channel, a.order_ref, {_EIO_SQL} as eio_number, a.detail {_ACTIVITY_FROM} {clause} "
            f"order by {col} {direction} nulls last, a.at desc, a.id desc limit :limit offset :offset"
        ),
        params,
    ).all()
    names = _names()
    widths = _activity_widths(db, clause, params, names)
    items = []
    for r in rows:
        email = r.user_email
        auto = (email or "").strip().lower() == SYSTEM_EMAIL
        items.append(
            {
                "id": r.id,
                "at": r.at,
                "employee": None if auto else (names.get((email or "").strip().lower()) or ((email or "").split("@")[0] or None)),
                "email": None if auto else email,
                "automatic": auto,
                "action": r.action,
                "action_label": ACTIONS.get(r.action, r.action),
                "channel": r.channel,
                "order_ref": r.order_ref,
                "eio_number": r.eio_number,
                "detail": r.detail,
            }
        )
    return {"items": items, "total": int(total), "widths": widths}
