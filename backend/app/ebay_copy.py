"""
"Sell similar": copy a live eBay listing into a NEW listing (Trading API, AddFixedPriceItem).

Mounted at /admin/ebay-copy/* (owner/admin only).

  GET    ""               the drafts in progress (newest first), so none gets lost
  POST   /create          {store, item_id}  read the listing from eBay and save a copy as a DRAFT on the website only
  GET    /{id}            the draft
  PUT    /{id}            save edits to the draft (nothing goes to eBay)
  DELETE /{id}            throw the draft away
  POST   /{id}/preview    asks eBay to CHECK the new listing (VerifyAddFixedPriceItem): nothing is listed, nothing is paid;
                          returns eBay's errors, warnings and the fees it would charge, plus a fingerprint
  POST   /{id}/list       lists it for real, only if (a) the store's live-push switch is ON and (b) it is the very same
                          listing that was previewed. The new item number is then linked to the same product the
                          original is linked to.

What is copied: title, description, price, custom label (SKU), photos (the original's eBay pictures), item specifics,
the parts compatibility list, category, condition, location, handling time, the shipping / payment / return
business policies, second category, store categories, best-offer setting with its auto-accept / auto-decline prices,
product identifiers (UPC / EAN / ISBN / brand + MPN). Quantity is NOT copied: the website owns stock, so the new listing gets the
product's available stock (at least 1 is needed).
Every preview and listing is written to ebay_push_log.
"""
import hashlib
import json
import logging
import re
from decimal import Decimal
from typing import Optional
from xml.sax.saxutils import escape

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.admin_ebay_new import _insert_link


def _linked_for_dropship(db, product_id) -> bool:
    """Drop ship can only be ticked for a product whose pieces are all matched to the Automatic Distributors catalog."""
    from app.availability import has_distributor

    return bool(product_id) and has_distributor(db, int(product_id))
from app.auth import AuthUser, require_admin
from app.database import get_db
from app.ebay_edit import (
    ITEM_RE, NS, _cdata, _errors, _failed, _first_message, _log, _money, _read_item, _trading,
)
from app.ebay_oauth import _store_row
from app.availability import effective_sql
from app.stock import available_sql

log = logging.getLogger(__name__)

router = APIRouter(prefix="/ebay-copy", tags=["admin-ebay-copy"], dependencies=[Depends(require_admin)])

NO_TABLE = "Copies cannot be stored yet. Run sql/ebay_listing_copies.sql in Supabase, then try again."



# --------------------------------------------------------------------------
# shipping, handling and returns for sellers who use the older way (no business policies)
# --------------------------------------------------------------------------
def _tx(el, tag: str) -> str:
    return (el.findtext(f"{NS}{tag}") or "").strip() if el is not None else ""


def _terms_from_item(item) -> dict:
    """The shipping services, return rules, payment methods and ship-to list of a live listing, read from GetItem.
    Only fields that can be sent again are kept (no delivery estimates or display texts)."""
    shipping: dict = {}
    sd = item.find(f"{NS}ShippingDetails")
    if sd is not None:
        services = []
        for o in sd.findall(f"{NS}ShippingServiceOptions"):
            svc = _tx(o, "ShippingService")
            if svc:
                services.append({"priority": _tx(o, "ShippingServicePriority") or str(len(services) + 1), "service": svc,
                                 "cost": _tx(o, "ShippingServiceCost"), "additional": _tx(o, "ShippingServiceAdditionalCost"),
                                 "free": _tx(o, "FreeShipping").lower() == "true"})
        intl = []
        for o in sd.findall(f"{NS}InternationalShippingServiceOption"):
            svc = _tx(o, "ShippingService")
            if svc:
                intl.append({"priority": _tx(o, "ShippingServicePriority") or str(len(intl) + 1), "service": svc,
                             "cost": _tx(o, "ShippingServiceCost"), "additional": _tx(o, "ShippingServiceAdditionalCost"),
                             "ship_to": [(x.text or "").strip() for x in o.findall(f"{NS}ShipToLocation") if (x.text or "").strip()]})
        shipping = {"type": _tx(sd, "ShippingType"), "services": services, "international": intl,
                    "excluded": [(x.text or "").strip() for x in sd.findall(f"{NS}ExcludeShipToLocation") if (x.text or "").strip()]}
    returns: dict = {}
    rp = item.find(f"{NS}ReturnPolicy")
    if rp is not None:
        for key, tag in (("accepted", "ReturnsAcceptedOption"), ("within", "ReturnsWithinOption"), ("paid_by", "ShippingCostPaidByOption"),
                         ("refund", "RefundOption"), ("restocking", "RestockingFeeValueOption"), ("description", "Description")):
            v = _tx(rp, tag)
            if v:
                returns[key] = v
    return {
        "shipping": shipping, "returns": returns,
        "payment_methods": [(x.text or "").strip() for x in item.findall(f"{NS}PaymentMethods") if (x.text or "").strip()],
        "ship_to": [(x.text or "").strip() for x in item.findall(f"{NS}ShipToLocations") if (x.text or "").strip()],
    }


def _terms_problem(d: dict) -> str:
    """Why the shipping terms of this draft cannot be sent as they are, or ''."""
    if str((d.get("shipping") or {}).get("type", "")).lower().startswith("calculated"):
        return ("The model listing uses calculated shipping, which depends on this part's weight and size, and those are not copied. "
                "Use a flat-rate listing as the model.")
    return ""


def _has_profiles(d: dict) -> bool:
    return all(d.get(k) for k in ("ship_profile", "pay_profile", "return_profile"))


def _has_terms(d: dict) -> bool:
    sh, rt = d.get("shipping") or {}, d.get("returns") or {}
    return bool(sh.get("services")) and bool(rt.get("accepted")) and not _terms_problem(d)


def terms_summary(d: dict) -> list[str]:
    """Plain-language lines about shipping, handling and returns, for the screen."""
    out: list[str] = []
    cur = d.get("currency") or "USD"
    if _has_profiles(d) and not d.get("inline_terms"):
        return ["Shipping, payment and return rules come from the store's business policies (as on the model listing)."]
    sh, rt = d.get("shipping") or {}, _pa_returns(d, d.get("returns") or {})
    for o in sh.get("services", []):
        if o.get("free"):
            out.append(f"Shipping {o['priority']}: {o['service']}, free")
        else:
            extra = f" (+{o['additional']} each extra)" if o.get("additional") not in (None, "", "0", "0.0", "0.00") else ""
            out.append(f"Shipping {o['priority']}: {o['service']}, {o.get('cost') or '0.00'} {cur}{extra}")
    for o in sh.get("international", []):
        out.append(f"International: {o['service']}, {o.get('cost') or '0.00'} {cur}" + (f" to {', '.join(o['ship_to'])}" if o.get("ship_to") else ""))
    if d.get("dispatch_days"):
        out.append(f"Handling time: {d['dispatch_days']} business day{'s' if str(d['dispatch_days']) != '1' else ''}")
    if rt.get("accepted"):
        bits = [rt["accepted"]] + [rt[k] for k in ("within", "paid_by", "refund") if rt.get(k)]
        out.append("Returns: " + ", ".join(bits))
    if sh.get("excluded"):
        out.append("Does not ship to: " + ", ".join(sh["excluded"]))
    return out


def _money_text(v: str, default: str = "0.00") -> str:
    v = (v or "").strip()
    if not v:
        return default
    try:
        return str(_money(v))
    except HTTPException:
        return default


def _pa_returns(d: dict, rt: dict) -> dict:
    """eBay Motors Parts & Accessories listings must offer domestic returns for at least 30 days with the seller paying
    return shipping (eBay's P&A return rule, enforced on API calls). Older listings carry shorter or buyer-paid terms, so a
    draft for the eBay Motors site is sent with compliant returns; a 60-day window is kept as it is."""
    if _site_name(d) != "eBayMotors":
        return rt
    out = dict(rt)
    out["accepted"] = "ReturnsAccepted"
    if out.get("within") != "Days_60":
        out["within"] = "Days_30"
    out["paid_by"] = "Seller"
    out.pop("restocking", None)
    return out


def _legacy_xml(d: dict, cur: str) -> str:
    """ShippingDetails, ReturnPolicy, PaymentMethods and ShipToLocations, as the older listings carry them."""
    c = escape(cur)
    sh, rt = d.get("shipping") or {}, _pa_returns(d, d.get("returns") or {})
    sd = ""
    if sh.get("type"):
        sd += f"<ShippingType>{escape(sh['type'])}</ShippingType>"
    for o in sh.get("services", []):
        cost = "0.00" if o.get("free") else _money_text(o.get("cost", ""))
        x = f"<ShippingService>{escape(o['service'])}</ShippingService>"
        if o.get("additional"):
            x += f'<ShippingServiceAdditionalCost currencyID="{c}">{_money_text(o["additional"])}</ShippingServiceAdditionalCost>'
        x += f'<ShippingServiceCost currencyID="{c}">{cost}</ShippingServiceCost>'
        x += f"<ShippingServicePriority>{escape(str(o['priority']))}</ShippingServicePriority>"
        if o.get("free"):
            x += "<FreeShipping>true</FreeShipping>"
        sd += f"<ShippingServiceOptions>{x}</ShippingServiceOptions>"
    for o in sh.get("international", []):
        x = f"<ShippingService>{escape(o['service'])}</ShippingService>"
        if o.get("additional"):
            x += f'<ShippingServiceAdditionalCost currencyID="{c}">{_money_text(o["additional"])}</ShippingServiceAdditionalCost>'
        x += f'<ShippingServiceCost currencyID="{c}">{_money_text(o.get("cost", ""))}</ShippingServiceCost>'
        x += f"<ShippingServicePriority>{escape(str(o['priority']))}</ShippingServicePriority>"
        x += "".join(f"<ShipToLocation>{escape(z)}</ShipToLocation>" for z in o.get("ship_to", []))
        sd += f"<InternationalShippingServiceOption>{x}</InternationalShippingServiceOption>"
    sd += "".join(f"<ExcludeShipToLocation>{escape(z)}</ExcludeShipToLocation>" for z in sh.get("excluded", []))
    out = f"<ShippingDetails>{sd}</ShippingDetails>" if sd else ""
    if rt.get("accepted"):
        r = f"<ReturnsAcceptedOption>{escape(rt['accepted'])}</ReturnsAcceptedOption>"
        for tag, key in (("RefundOption", "refund"), ("ReturnsWithinOption", "within"), ("ShippingCostPaidByOption", "paid_by"),
                         ("RestockingFeeValueOption", "restocking")):
            if rt.get(key):
                r += f"<{tag}>{escape(rt[key])}</{tag}>"
        if rt.get("description"):
            r += f"<Description>{escape(rt['description'])}</Description>"
        out += f"<ReturnPolicy>{r}</ReturnPolicy>"
    out += "".join(f"<PaymentMethods>{escape(m)}</PaymentMethods>" for m in d.get("payment_methods", []))
    out += "".join(f"<ShipToLocations>{escape(z)}</ShipToLocations>" for z in d.get("ship_to", []))
    return out


# --------------------------------------------------------------------------
# reading what a copy needs from the original
# --------------------------------------------------------------------------
def _extras(db: Session, store: str, item_id: str) -> dict:
    """The parts of the original that a new listing needs and the editor does not show."""
    root = _trading(
        db, store, "GetItem",
        f"<ItemID>{item_id}</ItemID><DetailLevel>ReturnAll</DetailLevel>"
        "<IncludeItemSpecifics>true</IncludeItemSpecifics><IncludeItemCompatibilityList>true</IncludeItemCompatibilityList>",
    )
    if _failed(root):
        raise HTTPException(502, _first_message(root))
    item = root.find(f"{NS}Item")
    if item is None:
        raise HTTPException(502, "eBay did not return the listing.")

    def t(path: str) -> str:
        return (item.findtext("/".join(NS + p for p in path.split("/"))) or "").strip()

    compat: list[dict] = []
    for c in item.findall(f"{NS}ItemCompatibilityList/{NS}Compatibility"):
        pairs = []
        for n in c.findall(f"{NS}NameValueList"):
            nm = (n.findtext(f"{NS}Name") or "").strip()
            if nm:
                pairs.append([nm, (n.findtext(f"{NS}Value") or "").strip()])
        notes = (c.findtext(f"{NS}CompatibilityNotes") or "").strip()
        if pairs:
            compat.append({"pairs": pairs, "notes": notes})

    return {
        "category_id": t("PrimaryCategory/CategoryID"),
        "category_name": t("PrimaryCategory/CategoryName"),
        "site": t("Site"),   # "US" or "eBayMotors": motorcycle / car parts categories only exist on eBayMotors
        "condition_id": t("ConditionID"),
        "condition_note": t("ConditionDescription"),
        "currency": (item.find(f"{NS}SellingStatus/{NS}CurrentPrice").get("currencyID") if item.find(f"{NS}SellingStatus/{NS}CurrentPrice") is not None else "USD"),
        "country": t("Country"),
        "location": t("Location"),
        "postal_code": t("PostalCode"),
        "dispatch_days": t("DispatchTimeMax"),
        "ship_profile": t("SellerProfiles/SellerShippingProfile/ShippingProfileID"),
        "pay_profile": t("SellerProfiles/SellerPaymentProfile/PaymentProfileID"),
        "return_profile": t("SellerProfiles/SellerReturnProfile/ReturnProfileID"),
        "best_offer": t("BestOfferDetails/BestOfferEnabled").lower() == "true",
        "best_offer_accept": t("ListingDetails/BestOfferAutoAcceptPrice"),
        "best_offer_decline": t("ListingDetails/MinimumBestOfferPrice"),
        "category2_id": t("SecondaryCategory/CategoryID"),
        "store_cat1": t("Storefront/StoreCategoryID"),
        "store_cat2": t("Storefront/StoreCategory2ID"),
        "upc": t("ProductListingDetails/UPC"),
        "ean": t("ProductListingDetails/EAN"),
        "isbn": t("ProductListingDetails/ISBN"),
        "brand": t("ProductListingDetails/BrandMPN/Brand"),
        "mpn": t("ProductListingDetails/BrandMPN/MPN"),
        "compat": compat,
        **_terms_from_item(item),
    }


# --------------------------------------------------------------------------
# the draft
# --------------------------------------------------------------------------
class DraftIn(BaseModel):
    title: Optional[str] = None
    description: Optional[str] = None
    price: Optional[str] = None
    sku: Optional[str] = None
    photos: Optional[list[str]] = Field(default=None, max_length=24)  # the pictures to keep, in order (all must be the original's)
    item_specifics: Optional[list[dict]] = Field(default=None, max_length=100)  # [{name, values:[...]}]
    compat: Optional[list[dict]] = Field(default=None, max_length=3000)  # the complete list: [{pairs:[[name, value], ...], notes}]
    shipping_options: Optional[list[dict]] = Field(default=None, max_length=30)  # [{kind: domestic|international, priority, cost, additional, free}]
    dispatch_days: Optional[str] = None  # handling time in business days: 0 (same day), 1-5, 10, 15, 20 or 30
    dropship: Optional[bool] = None  # count the distributor's warehouses in the quantity, and keep doing so after it is listed
    pieces_per_sale: Optional[int] = Field(default=None, ge=1, le=999)  # units of the product one sale uses (a 3-pack = 3); the listing shows units / this


def _row(db: Session, copy_id: int):
    try:
        r = db.execute(
            text("select id, store, source_item_id, product_id, status, data, new_item_id, created_by, updated_at "
                 "from ebay_listing_copies where id = :i"),
            {"i": copy_id},
        ).first()
    except Exception:
        db.rollback()
        raise HTTPException(503, NO_TABLE)
    if not r:
        raise HTTPException(404, "That copy does not exist (it may have been deleted).")
    return r


def _compat_clean(rows: list[dict]) -> list[dict]:
    out, seen = [], set()
    for row in rows:
        pairs = []
        for pr in row.get("pairs") or []:
            if not isinstance(pr, (list, tuple)) or len(pr) != 2:
                raise HTTPException(400, "A compatible vehicle row is not in the expected shape. Reload the page.")
            n, v = " ".join(str(pr[0]).split()), " ".join(str(pr[1]).split())
            if not n or not v:
                raise HTTPException(400, "A compatible vehicle row has an empty name or value.")
            if len(n) > 65 or len(v) > 65:
                raise HTTPException(400, f"'{n}' has a name or value over 65 characters (eBay's limit).")
            pairs.append([n, v])
        if not pairs:
            continue
        notes = " ".join(str(row.get("notes") or "").split())[:500]
        key = (tuple(sorted(map(tuple, pairs))), notes)
        if key in seen:
            continue
        seen.add(key)
        out.append({"pairs": pairs, "notes": notes})
    return out


def _shape(r) -> dict:
    d = dict(r.data or {})
    return {
        "id": r.id, "store": r.store, "source_item_id": r.source_item_id, "product_id": r.product_id,
        "status": r.status, "new_item_id": r.new_item_id, "created_by": r.created_by,
        "updated_at": r.updated_at.isoformat() if r.updated_at else None,
        "title": d.get("title", ""), "description": d.get("description", ""), "price": d.get("price", ""),
        "sku": d.get("sku", ""), "photos": d.get("photos", []), "original_photos": d.get("original_photos", []),
        "item_specifics": d.get("item_specifics", []), "currency": d.get("currency", "USD"),
        "category_name": d.get("category_name", ""), "compat_count": len(d.get("compat", [])),
        "condition_note": d.get("condition_note", ""),
        # a draft started from a product (not copied from a live listing) has no store until one is chosen
        "category_id": d.get("category_id", ""), "compat_notes": d.get("compat_notes", []),
        "needs_store": not r.store, "model_item_id": d.get("model_item_id", ""),
        "compat": d.get("compat", []), "compat_edited": bool(d.get("compat_edited")),
        "terms": terms_summary(d), "terms_problem": _terms_problem(d),
        "dropship": bool(d.get("dropship")),
        "pieces_per_sale": max(1, int(d.get("pieces_per_sale") or 1)),
        "dispatch_days": str(d.get("dispatch_days") or ""),
        "shipping_options": (
            [{"kind": "domestic", "priority": str(o.get("priority")), "service": o.get("service", ""), "cost": o.get("cost") or "",
              "additional": o.get("additional") or "", "free": bool(o.get("free"))} for o in (d.get("shipping") or {}).get("services", [])]
            + [{"kind": "international", "priority": str(o.get("priority")), "service": o.get("service", ""), "cost": o.get("cost") or "",
                "additional": "", "free": False} for o in (d.get("shipping") or {}).get("international", [])]
        ),
        "terms_from_policies": bool(_has_profiles(d) and not d.get("inline_terms")),
    }


class CreateIn(BaseModel):
    store: str
    item_id: str


@router.post("/create")
def create(body: CreateIn, db: Session = Depends(get_db), user: AuthUser = Depends(require_admin)):
    row = _store_row(db, body.store)
    item_id = body.item_id.strip()
    if not ITEM_RE.fullmatch(item_id):
        raise HTTPException(400, "That does not look like an eBay item number.")
    src = _read_item(db, row.store, item_id)
    if src["has_variations"]:
        raise HTTPException(409, "This listing has variations. Copying listings with variations is not supported yet.")
    if src["listing_type"] not in ("FixedPriceItem", "StoresFixedPrice"):
        raise HTTPException(409, "Only fixed-price listings can be copied.")
    pid = db.execute(
        text("select product_id from channel_listings where regexp_replace(cast(external_id as text), '[^0-9]', '', 'g') = :i "
             "and lower(coalesce(store, '')) = lower(:s) limit 1"),
        {"i": item_id, "s": row.store},
    ).scalar()
    if not pid:
        raise HTTPException(409, "This listing is not linked to a product on the website, so the copy would have nothing to link to. Link it first.")
    ex = _extras(db, row.store, item_id)
    if not ex["category_id"]:
        raise HTTPException(409, "eBay did not say which category this listing uses. Nothing was copied.")
    if _terms_problem(ex):
        raise HTTPException(409, _terms_problem(ex) + " Nothing was copied.")
    if not _has_profiles(ex) and not _has_terms(ex):
        raise HTTPException(
            409,
            "eBay gave neither business policies nor shipping services and return rules for this listing, so the new listing would have no "
            "shipping or returns. Nothing was copied.",
        )
    photos = [p["url"] for p in src["photos"] if p.get("url")]
    if not photos:
        raise HTTPException(409, "The listing has no photos to copy.")
    data = {
        "title": src["title"], "description": src["description"], "price": src["price"] or "",
        "sku": _product_label(db, pid) or src["sku"],  # the custom label comes from the product
        "photos": photos, "original_photos": photos,
        "item_specifics": [{"name": s["name"], "values": s["values"]} for s in src["item_specifics"]],
        **ex,
    }
    try:
        new_id = db.execute(
            text("insert into ebay_listing_copies (store, source_item_id, product_id, status, data, created_by) "
                 "values (:s, :i, :p, 'draft', cast(:d as jsonb), :u) returning id"),
            {"s": row.store, "i": item_id, "p": pid, "d": json.dumps(data), "u": user.email or user.user_id},
        ).scalar()
        db.commit()
    except Exception:
        db.rollback()
        raise HTTPException(503, NO_TABLE)
    return {"id": new_id}


@router.get("")
def list_drafts(db: Session = Depends(get_db)):
    """The drafts still in progress, newest first, so a started copy is never lost."""
    try:
        rows = db.execute(
            text("select id, store, source_item_id, data->>'title' as title, updated_at from ebay_listing_copies "
                 "where status = 'draft' order by updated_at desc limit 30")
        ).all()
    except Exception:
        db.rollback()
        return {"drafts": []}
    return {"drafts": [{"id": r.id, "store": r.store, "source_item_id": r.source_item_id, "title": r.title or "",
                        "updated_at": r.updated_at.isoformat() if r.updated_at else None} for r in rows]}


def _duplicates(db: Session, store: str, title: str, source_item_id: str) -> list[str]:
    """Item numbers already in this store with exactly the same title: eBay tends to refuse identical duplicates."""
    try:
        rows = db.execute(
            text("select item_id from ebay_report_rows where lower(store) = lower(:s) and lower(title) = lower(:t) and item_id <> :i limit 5"),
            {"s": store, "t": title, "i": source_item_id},
        ).all()
        return [r.item_id for r in rows]
    except Exception:
        db.rollback()
        return []


@router.get("/{copy_id}")
def get_copy(copy_id: int, db: Session = Depends(get_db)):
    return _shape(_row(db, copy_id))


def _spec_clean(specs: list[dict]) -> list[dict]:
    out, seen = [], set()
    for sp in specs:
        name = " ".join(str(sp.get("name", "")).split())
        vals = []
        for v in sp.get("values", []) or []:
            v = " ".join(str(v).split())
            if v and v not in vals:
                vals.append(v)
        if not name and not vals:
            continue
        if not name:
            raise HTTPException(400, "An item specific has a value but no name.")
        if not vals:
            raise HTTPException(400, f"'{name}' has no value. Give it one or remove it.")
        if len(name) > 65 or any(len(v) > 65 for v in vals):
            raise HTTPException(400, f"'{name}' has a name or value over 65 characters (eBay's limit).")
        if name.lower() in seen:
            raise HTTPException(400, f"'{name}' appears twice.")
        seen.add(name.lower())
        out.append({"name": name, "values": vals[:30]})
    return out


@router.put("/{copy_id}")
def save_copy(copy_id: int, body: DraftIn, db: Session = Depends(get_db)):
    r = _row(db, copy_id)
    if r.status != "draft":
        raise HTTPException(409, "This copy is already listed on eBay. Edit the new listing from Live listings.")
    d = dict(r.data or {})
    if body.title is not None:
        t = " ".join(body.title.split())
        if not t:
            raise HTTPException(400, "The title cannot be empty.")
        if len(t) > 80:
            raise HTTPException(400, f"The title is {len(t)} characters; eBay allows 80.")
        d["title"] = t
    if body.description is not None:
        d["description"] = body.description
    if body.price is not None:
        d["price"] = str(_money(body.price))
    if body.photos is not None:
        allowed = set(d.get("original_photos", []))
        if not body.photos:
            raise HTTPException(400, "A listing needs at least one photo.")
        if any(u not in allowed for u in body.photos) or len(set(body.photos)) != len(body.photos):
            raise HTTPException(400, "A photo in the request is not one of the original's. Reload the page.")
        d["photos"] = body.photos
    if body.item_specifics is not None:
        d["item_specifics"] = _spec_clean(body.item_specifics)
    if body.dropship is not None:
        d["dropship"] = bool(body.dropship)
    if body.pieces_per_sale is not None:
        d["pieces_per_sale"] = int(body.pieces_per_sale)
    if body.shipping_options is not None:
        sh = dict(d.get("shipping") or {})
        dom = [dict(o) for o in sh.get("services", [])]
        intl = [dict(o) for o in sh.get("international", [])]
        if not dom and not intl:
            raise HTTPException(409, "This draft has no shipping services to change. Choose the store (and a model listing) first.")
        for req in body.shipping_options:
            kind, pr = str(req.get("kind") or ""), str(req.get("priority") or "")
            pool = dom if kind == "domestic" else intl if kind == "international" else None
            tgt = next((o for o in (pool or []) if str(o.get("priority")) == pr), None)
            if tgt is None:
                raise HTTPException(400, "A shipping option in the request is not on the draft. Reload the page.")
            name = tgt.get("service") or "shipping option"
            if kind == "domestic" and req.get("free"):
                tgt["free"], tgt["cost"], tgt["additional"] = True, "0.00", ""
                continue
            tgt["free"] = False
            try:
                tgt["cost"] = str(_money(str(req.get("cost") or "")))
            except HTTPException:
                raise HTTPException(400, f"{name}: the shipping price must be above 0, or tick Free.")
            add = str(req.get("additional") or "").strip()
            if kind == "domestic":
                try:
                    tgt["additional"] = str(_money(add)) if add and Decimal(add.replace(",", "").lstrip("$") or "0") != 0 else ""
                except Exception:
                    raise HTTPException(400, f"{name}: the price for each extra item is not a number.")
        sh["services"], sh["international"] = dom, intl
        d["shipping"] = sh
        d["inline_terms"] = True  # changed prices go on the listing itself; a business policy's own prices cannot be changed from here
    if body.dispatch_days is not None:
        dd = body.dispatch_days.strip()
        if dd not in ("0", "1", "2", "3", "4", "5", "10", "15", "20", "30"):
            raise HTTPException(400, "Handling time must be 0 (same day), 1, 2, 3, 4, 5, 10, 15, 20 or 30 business days.")
        d["dispatch_days"] = dd
    if body.compat is not None:
        d["compat"] = _compat_clean(body.compat)
        d["compat_edited"] = True  # from now on choosing a store does not rebuild the list from our fitment
    db.execute(
        text("update ebay_listing_copies set data = cast(:d as jsonb), updated_at = now() where id = :i"),
        {"d": json.dumps(d), "i": copy_id},
    )
    db.commit()
    return _shape(_row(db, copy_id))


@router.delete("/{copy_id}")
def delete_copy(copy_id: int, db: Session = Depends(get_db)):
    r = _row(db, copy_id)
    if r.status != "draft":
        raise HTTPException(409, "This copy is already listed on eBay, so the record is kept.")
    db.execute(text("delete from ebay_listing_copies where id = :i"), {"i": copy_id})
    db.commit()
    return {"ok": True}


# --------------------------------------------------------------------------
# building the request
# --------------------------------------------------------------------------
def _product_label(db: Session, product_id: int) -> str:
    v = db.execute(text("select custom_label_sku from products where id = :p"), {"p": product_id}).scalar()
    return (str(v).strip() if v is not None else "")


def _quantity(db: Session, store: str, product_id: int, dropship: bool = False, pieces: int = 1) -> int:
    """The quantity to list: units available / pieces per sale (a 3-pack of a one-part product needs 3 units for each one shown)."""
    pieces = max(1, int(pieces or 1))
    units = db.execute(
        text(f"select {effective_sql('p', 'true' if dropship else 'false', pieces=str(pieces))} from products p where p.id = :p"), {"p": product_id}
    ).scalar()
    avail = int(units or 0) // pieces
    if avail < 1 and pieces > 1 and int(units or 0) > 0:
        raise HTTPException(
            409,
            f"Only {int(units)} unit(s) are available, and each sale of this listing uses {pieces}, so it cannot be listed yet "
            "(eBay needs at least 1). Receive more stock, tick Drop ship to count the distributor's warehouses, or lower pieces per sale. Nothing was sent.",
        )
    if avail < 1:
        raise HTTPException(
            409,
            "Nothing is available to sell for this part (our stock on hand minus parts set aside"
            + (", and the distributor has nothing usable after the safety margin" if dropship else "") + "), and eBay "
            "needs at least 1 to list. "
            + ("Check that the product has its distributor part linked (Autodist page > Add distributor parts) and that the warehouses have stock. "
               if dropship else "Tick Drop ship to count the distributor's warehouses, or receive stock first. ")
            + "Nothing was sent.",
        )
    return min(avail, 9999)


def _ready(store: str, d: dict) -> None:
    """A draft started from a product cannot be checked or listed until a store has been chosen for it."""
    if not store:
        raise HTTPException(409, "Choose the store to list this in first. The category and shipping settings come from a listing there.")
    if not d.get("category_id"):
        raise HTTPException(409, "The draft has no category yet. Choose the store again, or pick a different model listing.")
    if _terms_problem(d):
        raise HTTPException(409, _terms_problem(d))
    if not _has_profiles(d) and not _has_terms(d):
        raise HTTPException(409, "The draft has no shipping and return rules yet. Choose the store again, or pick a different model listing.")


def _quantity_parts(db: Session, product_id: int, dropship: bool = False, pieces: int = 1) -> dict:
    """Where the quantity comes from. A drop ship listing shows ONE source, never a total: the better distributor warehouse (Indiana or
    Nevada, after the safety margin, see app/availability.py) while it can fill a sale, else our shelf (on hand minus set aside);
    otherwise it is our shelf only."""
    from app.availability import wh_sql

    own = int(db.execute(text(f"select {available_sql('p')} from products p where p.id = :p"), {"p": product_id}).scalar() or 0)
    total = int(
        db.execute(
            text(f"select {effective_sql('p', 'true' if dropship else 'false', pieces=str(max(1, int(pieces or 1))))} from products p where p.id = :p"),
            {"p": product_id},
        ).scalar()
        or 0
    )
    ind = int(db.execute(text(f"select {wh_sql('p', 'qty_indiana')} from products p where p.id = :p"), {"p": product_id}).scalar() or 0)
    nev = int(db.execute(text(f"select {wh_sql('p', 'qty_nevada')} from products p where p.id = :p"), {"p": product_id}).scalar() or 0)
    note = ""
    if not dropship:
        note = "Drop ship is not ticked, so the distributor's warehouses are not counted."
    elif total <= 0:
        try:
            r = db.execute(
                text("select count(*) as parts, count(si.id) filter (where si.active) as live from product_kit_parts k "
                     "left join supplier_items si on si.id = k.supplier_item_id where k.product_id = :p"),
                {"p": product_id},
            ).first()
            if not r or not r.parts:
                note = "This product has no distributor part linked, so there is nothing to count. Use Add distributor parts on the Autodist page."
            elif r.live < r.parts:
                note = "A linked part is not an active item in the Autodist catalog, so it counts as 0."
            else:
                note = "The distributor's warehouses (Indiana + Nevada) show no stock for this part right now."
        except Exception:
            db.rollback()
    # the guard rail: what the distributor's stock is worth after the safety margin (app/availability.py), which is what a drop ship listing really uses
    from app.availability import dist_usable_sql, safety_pct_sql

    usable = int(db.execute(text(f"select {dist_usable_sql('p')} from products p where p.id = :p"), {"p": product_id}).scalar() or 0)
    pct = float(db.execute(text(f"select {safety_pct_sql()}")).scalar() or 0)
    n_pieces = max(1, int(pieces or 1))
    if not dropship:
        source = "our shelf" if own >= n_pieces else "none"
    elif usable >= n_pieces:
        source = "distributor"
    else:
        source = "our shelf" if own >= n_pieces else "none"
        if (ind + nev) > 0 and not note:
            note = (f"The distributor shows {ind} in Indiana and {nev} in Nevada, but after the safety margin ({pct:g}% held back) "
                    f"neither can fill a sale of {n_pieces}, so drop ship is paused for this listing and it uses our shelf.")
    return {"quantity_own": own, "quantity_indiana": ind, "quantity_nevada": nev, "quantity_distributor": ind + nev,
            "quantity_distributor_usable": usable, "safety_pct": pct, "quantity_source": source,
            "distributor_counted": bool(dropship), "distributor_note": note,
            "units_available": total, "pieces_per_sale": max(1, int(pieces or 1)), "listing_quantity": total // max(1, int(pieces or 1))}


SITE_IDS = {"US": "0", "eBayMotors": "100"}


def _site_name(d: dict) -> str:
    """The eBay site the listing is made on. Parts & Accessories categories (eBay Motors tree) are only valid on eBayMotors;
    sending them to the US site gives eBay error 107 'The category is not valid'."""
    return d.get("site") if d.get("site") in SITE_IDS else "US"


def _site_id(d: dict) -> str:
    return SITE_IDS[_site_name(d)]


def _item_xml(d: dict, qty: int) -> str:
    price = _money(str(d.get("price") or ""))
    title = " ".join((d.get("title") or "").split())
    if not title or len(title) > 80:
        raise HTTPException(400, "The title must be 1 to 80 characters.")
    if not d.get("photos"):
        raise HTTPException(400, "A listing needs at least one photo.")
    cur = escape(d.get("currency") or "USD")
    parts = [
        f"<Title>{escape(title)}</Title>",
        f"<Description>{_cdata(d.get('description') or '')}</Description>",
        f"<PrimaryCategory><CategoryID>{escape(d['category_id'])}</CategoryID></PrimaryCategory>",
        f'<StartPrice currencyID="{cur}">{price}</StartPrice>',
        f"<Quantity>{qty}</Quantity>",
        "<ListingDuration>GTC</ListingDuration>",
        "<ListingType>FixedPriceItem</ListingType>",
        f"<Currency>{cur}</Currency>",
        f"<Site>{escape(_site_name(d))}</Site>",
    ]
    if d.get("sku"):
        parts.append(f"<SKU>{escape(d['sku'])}</SKU>")
    if d.get("condition_id"):
        parts.append(f"<ConditionID>{escape(d['condition_id'])}</ConditionID>")
    if d.get("condition_note"):
        parts.append(f"<ConditionDescription>{escape(d['condition_note'])}</ConditionDescription>")
    if d.get("country"):
        parts.append(f"<Country>{escape(d['country'])}</Country>")
    if d.get("location"):
        parts.append(f"<Location>{escape(d['location'])}</Location>")
    if d.get("postal_code"):
        parts.append(f"<PostalCode>{escape(d['postal_code'])}</PostalCode>")
    if d.get("dispatch_days"):
        parts.append(f"<DispatchTimeMax>{escape(d['dispatch_days'])}</DispatchTimeMax>")
    if _has_profiles(d) and not d.get("inline_terms"):
        parts.append(
            "<SellerProfiles>"
            f"<SellerShippingProfile><ShippingProfileID>{escape(d['ship_profile'])}</ShippingProfileID></SellerShippingProfile>"
            f"<SellerPaymentProfile><PaymentProfileID>{escape(d['pay_profile'])}</PaymentProfileID></SellerPaymentProfile>"
            f"<SellerReturnProfile><ReturnProfileID>{escape(d['return_profile'])}</ReturnProfileID></SellerReturnProfile>"
            "</SellerProfiles>"
        )
    else:  # a store that has not opted into business policies: shipping and returns are written on the listing itself
        parts.append(_legacy_xml(d, d.get("currency") or "USD"))
    if d.get("best_offer"):
        parts.append("<BestOfferDetails><BestOfferEnabled>true</BestOfferEnabled></BestOfferDetails>")
        ld = ""
        if d.get("best_offer_accept"):
            ld += f'<BestOfferAutoAcceptPrice currencyID="{cur}">{escape(d["best_offer_accept"])}</BestOfferAutoAcceptPrice>'
        if d.get("best_offer_decline"):
            ld += f'<MinimumBestOfferPrice currencyID="{cur}">{escape(d["best_offer_decline"])}</MinimumBestOfferPrice>'
        if ld:
            parts.append(f"<ListingDetails>{ld}</ListingDetails>")
    if d.get("category2_id"):
        parts.append(f"<SecondaryCategory><CategoryID>{escape(d['category2_id'])}</CategoryID></SecondaryCategory>")
    if d.get("store_cat1") or d.get("store_cat2"):
        sc = ""
        if d.get("store_cat1"):
            sc += f"<StoreCategoryID>{escape(d['store_cat1'])}</StoreCategoryID>"
        if d.get("store_cat2"):
            sc += f"<StoreCategory2ID>{escape(d['store_cat2'])}</StoreCategory2ID>"
        parts.append(f"<Storefront>{sc}</Storefront>")
    pl = ""
    for tag, key in (("UPC", "upc"), ("EAN", "ean"), ("ISBN", "isbn")):
        if d.get(key):
            pl += f"<{tag}>{escape(d[key])}</{tag}>"
    if d.get("brand") and d.get("mpn"):
        pl += f"<BrandMPN><Brand>{escape(d['brand'])}</Brand><MPN>{escape(d['mpn'])}</MPN></BrandMPN>"
    if pl:
        parts.append(f"<ProductListingDetails>{pl}</ProductListingDetails>")
    parts.append("<PictureDetails>" + "".join(f"<PictureURL>{escape(u)}</PictureURL>" for u in d["photos"]) + "</PictureDetails>")
    specs = list(d.get("item_specifics") or [])
    if d.get("show_mpn") is False and not any(" ".join(str(s.get("name") or "").lower().split()) in
                                              ("manufacturer part number", "mpn", "mfr part number", "manufacturer part no", "manufacturer part #") for s in specs):
        # drafts made without our part number (batch listings) still answer the category's required MPN specific, so eBay does not refuse them (21919303)
        specs.append({"name": "Manufacturer Part Number", "values": ["Does Not Apply"]})
    if specs:
        parts.append(
            "<ItemSpecifics>" + "".join(
                "<NameValueList><Name>" + escape(s["name"]) + "</Name>"
                + "".join(f"<Value>{escape(v)}</Value>" for v in s["values"]) + "</NameValueList>"
                for s in specs
            ) + "</ItemSpecifics>"
        )
    comp = d.get("compat") or []
    if comp:
        parts.append(
            "<ItemCompatibilityList>" + "".join(
                "<Compatibility>"
                + (f"<CompatibilityNotes>{escape(c['notes'])}</CompatibilityNotes>" if c.get("notes") else "")
                + "".join(f"<NameValueList><Name>{escape(n)}</Name><Value>{escape(v)}</Value></NameValueList>" for n, v in c["pairs"])
                + "</Compatibility>"
                for c in comp
            ) + "</ItemCompatibilityList>"
        )
    return "<Item>" + "".join(parts) + "</Item>"


def _fingerprint(store: str, xml: str) -> str:
    return hashlib.sha256((store + "|" + xml).encode("utf-8")).hexdigest()[:32]


def _live_on(db: Session, store: str) -> bool:
    return bool(db.execute(text("select live_pushes_enabled from ebay_accounts where store = :s"), {"s": store}).scalar())


def _log_safe(db, user, store, item_id, action, dry, request, response, ok, error):
    try:
        _log(db, user, store, item_id, action, dry, request, response, ok, error)
    except Exception:
        db.rollback()
        log.exception("could not write the push log for copy of %s", item_id)


# --------------------------------------------------------------------------
# preview (eBay checks it, nothing is listed) and list
# --------------------------------------------------------------------------
@router.post("/{copy_id}/preview")
def preview(copy_id: int, db: Session = Depends(get_db), user: AuthUser = Depends(require_admin)):
    r = _row(db, copy_id)
    if r.status != "draft":
        raise HTTPException(409, "This copy is already listed.")
    d = dict(r.data or {})
    _ready(r.store, d)
    d["sku"] = _product_label(db, r.product_id) or d.get("sku", "")
    qty = _quantity(db, r.store, r.product_id, bool(d.get("dropship")), int(d.get("pieces_per_sale") or 1))
    xml = _item_xml(d, qty)
    root = _trading(db, r.store, "VerifyAddFixedPriceItem", xml, _site_id(d))
    errs = _errors(root)
    # eBay 21919446: the store is not opted into Business Policies, so the policy ids on the draft mean nothing to it (and it
    # then also reports no shipping service and a bad return policy). Send the model listing's own shipping and return
    # terms instead, as the older listings carry them, and check again. Nothing is listed by this.
    if (_has_profiles(d) and not d.get("inline_terms") and _has_terms(d)
            and any(e["code"] == "21919446" for e in errs)):
        d["inline_terms"] = True
        xml = _item_xml(d, qty)
        root = _trading(db, r.store, "VerifyAddFixedPriceItem", xml, _site_id(d))
        errs = _errors(root)
        try:
            db.execute(text("update ebay_listing_copies set data = cast(:d as jsonb), updated_at = now() where id = :i"),
                       {"d": json.dumps(d), "i": copy_id})
            db.commit()
        except Exception:
            db.rollback()
            log.exception("could not save the inline-terms switch on draft %s", copy_id)
    ok = not _failed(root)
    fees = []
    for f in root.findall(f"{NS}Fees/{NS}Fee"):
        amt = f.findtext(f"{NS}Fee") or "0"
        try:
            if Decimal(amt) > 0:
                fees.append({"name": f.findtext(f"{NS}Name") or "", "amount": amt})
        except Exception:
            pass
    _log_safe(db, user, r.store, r.source_item_id, "verify_add_fixed_price_item", True, {"xml": xml}, {"ack": root.findtext(f"{NS}Ack"), "errors": errs, "fees": fees}, ok, None if ok else _first_message(root))
    return {
        "ok": ok,
        "errors": [e for e in errs if e["severity"] == "Error"],
        "warnings": [e for e in errs if e["severity"] == "Warning"],
        "fees": fees,
        "quantity": qty,
        **_quantity_parts(db, r.product_id, bool(d.get("dropship")), int(d.get("pieces_per_sale") or 1)),
        "duplicates": _duplicates(db, r.store, " ".join((d.get("title") or "").split()), ""),
        "fingerprint": _fingerprint(r.store, xml) if ok else None,
        "live_pushes_enabled": _live_on(db, r.store),
        "sent": False,
    }


class ListIn(BaseModel):
    fingerprint: str


@router.post("/{copy_id}/list")
def list_it(copy_id: int, body: ListIn, db: Session = Depends(get_db), user: AuthUser = Depends(require_admin)):
    r = _row(db, copy_id)
    if r.status != "draft":
        raise HTTPException(409, "This copy is already listed.")
    d = dict(r.data or {})
    _ready(r.store, d)
    if not _live_on(db, r.store):
        raise HTTPException(403, f"Live pushes are OFF for {r.store}. Turn them on in the Stores box first.")
    d["sku"] = _product_label(db, r.product_id) or d.get("sku", "")
    qty = _quantity(db, r.store, r.product_id, bool(d.get("dropship")), int(d.get("pieces_per_sale") or 1))
    xml = _item_xml(d, qty)
    if _fingerprint(r.store, xml) != body.fingerprint:
        raise HTTPException(409, "The listing is not the same as in the preview (or the stock changed). Nothing was sent. Preview again.")

    root = _trading(db, r.store, "AddFixedPriceItem", xml, _site_id(d))
    errs = _errors(root)
    ok = not _failed(root)
    new_id = (root.findtext(f"{NS}ItemID") or "").strip()
    _log_safe(db, user, r.store, new_id or r.source_item_id, "add_fixed_price_item", False, {"xml": xml}, {"ack": root.findtext(f"{NS}Ack"), "errors": errs, "item_id": new_id}, ok, None if ok else _first_message(root))
    if not ok:
        raise HTTPException(502, "eBay did not accept the new listing: " + _first_message(root))
    if not ITEM_RE.fullmatch(new_id):
        raise HTTPException(502, "eBay accepted the listing but did not give its item number. Look at the store on eBay and re-import the listings.")

    notes: list[str] = []
    try:
        _insert_link(db, new_id, r.product_id, r.store)
        if d.get("dropship") and not _linked_for_dropship(db, r.product_id):
            notes.append("Drop ship was NOT turned on: that product has no Automatic Distributors part linked.")
            d = {**d, "dropship": False}
        if d.get("dropship"):
            db.execute(
                text("update channel_listings set dropship_ok = true where product_id = :p and lower(coalesce(store, '')) = lower(:s) "
                     "and regexp_replace(cast(external_id as text), '[^0-9]', '', 'g') = :i"),
                {"p": r.product_id, "s": r.store, "i": new_id},
            )
        if int(d.get("pieces_per_sale") or 1) > 1:
            db.execute(
                text("update channel_listings set pieces_per_sale = :n where product_id = :p and lower(coalesce(store, '')) = lower(:s) "
                     "and regexp_replace(cast(external_id as text), '[^0-9]', '', 'g') = :i"),
                {"n": int(d["pieces_per_sale"]), "p": r.product_id, "s": r.store, "i": new_id},
            )
        db.commit()
        notes.append(f"Linked eBay item {new_id} to product {r.product_id}." + (" Drop ship is on for it." if d.get("dropship") else ""))
    except Exception as e:
        db.rollback()
        log.exception("listed %s but could not link it to product %s", new_id, r.product_id)
        detail = getattr(e, "detail", None) or "an unexpected error"
        notes.append(f"The listing is live on eBay as item {new_id}, but linking it to product {r.product_id} failed ({detail}). Link it on the Link tab.")
    try:
        db.execute(
            text("update ebay_listing_copies set status = 'listed', new_item_id = :n, updated_at = now() where id = :i"),
            {"n": new_id, "i": copy_id},
        )
        db.commit()
    except Exception:
        db.rollback()
    return {"ok": True, "item_id": new_id, "warnings": [e for e in errs if e["severity"] == "Warning"], "notes": notes, "store": r.store}
